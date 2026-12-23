import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrateTestDatabase } from "../tools/migrate-test-database.mjs";
import { defaultPreferences } from "../src/lib/bookslot/seed.ts";
import { createWorkspace } from "../src/server/workspace.ts";
import { executePublicationCommand } from "../src/server/publication-commands.ts";
import { executeAppointmentCommand } from "../src/server/appointment-commands.ts";
import { VerificationRequired } from "../src/server/identity-verification.ts";
import { createPublicBooking } from "../src/server/booking.ts";
import { readPublicBusiness } from "../src/server/public-business.ts";
import { inTenantTransaction } from "../src/server/transaction.ts";

test(
  "publication commands: restricted PostgreSQL optimistic publication, current permissions, retries and rollback",
  { skip: !process.env.DATABASE_TEST_MIGRATOR_URL && "Disposable DB roles required" },
  async (t) => {
    await migrateTestDatabase();
    const owner = new Pool({ connectionString: process.env.DATABASE_TEST_MIGRATOR_URL, max: 2 }),
      runtime = new Pool({ connectionString: process.env.DATABASE_TEST_URL, max: 4 });
    const users = Array.from({ length: 5 }, () => randomUUID()),
      now = Date.now(),
      date = new Date(now + 86400000).toISOString().slice(0, 10);
    const identity = (index) => ({
      userId: users[index],
      sessionId: `synthetic-publication-${index}`,
      expiresAt: now + 86400000,
      revoked: false,
    });
    const prefs = {
      ...defaultPreferences,
      verification: false,
      notice: 0,
      weekly: Object.fromEntries(
        Array.from({ length: 7 }, (_, day) => [
          String(day),
          { enabled: true, start: "00:00", end: "23:30" },
        ]),
      ),
    };
    let workspace, other, publishedCommand, appointment;
    const control = async () =>
      (
        await owner.query("SELECT version,event_token,published FROM organizations WHERE id=$1", [
          workspace.id,
        ])
      ).rows[0];
    const command = async (published) => {
      const state = await control();
      return {
        kind: "business.publication",
        operationId: randomUUID(),
        expectedVersion: state.version,
        expectedEventCursor: state.event_token,
        published,
      };
    };
    const call = (input, index = 0, pool = runtime) =>
      executePublicationCommand(pool, workspace.id, identity(index), input, now);
    try {
      for (const id of users)
        await owner.query(
          'INSERT INTO "user" (id,name,email,"emailVerified") VALUES ($1,\'Synthetic publication operator\',$2,true)',
          [id, `${id}@example.test`],
        );
      const setup = {
        name: "Publication fixture",
        slug: `publication-${randomUUID()}`,
        staffName: "Alex",
        timezone: "UTC",
        preferences: prefs,
        service: { name: "Consultation", duration: 30, buffer: 0, price: 20 },
      };
      workspace = await createWorkspace(runtime, users[0], setup);
      other = await createWorkspace(runtime, users[4], {
        ...setup,
        slug: `publication-${randomUUID()}`,
      });
      await owner.query(
        "INSERT INTO memberships (organization_id,user_id,role,staff_id) VALUES ($1,$2,'manager',NULL),($1,$3,'staff',$5),($1,$4,'viewer',NULL)",
        [workspace.id, users[1], users[2], users[3], workspace.staffId],
      );
      await t.test(
        "twelve same-key publishes create one state change, audit, outbox and receipt",
        async () => {
          publishedCommand = await command(true);
          const results = await Promise.all(
            Array.from({ length: 12 }, () => call(publishedCommand)),
          );
          assert.equal(results.filter((result) => !result.replayed).length, 1);
          assert.ok(
            results.every(
              (result) =>
                result.published && result.version === publishedCommand.expectedVersion + 1,
            ),
          );
          const state = await control();
          assert.equal(state.published, true);
          assert.equal(state.version, 2);
          assert.notEqual(state.event_token, publishedCommand.expectedEventCursor);
          for (const [table, filter] of [
            ["workspace_events", "action='business.published'"],
            ["outbox", "kind='business.publication.v2'"],
            ["operation_receipts", "kind='business.publication'"],
          ])
            assert.equal(
              (
                await owner.query(
                  `SELECT count(*)::int AS n FROM ${table} WHERE organization_id=$1 AND ${filter}`,
                  [workspace.id],
                )
              ).rows[0].n,
              1,
            );
          const publicData = await readPublicBusiness(runtime, workspace.id);
          assert.equal(publicData.name, setup.name);
          appointment = await createPublicBooking(
            runtime,
            workspace.id,
            {
              serviceId: workspace.serviceId,
              staffId: workspace.staffId,
              date,
              time: "10:00",
              name: "Synthetic retained booking",
              email: "retained-publication@example.test",
              idempotencyKey: randomUUID(),
            },
            now,
          );
          await assert.rejects(
            call({ ...publishedCommand, published: false }),
            (e) => e.code === "OPERATION_CONFLICT",
          );
        },
      );
      await t.test(
        "event-only appointment changes invalidate the reviewed cursor even when organization version is unchanged",
        async () => {
          const pending = await command(false),
            before = await control();
          await executeAppointmentCommand(
            runtime,
            workspace.id,
            identity(0),
            {
              kind: "appointment.notes",
              operationId: randomUUID(),
              appointmentId: appointment.id,
              expectedVersion: 1,
              notes: "Synthetic publication revision test",
            },
            now,
          );
          const after = await control();
          assert.equal(after.version, before.version);
          assert.notEqual(after.event_token, before.event_token);
          await assert.rejects(call(pending), (e) => e.code === "VERSION_CONFLICT");
          assert.equal((await control()).published, true);
          assert.equal(
            (
              await owner.query(
                "SELECT count(*)::int AS n FROM operation_receipts WHERE organization_id=$1 AND operation_id=$2",
                [workspace.id, pending.operationId],
              )
            ).rows[0].n,
            0,
          );
        },
      );
      await t.test(
        "current role, active membership and canonical verification are checked before receipt replay",
        async () => {
          const input = await command(false),
            before = await control();
          for (const index of [2, 3, 4])
            await assert.rejects(call(input, index), (e) => e.name === "AccessDenied");
          await assert.rejects(
            executePublicationCommand(runtime, other.id, identity(0), input, now),
            (e) => e.name === "AccessDenied",
          );
          await assert.rejects(
            executePublicationCommand(
              runtime,
              workspace.id,
              { ...identity(0), expiresAt: now - 1 },
              input,
              now,
            ),
            (e) => e.name === "AccessDenied",
          );
          await owner.query('UPDATE "user" SET "emailVerified"=false WHERE id=$1', [users[0]]);
          try {
            await assert.rejects(call(input), (e) => e instanceof VerificationRequired);
          } finally {
            await owner.query('UPDATE "user" SET "emailVerified"=true WHERE id=$1', [users[0]]);
          }
          assert.deepEqual(await control(), before);
          const result = await call(input, 1);
          assert.equal(result.published, false);
          const noOp = await command(false),
            noOpState = await control();
          const first = await call(noOp, 1);
          assert.equal(first.version, noOpState.version);
          assert.deepEqual(await control(), noOpState);
          assert.equal((await call(noOp, 1)).replayed, true);
          await owner.query(
            "UPDATE memberships SET role='viewer' WHERE organization_id=$1 AND user_id=$2",
            [workspace.id, users[1]],
          );
          try {
            await assert.rejects(call(noOp, 1), (e) => e.name === "AccessDenied");
          } finally {
            await owner.query(
              "UPDATE memberships SET role='manager' WHERE organization_id=$1 AND user_id=$2",
              [workspace.id, users[1]],
            );
          }
          await owner.query(
            "UPDATE memberships SET active=false WHERE organization_id=$1 AND user_id=$2",
            [workspace.id, users[1]],
          );
          try {
            await assert.rejects(call(noOp, 1), (e) => e.name === "AccessDenied");
          } finally {
            await owner.query(
              "UPDATE memberships SET active=true WHERE organization_id=$1 AND user_id=$2",
              [workspace.id, users[1]],
            );
          }
        },
      );
      await t.test(
        "archived resources, incompatible assignments and absent availability cannot publish; invalid config can still be unpublished",
        async () => {
          const original = (
            await owner.query(
              "SELECT configuration FROM services WHERE organization_id=$1 AND id=$2",
              [workspace.id, workspace.serviceId],
            )
          ).rows[0].configuration;
          try {
            await owner.query(
              "UPDATE services SET configuration=jsonb_set(configuration,'{staff}','[\"Missing specialist\"]'::jsonb) WHERE organization_id=$1 AND id=$2",
              [workspace.id, workspace.serviceId],
            );
            await assert.rejects(call(await command(true)), (e) => e.code === "RULE_REJECTED");
            await owner.query(
              "UPDATE services SET configuration=$3 WHERE organization_id=$1 AND id=$2",
              [workspace.id, workspace.serviceId, original],
            );
            await owner.query(
              "UPDATE staff SET archived_at=now() WHERE organization_id=$1 AND id=$2",
              [workspace.id, workspace.staffId],
            );
            await assert.rejects(call(await command(true)), (e) => e.code === "RULE_REJECTED");
            await owner.query(
              "UPDATE staff SET archived_at=NULL WHERE organization_id=$1 AND id=$2",
              [workspace.id, workspace.staffId],
            );
            const closed = {
              ...prefs,
              weekly: Object.fromEntries(
                Object.entries(prefs.weekly).map(([day, hours]) => [
                  day,
                  { ...hours, enabled: false },
                ]),
              ),
            };
            await owner.query("UPDATE organizations SET preferences=$2 WHERE id=$1", [
              workspace.id,
              closed,
            ]);
            await assert.rejects(call(await command(true)), (e) => e.code === "RULE_REJECTED");
            await owner.query("UPDATE organizations SET preferences=$2 WHERE id=$1", [
              workspace.id,
              prefs,
            ]);
            assert.equal((await call(await command(true))).published, true);
            await owner.query("UPDATE organizations SET preferences=$2 WHERE id=$1", [
              workspace.id,
              { ...prefs, verification: true },
            ]);
            await assert.rejects(
              call(await command(true)),
              (e) => e.code === "INTEGRATION_REQUIRED",
            );
            assert.equal((await call(await command(false))).published, false);
          } finally {
            await owner.query(
              "UPDATE services SET configuration=$3 WHERE organization_id=$1 AND id=$2",
              [workspace.id, workspace.serviceId, original],
            );
            await owner.query(
              "UPDATE staff SET archived_at=NULL WHERE organization_id=$1 AND id=$2",
              [workspace.id, workspace.staffId],
            );
            await owner.query("UPDATE organizations SET preferences=$2 WHERE id=$1", [
              workspace.id,
              prefs,
            ]);
          }
        },
      );
      await t.test(
        "two independent actors race one reviewed revision; failed outbox rolls back state and receipt, unpublish retains bookings",
        async () => {
          const race = await command(true);
          const results = await Promise.allSettled([
            call(race),
            call({ ...race, operationId: randomUUID() }, 1),
          ]);
          assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
          assert.equal(
            results.filter(
              (result) => result.status === "rejected" && result.reason.code === "VERSION_CONFLICT",
            ).length,
            1,
          );
          const input = await command(false),
            before = await control();
          const failing = {
            async connect() {
              const connection = await runtime.connect();
              return {
                query(sql, values) {
                  if (/INSERT INTO outbox/.test(sql))
                    throw new Error("Controlled publication outbox failure");
                  return connection.query(sql, values);
                },
                release(error) {
                  connection.release(error);
                },
              };
            },
          };
          await assert.rejects(call(input, 0, failing), /Controlled publication outbox failure/);
          assert.deepEqual(await control(), before);
          assert.equal(
            (
              await owner.query(
                "SELECT count(*)::int AS n FROM operation_receipts WHERE organization_id=$1 AND operation_id=$2",
                [workspace.id, input.operationId],
              )
            ).rows[0].n,
            0,
          );
          assert.equal((await call(input)).published, false);
          assert.equal(
            (
              await owner.query("SELECT id FROM appointments WHERE organization_id=$1 AND id=$2", [
                workspace.id,
                appointment.id,
              ])
            ).rows[0].id,
            appointment.id,
          );
          await assert.rejects(
            readPublicBusiness(runtime, workspace.id),
            (e) => e.code === "NOT_FOUND",
          );
          assert.equal(
            (await owner.query("SELECT published FROM organizations WHERE id=$1", [other.id]))
              .rows[0].published,
            false,
          );
        },
      );
    } finally {
      const tenants = [workspace?.id, other?.id].filter(Boolean);
      for (const table of [
        "operation_receipts",
        "workspace_events",
        "outbox",
        "appointment_history",
        "appointments",
        "customers",
        "memberships",
        "services",
        "staff",
      ])
        for (const tenant of tenants)
          await inTenantTransaction(owner, tenant, (connection) =>
            connection.query(`DELETE FROM ${table} WHERE organization_id=$1`, [tenant]),
          );
      await owner.query("DELETE FROM organizations WHERE id=ANY($1::uuid[])", [tenants]);
      await owner.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [users]);
      await runtime.end();
      await owner.end();
    }
  },
);
