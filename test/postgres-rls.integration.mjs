import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { inTenantTransaction } from "../src/server/transaction.ts";

const configured = process.env.DATABASE_TEST_URL && process.env.DATABASE_TEST_MIGRATOR_URL;
test(
  "restricted PostgreSQL: every tenant table, CRUD denial, rollback and pooled context",
  { skip: !configured && "Separate disposable runtime and migrator URLs required" },
  async (t) => {
    const runtimeURL = new URL(process.env.DATABASE_TEST_URL);
    const ownerURL = new URL(process.env.DATABASE_TEST_MIGRATOR_URL);
    assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(runtimeURL.hostname));
    assert.match(runtimeURL.pathname, /^\/bookslot_disposable_[a-f0-9]+_test$/);
    assert.equal(runtimeURL.host, ownerURL.host);
    assert.equal(runtimeURL.pathname, ownerURL.pathname);
    assert.notEqual(runtimeURL.username, ownerURL.username);
    const owner = new Pool({ connectionString: ownerURL.toString(), max: 1 });
    // max=1 ensures that context tests reuse the exact same backend connection.
    const runtime = new Pool({ connectionString: runtimeURL.toString(), max: 1 });
    const tables = [
      "organizations",
      "memberships",
      "staff",
      "services",
      "customers",
      "appointments",
      "appointment_history",
      "outbox",
      "workspace_events",
      "waitlist_entries",
      "waitlist_offers",
      "waitlist_slot_actions",
    ];
    const tenants = [randomUUID(), randomUUID()];
    const users = [randomUUID(), randomUUID(), randomUUID()];
    const scopeColumn = (table) => (table === "organizations" ? "id" : "organization_id");
    const recordB = {};
    try {
      for (const user of users)
        await owner.query(
          'INSERT INTO "user" (id,name,email,"emailVerified") VALUES ($1,$2,$3,true)',
          [user, "Synthetic RLS user", `${user}@example.test`],
        );
      for (const [index, tenant] of tenants.entries()) {
        const staff = randomUUID(),
          service = randomUUID(),
          appointment = randomUUID();
        await owner.query(
          "INSERT INTO organizations (id,slug,name,timezone,preferences) VALUES ($1,$2,'Synthetic RLS tenant','UTC','{}')",
          [tenant, `rls-${tenant}`],
        );
        await owner.query(
          "INSERT INTO memberships (organization_id,user_id,role) VALUES ($1,$2,'owner')",
          [tenant, users[index]],
        );
        await owner.query(
          "INSERT INTO staff (organization_id,id,name,configuration) VALUES ($1,$2,'Synthetic staff','{}')",
          [tenant, staff],
        );
        await owner.query(
          "INSERT INTO services (organization_id,id,name,duration,configuration) VALUES ($1,$2,'Synthetic service',30,'{}')",
          [tenant, service],
        );
        await owner.query(
          "INSERT INTO customers (organization_id,id,name,email,email_normalized,sort_name) VALUES ($1,$2,'Synthetic customer','rls@example.test','rls@example.test','synthetic customer')",
          [tenant, appointment],
        );
        await owner.query(
          `INSERT INTO appointments (organization_id,id,staff_id,service_id,customer_id,customer_name,customer_email,starts_at,ends_at,busy_until,local_date,local_time,timezone,status,idempotency_key,request_hash)
        VALUES ($1,$2,$3,$4,$2,'Synthetic customer','rls@example.test','2099-01-01T10:00Z','2099-01-01T10:30Z','2099-01-01T10:30Z','2099-01-01','10:00','UTC','Confirmed',$5,'test')`,
          [tenant, appointment, staff, service, randomUUID()],
        );
        await owner.query(
          "INSERT INTO appointment_history (id,organization_id,appointment_id,actor,action) VALUES ($1,$2,$3,'test','created')",
          [randomUUID(), tenant, appointment],
        );
        await owner.query(
          "INSERT INTO outbox (id,organization_id,kind,aggregate_id,payload) VALUES ($1,$2,'test.created',$3,'{}')",
          [randomUUID(), tenant, appointment],
        );
        await owner.query(
          "INSERT INTO workspace_events (id,organization_id,actor_user_id,action) VALUES ($1,$2,$3,'test.created')",
          [randomUUID(), tenant, users[index]],
        );
        const entryId = randomUUID();
        await owner.query(
          "INSERT INTO waitlist_entries(organization_id,id,customer_id,service_id,staff_id,earliest_at,latest_at,created_by_user_id) VALUES($1,$2,$3,$4,$5,'2099-01-01T10:00Z','2099-02-01T10:00Z',$6)",
          [tenant, entryId, appointment, service, staff, users[index]],
        );
        await owner.query(
          `INSERT INTO waitlist_offers(organization_id,id,waitlist_entry_id,original_appointment_id,token_hash,expires_at,operation_id)
           VALUES($1,$2,$3,$4,$5,'2099-01-02T10:00Z',$6)`,
          [tenant, randomUUID(), entryId, appointment, "a".repeat(64), randomUUID()],
        );
        await owner.query(
          "INSERT INTO waitlist_slot_actions(organization_id,id,original_appointment_id,waitlist_entry_id,action,actor_user_id,operation_id) VALUES($1,$2,$3,$4,'skip-candidate',$5,$6)",
          [tenant, randomUUID(), appointment, entryId, users[index], randomUUID()],
        );
      }
      await t.test(
        "runtime is restricted, non-owner, and cannot bypass policies or truncate tables",
        async () => {
          const [role] = (
            await runtime.query(
              "SELECT rolsuper,rolbypassrls,rolcreatedb,rolcreaterole FROM pg_roles WHERE rolname=current_user",
            )
          ).rows;
          assert.deepEqual(role, {
            rolsuper: false,
            rolbypassrls: false,
            rolcreatedb: false,
            rolcreaterole: false,
          });
          const policies = (
            await owner.query(
              "SELECT tablename,rowsecurity,tableowner FROM pg_tables WHERE schemaname='public' AND tablename=ANY($1)",
              [tables],
            )
          ).rows;
          assert.equal(policies.length, tables.length);
          for (const policy of policies) {
            assert.equal(policy.rowsecurity, true);
            assert.notEqual(policy.tableowner, runtimeURL.username);
          }
          await assert.rejects(runtime.query("TRUNCATE appointments"), { code: "42501" });
          await assert.rejects(
            runtime.query("ALTER TABLE appointments DISABLE ROW LEVEL SECURITY"),
            { code: "42501" },
          );
        },
      );
      await t.test(
        "session, membership, owner-transfer, receipt and MFA grants are least-privilege after fresh setup",
        async () => {
          const [grants] = (
            await runtime.query(`
              SELECT
                has_table_privilege(current_user,'auth_session_activity','SELECT') AS activity_read,
                has_table_privilege(current_user,'auth_session_activity','INSERT') AS activity_insert,
                has_table_privilege(current_user,'auth_session_activity','UPDATE') AS activity_table_update,
                has_column_privilege(current_user,'auth_session_activity','last_seen_at','UPDATE') AS activity_timestamp_update,
                has_column_privilege(current_user,'auth_session_activity','user_id','UPDATE') AS activity_identity_update,
                has_table_privilege(current_user,'workspace_creation_receipts','SELECT') AS receipt_read,
                has_table_privilege(current_user,'workspace_creation_receipts','INSERT') AS receipt_insert,
                has_table_privilege(current_user,'workspace_creation_receipts','UPDATE') AS receipt_update,
                has_table_privilege(current_user,'workspace_creation_receipts','DELETE') AS receipt_delete,
                has_table_privilege(current_user,'"twoFactor"','SELECT') AS mfa_read,
                has_table_privilege(current_user,'"twoFactor"','INSERT') AS mfa_insert,
                has_table_privilege(current_user,'"twoFactor"','UPDATE') AS mfa_update,
                has_table_privilege(current_user,'"twoFactor"','DELETE') AS mfa_delete,
                has_table_privilege(current_user,'memberships','DELETE') AS membership_delete,
                has_column_privilege(current_user,'memberships','role','UPDATE') AS membership_role_update,
                has_column_privilege(current_user,'memberships','active','UPDATE') AS membership_active_update,
                has_column_privilege(current_user,'memberships','staff_id','UPDATE') AS membership_staff_update,
                has_table_privilege(current_user,'waitlist_entries','SELECT') AS waitlist_table_select,
                has_column_privilege(current_user,'waitlist_entries','contact_verified_at','SELECT') AS waitlist_verification_read,
                has_column_privilege(current_user,'waitlist_entries','state','UPDATE') AS waitlist_state_update,
                has_column_privilege(current_user,'waitlist_entries','contact_verified_at','UPDATE') AS waitlist_verification_update,
                has_table_privilege(current_user,'waitlist_entries','DELETE') AS waitlist_delete,
                has_table_privilege(current_user,'waitlist_offers','SELECT') AS offer_read,
                has_table_privilege(current_user,'waitlist_offers','INSERT') AS offer_table_insert,
                has_column_privilege(current_user,'waitlist_offers','organization_id','INSERT') AS offer_insert,
                has_table_privilege(current_user,'waitlist_offers','UPDATE') AS offer_table_update,
                has_column_privilege(current_user,'waitlist_offers','state','UPDATE') AS offer_state_update,
                has_column_privilege(current_user,'waitlist_offers','token_hash','UPDATE') AS offer_token_rotate,
                has_table_privilege(current_user,'waitlist_offers','DELETE') AS offer_delete,
                has_table_privilege(current_user,'waitlist_slot_actions','SELECT') AS slot_action_read,
                has_table_privilege(current_user,'waitlist_slot_actions','INSERT') AS slot_action_table_insert,
                has_column_privilege(current_user,'waitlist_slot_actions','organization_id','INSERT') AS slot_action_column_insert,
                has_table_privilege(current_user,'waitlist_slot_actions','UPDATE') AS slot_action_update,
                has_table_privilege(current_user,'waitlist_slot_actions','DELETE') AS slot_action_delete,
                has_table_privilege(current_user,'workspace_owner_transfers','SELECT') AS transfer_read,
                has_table_privilege(current_user,'workspace_owner_transfers','INSERT') AS transfer_insert,
                has_table_privilege(current_user,'workspace_owner_transfers','UPDATE') AS transfer_table_update,
                has_column_privilege(current_user,'workspace_owner_transfers','state','UPDATE') AS transfer_state_update,
                has_table_privilege(current_user,'workspace_owner_transfers','DELETE') AS transfer_delete`)
          ).rows;
          assert.deepEqual(grants, {
            activity_read: true,
            activity_insert: true,
            activity_table_update: false,
            activity_timestamp_update: true,
            activity_identity_update: false,
            receipt_read: true,
            receipt_insert: true,
            receipt_update: false,
            receipt_delete: false,
            mfa_read: true,
            mfa_insert: true,
            mfa_update: true,
            mfa_delete: true,
            membership_delete: false,
            membership_role_update: true,
            membership_active_update: true,
            membership_staff_update: true,
            waitlist_table_select: false,
            waitlist_verification_read: true,
            waitlist_state_update: true,
            waitlist_verification_update: false,
            waitlist_delete: false,
            offer_read: true,
            offer_table_insert: false,
            offer_insert: true,
            offer_table_update: false,
            offer_state_update: true,
            offer_token_rotate: true,
            offer_delete: false,
            slot_action_read: true,
            slot_action_table_insert: false,
            slot_action_column_insert: true,
            slot_action_update: false,
            slot_action_delete: false,
            transfer_read: true,
            transfer_insert: true,
            transfer_table_update: false,
            transfer_state_update: true,
            transfer_delete: false,
          });
          const policies = (
            await owner.query(
              `
              SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity, count(p.polname)::int AS policy_count
              FROM pg_class c LEFT JOIN pg_policy p ON p.polrelid=c.oid
              WHERE c.relname=ANY($1)
              GROUP BY c.relname,c.relrowsecurity,c.relforcerowsecurity`,
              [
                [
                  "auth_session_activity",
                  "workspace_creation_receipts",
                  "workspace_owner_transfers",
                  "waitlist_offers",
                  "waitlist_slot_actions",
                ],
              ],
            )
          ).rows;
          assert.equal(policies.length, 5);
          for (const policy of policies) {
            assert.equal(policy.relrowsecurity, true);
            assert.equal(policy.relforcerowsecurity, true);
            assert.ok(policy.policy_count > 0);
          }
          await assert.rejects(
            inTenantTransaction(runtime, tenants[0], (connection) =>
              connection.query(
                "UPDATE waitlist_entries SET contact_verified_at=now() WHERE organization_id=$1",
                [tenants[0]],
              ),
            ),
            { code: "42501" },
          );
        },
      );
      for (const table of tables) {
        const column = scopeColumn(table);
        recordB[table] = (
          await owner.query(`SELECT to_jsonb(t) AS record FROM "${table}" t WHERE "${column}"=$1`, [
            tenants[1],
          ])
        ).rows[0].record;
        await t.test(
          `${table}: own reads allowed; other tenant SELECT/UPDATE/DELETE/INSERT denied`,
          async () => {
            await inTenantTransaction(runtime, tenants[0], async (connection) => {
              const own = await connection.query(`SELECT 1 FROM "${table}" WHERE "${column}"=$1`, [
                tenants[0],
              ]);
              assert.ok(own.rowCount > 0);
              const hidden = await connection.query(
                `SELECT 1 FROM "${table}" WHERE "${column}"=$1`,
                [tenants[1]],
              );
              assert.equal(hidden.rowCount, 0);
              if (table !== "waitlist_slot_actions") {
                const updateColumn =
                  table === "memberships" ||
                  table === "waitlist_entries" ||
                  table === "waitlist_offers"
                    ? table === "memberships"
                      ? "role"
                      : "state"
                    : column;
                assert.equal(
                  (
                    await connection.query(
                      `UPDATE "${table}" SET "${updateColumn}"="${updateColumn}" WHERE "${column}"=$1`,
                      [tenants[1]],
                    )
                  ).rowCount,
                  0,
                );
                if (
                  table === "memberships" ||
                  table === "waitlist_entries" ||
                  table === "waitlist_offers"
                )
                  await assert.rejects(
                    connection.query(`DELETE FROM "${table}" WHERE "${column}"=$1`, [tenants[1]]),
                    { code: "42501" },
                  );
                else
                  assert.equal(
                    (
                      await connection.query(`DELETE FROM "${table}" WHERE "${column}"=$1`, [
                        tenants[1],
                      ])
                    ).rowCount,
                    0,
                  );
              }
            });
            const clone = { ...recordB[table] };
            if ("id" in clone) clone.id = randomUUID();
            if ("slug" in clone) clone.slug = `rls-${randomUUID()}`;
            if (table === "memberships") clone.user_id = users[2];
            if ("idempotency_key" in clone) clone.idempotency_key = randomUUID();
            const columns = Object.keys(clone);
            await assert.rejects(
              inTenantTransaction(runtime, tenants[0], (connection) =>
                connection.query(
                  `INSERT INTO "${table}" (${columns.map((key) => `"${key}"`).join(",")}) VALUES (${columns.map((_, index) => `$${index + 1}`).join(",")})`,
                  Object.values(clone),
                ),
              ),
              { code: "42501" },
            );
          },
        );
      }
      await t.test(
        "missing context sees no tenant records; commit and rollback clear pooled context",
        async () => {
          for (const table of tables)
            assert.deepEqual((await runtime.query(`SELECT 1 FROM "${table}" LIMIT 1`)).rows, []);
          const backend = (await runtime.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
          for (const tenant of tenants) {
            await inTenantTransaction(runtime, tenant, async (connection) => {
              assert.equal(
                (await connection.query("SELECT pg_backend_pid() AS pid")).rows[0].pid,
                backend,
              );
              assert.equal(
                (await connection.query("SELECT id FROM organizations")).rows[0].id,
                tenant,
              );
            });
            assert.equal(
              (await runtime.query("SELECT count(*)::int AS n FROM organizations")).rows[0].n,
              0,
            );
          }
          await assert.rejects(
            inTenantTransaction(runtime, tenants[0], async (connection) => {
              await connection.query("UPDATE organizations SET name='Must roll back' WHERE id=$1", [
                tenants[0],
              ]);
              throw new Error("Controlled rollback");
            }),
            /Controlled rollback/,
          );
          assert.equal(
            (await owner.query("SELECT name FROM organizations WHERE id=$1", [tenants[0]])).rows[0]
              .name,
            "Synthetic RLS tenant",
          );
          assert.equal(
            (await runtime.query("SELECT count(*)::int AS n FROM organizations")).rows[0].n,
            0,
          );
        },
      );
      await t.test(
        "same-tenant foreign keys reject a staff reference from another tenant",
        async () => {
          const clone = {
            ...recordB.appointments,
            organization_id: tenants[0],
            id: randomUUID(),
            service_id: (
              await owner.query("SELECT id FROM services WHERE organization_id=$1", [tenants[0]])
            ).rows[0].id,
            idempotency_key: randomUUID(),
          };
          const columns = Object.keys(clone);
          await assert.rejects(
            inTenantTransaction(runtime, tenants[0], (connection) =>
              connection.query(
                `INSERT INTO appointments (${columns.map((key) => `"${key}"`).join(",")}) VALUES (${columns.map((_, index) => `$${index + 1}`).join(",")})`,
                Object.values(clone),
              ),
            ),
            { code: "23503" },
          );
        },
      );
    } finally {
      for (const table of [...tables].reverse())
        await owner.query(`DELETE FROM "${table}" WHERE "${scopeColumn(table)}"=ANY($1::uuid[])`, [
          tenants,
        ]);
      await owner.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [users]);
      await runtime.end();
      await owner.end();
    }
  },
);
