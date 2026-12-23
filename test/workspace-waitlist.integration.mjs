import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrateTestDatabase } from "../tools/migrate-test-database.mjs";
import { createWorkspace } from "../src/server/workspace.ts";
import { defaultPreferences } from "../src/lib/bookslot/seed.ts";
import { createApi } from "../src/server/api.ts";
import { inTenantTransaction } from "../src/server/transaction.ts";

test(
  "workspace waitlist: tenant-scoped, role-bound, idempotent add/cancel and private customer fields",
  { skip: !process.env.DATABASE_TEST_MIGRATOR_URL && "Disposable DB roles required" },
  async (t) => {
    await migrateTestDatabase();
    const ownerPool = new Pool({
      connectionString: process.env.DATABASE_TEST_MIGRATOR_URL,
      max: 2,
    });
    const runtime = new Pool({ connectionString: process.env.DATABASE_TEST_URL, max: 4 });
    const users = {
      owner: randomUUID(),
      manager: randomUUID(),
      staff: randomUUID(),
      viewer: randomUUID(),
      outsider: randomUUID(),
    };
    const email = (id) => `${id}@example.test`;
    const origin = "http://localhost:3100";
    const tenants = new Set();
    let workspaceId;
    let activeUser = users.manager;
    const api = createApi(
      runtime,
      {
        deliveryReady: false,
        handler: async () => new Response(),
        api: {
          getSession: async () => ({
            user: { id: activeUser, email: email(activeUser), emailVerified: true },
            session: { id: `waitlist-${activeUser}`, expiresAt: new Date(Date.now() + 60_000) },
          }),
        },
      },
      origin,
    );
    const request = (path, method = "GET", body) =>
      api(
        new Request(origin + path, {
          method,
          headers: { origin, ...(body ? { "content-type": "application/json" } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      );
    try {
      for (const id of Object.values(users))
        await ownerPool.query(
          'INSERT INTO "user"(id,name,email,"emailVerified") VALUES($1,$2,$3,true)',
          [id, `Waitlist user ${id.slice(0, 8)}`, email(id)],
        );
      workspaceId = (
        await createWorkspace(
          runtime,
          users.owner,
          {
            name: "Synthetic waitlist workspace",
            slug: `waitlist-${randomUUID()}`,
            staffName: "Alex Resource",
            timezone: "UTC",
            preferences: { ...defaultPreferences, verification: false, allowed: [] },
            service: {
              name: "Consultation",
              duration: 30,
              buffer: 0,
              price: 20,
            },
          },
          randomUUID(),
        )
      ).id;
      tenants.add(workspaceId);
      const resources = (
        await ownerPool.query(
          "SELECT (SELECT id FROM staff WHERE organization_id=$1 ORDER BY id LIMIT 1) AS staff_id,(SELECT id FROM services WHERE organization_id=$1 LIMIT 1) AS service_id,(SELECT version FROM organizations WHERE id=$1) AS version",
          [workspaceId],
        )
      ).rows[0];
      const otherStaff = randomUUID();
      await ownerPool.query(
        "INSERT INTO staff(organization_id,id,name,configuration) VALUES($1,$2,'Morgan Resource',$3)",
        [workspaceId, otherStaff, JSON.stringify({ role: "Staff", daysOff: [], timeOff: [] })],
      );
      await ownerPool.query(
        "INSERT INTO memberships(organization_id,user_id,role,active,staff_id) VALUES($1,$2,'manager',true,NULL),($1,$3,'staff',true,$4),($1,$5,'viewer',true,NULL)",
        [workspaceId, users.manager, users.staff, resources.staff_id, users.viewer],
      );

      await t.test(
        "manager join is audited, operation replay is stable and contact fields stay private",
        async () => {
          const operationId = randomUUID();
          const now = Date.now();
          const input = {
            operationId,
            expectedVersion: resources.version,
            name: "Synthetic Waitlist Customer",
            email: "waitlist-private@example.test",
            contactConsent: true,
            serviceId: resources.service_id,
            staffId: resources.staff_id,
            earliestAt: now,
            latestAt: now + 14 * 86_400_000,
          };
          const noConsent = await request(`/api/workspace/${workspaceId}/waitlist`, "POST", {
            ...input,
            operationId: randomUUID(),
            contactConsent: false,
          });
          assert.equal(noConsent.status, 400);
          const added = await request(`/api/workspace/${workspaceId}/waitlist`, "POST", input);
          assert.equal(added.status, 201, JSON.stringify(await added.clone().json()));
          const result = await added.json();
          assert.equal(result.replayed, false);
          assert.equal(result.customerName, input.name);
          assert.equal("email" in result, false);
          const replay = await request(`/api/workspace/${workspaceId}/waitlist`, "POST", input);
          assert.equal(replay.status, 200);
          assert.deepEqual(
            { id: (await replay.json()).id, replayed: true },
            { id: result.id, replayed: true },
          );
          const changed = await request(`/api/workspace/${workspaceId}/waitlist`, "POST", {
            ...input,
            name: "Different contact",
          });
          assert.equal(changed.status, 409);
          const duplicate = await request(`/api/workspace/${workspaceId}/waitlist`, "POST", {
            ...input,
            operationId: randomUUID(),
            expectedVersion: result.workspaceVersion,
          });
          assert.equal(duplicate.status, 409);
          const listed = await (await request(`/api/workspace/${workspaceId}/waitlist`)).json();
          assert.equal(listed.entries.length, 1);
          assert.equal(listed.entries[0].id, result.id);
          assert.equal(listed.entries[0].state, "active");
          assert.equal(listed.entries[0].contactConsent, true);
          assert.equal(listed.entries[0].contactVerified, false);
          assert.equal("email" in listed.entries[0], false);
          const evidence = await ownerPool.query(
            `SELECT o.kind,o.payload,c.email,w.contact_consent_at,w.contact_verified_at
           FROM outbox o
           JOIN waitlist_entries w ON w.organization_id=o.organization_id AND w.id=o.aggregate_id
           JOIN customers c ON c.organization_id=w.organization_id AND c.id=w.customer_id
           WHERE o.organization_id=$1 AND w.id=$2`,
            [workspaceId, result.id],
          );
          assert.equal(evidence.rowCount, 1);
          assert.equal(evidence.rows[0].kind, "waitlist.entry-created.v1");
          assert.equal(evidence.rows[0].payload.operationId, operationId);
          assert.equal(JSON.stringify(evidence.rows[0].payload).includes(input.email), false);
          assert.equal(evidence.rows[0].email, input.email);
          assert.ok(evidence.rows[0].contact_consent_at instanceof Date);
          assert.equal(evidence.rows[0].contact_verified_at, null);
          const createdEvent = await ownerPool.query(
            "SELECT count(*)::int AS count FROM workspace_events WHERE organization_id=$1 AND action='waitlist.entry-created'",
            [workspaceId],
          );
          assert.equal(createdEvent.rows[0].count, 1);
          let latestWorkspaceVersion = listed.version;
          activeUser = users.manager;
          const managerEntry = await request(`/api/workspace/${workspaceId}/waitlist`, "POST", {
            operationId: randomUUID(),
            expectedVersion: listed.version,
            name: "Another Synthetic Customer",
            email: "second-waiter@example.test",
            contactConsent: true,
            serviceId: null,
            staffId: otherStaff,
            earliestAt: now,
            latestAt: now + 7 * 86_400_000,
          });
          assert.equal(managerEntry.status, 201);
          const record = await managerEntry.json();
          latestWorkspaceVersion = record.workspaceVersion;
          activeUser = users.staff;
          const staffList = await (await request(`/api/workspace/${workspaceId}/waitlist`)).json();
          assert.equal(staffList.entries.length, 1);
          assert.equal(staffList.entries[0].id, result.id);
          assert.equal(
            (
              await request(`/api/workspace/${workspaceId}/waitlist/${record.id}`, "POST", {
                operationId: randomUUID(),
                expectedWorkspaceVersion: record.workspaceVersion,
                expectedVersion: record.version,
              })
            ).status,
            404,
          );
          assert.equal(
            (
              await request(`/api/workspace/${workspaceId}/waitlist`, "POST", {
                operationId: randomUUID(),
                expectedVersion: record.workspaceVersion,
                name: "Forged assignment",
                email: "forged@example.test",
                contactConsent: true,
                serviceId: null,
                staffId: otherStaff,
                earliestAt: now,
                latestAt: now + 7 * 86_400_000,
              })
            ).status,
            404,
          );
          activeUser = users.viewer;
          assert.equal((await request(`/api/workspace/${workspaceId}/waitlist`)).status, 403);
          activeUser = users.outsider;
          assert.equal((await request(`/api/workspace/${workspaceId}/waitlist`)).status, 403);
          activeUser = users.manager;
          const cancelInput = {
            operationId: randomUUID(),
            expectedWorkspaceVersion: latestWorkspaceVersion,
            expectedVersion: result.version,
          };
          const cancelled = await request(
            `/api/workspace/${workspaceId}/waitlist/${result.id}`,
            "POST",
            {
              ...cancelInput,
            },
          );
          assert.equal(cancelled.status, 200, JSON.stringify(await cancelled.clone().json()));
          const removed = await cancelled.json();
          assert.equal(removed.state, "cancelled");
          const replayCancel = await request(
            `/api/workspace/${workspaceId}/waitlist/${result.id}`,
            "POST",
            cancelInput,
          );
          assert.equal(replayCancel.status, 200);
          assert.equal((await replayCancel.json()).replayed, true);
          const cancelledEntry = (
            await (await request(`/api/workspace/${workspaceId}/waitlist`)).json()
          ).entries.find((entry) => entry.id === result.id);
          assert.equal(cancelledEntry.state, "cancelled");
        },
      );
    } finally {
      for (const tenant of tenants) {
        await inTenantTransaction(ownerPool, tenant, async (connection) => {
          await connection.query("DELETE FROM waitlist_entries WHERE organization_id=$1", [tenant]);
          await connection.query("DELETE FROM operation_receipts WHERE organization_id=$1", [
            tenant,
          ]);
          await connection.query("DELETE FROM workspace_events WHERE organization_id=$1", [tenant]);
          await connection.query("DELETE FROM outbox WHERE organization_id=$1", [tenant]);
          await connection.query("DELETE FROM customers WHERE organization_id=$1", [tenant]);
          await connection.query("DELETE FROM memberships WHERE organization_id=$1", [tenant]);
          await connection.query("DELETE FROM services WHERE organization_id=$1", [tenant]);
          await connection.query("DELETE FROM staff WHERE organization_id=$1", [tenant]);
        });
        await ownerPool.query("DELETE FROM organizations WHERE id=$1", [tenant]);
      }
      await ownerPool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [Object.values(users)]);
      await runtime.end();
      await ownerPool.end();
    }
  },
);
