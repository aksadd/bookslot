import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrateTestDatabase } from "../tools/migrate-test-database.mjs";
import { createWorkspace } from "../src/server/workspace.ts";
import { defaultPreferences } from "../src/lib/bookslot/seed.ts";
import { createApi } from "../src/server/api.ts";

test(
  "tenant audit is atomic, redacted, owner-scoped and inaccessible to the runtime role",
  { skip: !process.env.DATABASE_TEST_MIGRATOR_URL && "Dedicated disposable DB roles required" },
  async () => {
    await migrateTestDatabase();
    const owner = new Pool({ connectionString: process.env.DATABASE_TEST_MIGRATOR_URL, max: 2 });
    const runtime = new Pool({ connectionString: process.env.DATABASE_TEST_URL, max: 4 });
    const ownerUser = randomUUID();
    const viewerUser = randomUUID();
    const sessions = new Map();
    const origin = "http://localhost:3100";
    const auth = {
      persistentDatabase: true,
      handler: async () => Response.json({ error: "Not found" }, { status: 404 }),
      api: {
        getSession: async ({ headers }) => sessions.get(headers.get("cookie")) ?? null,
        verifyPassword: async () => Response.json({ status: true }),
      },
    };
    const sessionFor = (userId) => {
      const id = randomUUID();
      const cookie = `audit-session-${userId}`;
      sessions.set(cookie, {
        user: { id: userId, emailVerified: true },
        session: { id, expiresAt: new Date(Date.now() + 60 * 60_000) },
      });
      return cookie;
    };
    const ownerCookie = sessionFor(ownerUser);
    const viewerCookie = sessionFor(viewerUser);
    const api = createApi(runtime, auth, origin);
    let workspace;
    try {
      for (const userId of [ownerUser, viewerUser])
        await owner.query(
          'INSERT INTO "user"(id,name,email,"emailVerified") VALUES($1,$2,$3,true)',
          [userId, "Synthetic audit user", `${userId}@example.test`],
        );
      workspace = await createWorkspace(runtime, ownerUser, {
        name: "Synthetic audit workspace",
        slug: `audit-${randomUUID()}`,
        staffName: "Synthetic specialist",
        timezone: "UTC",
        preferences: {
          ...defaultPreferences,
          verification: false,
          notice: 0,
          weekly: Object.fromEntries(
            Array.from({ length: 7 }, (_, index) => [
              String(index),
              { enabled: true, start: "00:00", end: "23:30" },
            ]),
          ),
        },
        service: { name: "Synthetic service", duration: 30, buffer: 0, price: 0 },
      });
      await owner.query(
        "INSERT INTO memberships(organization_id,user_id,role) VALUES($1,$2,'viewer')",
        [workspace.id, viewerUser],
      );

      const post = (cookie, command) =>
        api(
          new Request(`${origin}/api/workspace/${workspace.id}/commands`, {
            method: "POST",
            headers: {
              origin,
              cookie,
              "content-type": "application/json",
            },
            body: JSON.stringify(command),
          }),
        );
      const getAudit = (cookie, query = "") =>
        api(
          new Request(`${origin}/api/workspace/${workspace.id}/audit${query}`, {
            headers: { cookie },
          }),
        );
      const exportAudit = (cookie, query = "") =>
        api(
          new Request(`${origin}/api/workspace/${workspace.id}/audit/export${query}`, {
            headers: { cookie },
          }),
        );
      const operationId = randomUUID();
      const date = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
      const create = {
        kind: "appointment.create",
        operationId,
        serviceId: workspace.serviceId,
        staffId: workspace.staffId,
        date,
        time: "14:00",
        name: "Private synthetic customer name",
        email: "private.synthetic@example.test",
        phone: "+1 555 010 0000",
        notes: "Never store this private note in audit state",
      };
      const createdResponse = await post(ownerCookie, create);
      assert.equal(createdResponse.status, 200);
      const created = await createdResponse.json();
      assert.equal(created.version, 1);
      const replayResponse = await post(ownerCookie, create);
      assert.equal((await replayResponse.json()).replayed, true);

      const customerOperationId = randomUUID();
      const customerResponse = await post(ownerCookie, {
        kind: "customer.create",
        operationId: customerOperationId,
        draft: {
          name: "Private synthetic directory name",
          email: "private.directory@example.test",
          phone: "+1 555 010 0001",
          notes: "This note must not appear in audit state",
        },
      });
      assert.equal(customerResponse.status, 200);
      const customer = await customerResponse.json();
      assert.equal(customer.version, 1);

      const [workspaceState] = (
        await owner.query("SELECT version,event_token FROM organizations WHERE id=$1", [
          workspace.id,
        ])
      ).rows;
      const publicationOperationId = randomUUID();
      const publicationResponse = await post(ownerCookie, {
        kind: "business.publication",
        operationId: publicationOperationId,
        expectedVersion: workspaceState.version,
        expectedEventCursor: workspaceState.event_token,
        published: true,
      });
      assert.equal(publicationResponse.status, 200);
      assert.equal((await publicationResponse.json()).published, true);

      const resourceOperationId = randomUUID();
      const resourceResponse = await post(ownerCookie, {
        kind: "service.enabled",
        operationId: resourceOperationId,
        serviceId: workspace.serviceId,
        expectedVersion: 1,
        enabled: false,
      });
      assert.equal(resourceResponse.status, 200);
      assert.equal((await resourceResponse.json()).version, 2);

      const deniedOperationId = randomUUID();
      const denied = await post(viewerCookie, {
        kind: "appointment.notes",
        operationId: deniedOperationId,
        appointmentId: created.id,
        expectedVersion: created.version,
        notes: "Viewer must not write this note",
      });
      assert.equal(denied.status, 403);
      const deniedMemberChange = await api(
        new Request(`${origin}/api/workspace/${workspace.id}/members/${ownerUser}`, {
          method: "POST",
          headers: { origin, cookie: viewerCookie, "content-type": "application/json" },
          body: JSON.stringify({
            role: "manager",
            active: true,
            expectedVersion: 1,
            currentPassword: "synthetic-password-proof",
          }),
        }),
      );
      assert.equal(deniedMemberChange.status, 403);

      const firstPage = await getAudit(ownerCookie, "?limit=1");
      assert.equal(firstPage.status, 200);
      const first = await firstPage.json();
      assert.equal(first.events.length, 1);
      assert.ok(first.nextCursor);
      const allEvents = [...first.events];
      let cursor = first.nextCursor;
      while (cursor) {
        const nextResponse = await getAudit(
          ownerCookie,
          `?limit=1&cursor=${encodeURIComponent(cursor)}`,
        );
        assert.equal(nextResponse.status, 200);
        const next = await nextResponse.json();
        allEvents.push(...next.events);
        cursor = next.nextCursor;
      }
      assert.equal(allEvents.filter((event) => event.operationId === operationId).length, 1);
      assert.equal(
        allEvents.filter((event) => event.operationId === customerOperationId).length,
        1,
      );
      assert.equal(
        allEvents.filter((event) => event.operationId === publicationOperationId).length,
        1,
      );
      assert.equal(
        allEvents.filter((event) => event.operationId === resourceOperationId).length,
        1,
      );
      assert.equal(allEvents.filter((event) => event.operationId === deniedOperationId).length, 1);
      const success = allEvents.find((event) => event.operationId === operationId);
      const customerSuccess = allEvents.find((event) => event.operationId === customerOperationId);
      const publicationSuccess = allEvents.find(
        (event) => event.operationId === publicationOperationId,
      );
      const resourceSuccess = allEvents.find((event) => event.operationId === resourceOperationId);
      const denial = allEvents.find((event) => event.operationId === deniedOperationId);
      const memberDenial = allEvents.find(
        (event) => event.action === "workspace.member-change.denied",
      );
      assert.equal(success.outcome, "success");
      assert.deepEqual(success.after, {
        id: created.id,
        version: 1,
        status: "Confirmed",
        date,
        time: "14:00",
        staffId: workspace.staffId,
        serviceId: workspace.serviceId,
      });
      assert.equal(JSON.stringify(success).includes("Private synthetic customer name"), false);
      assert.equal(JSON.stringify(success).includes("private.synthetic@example.test"), false);
      assert.equal(customerSuccess.outcome, "success");
      assert.deepEqual(customerSuccess.after, { id: customer.id, version: 1, archived: false });
      assert.equal(
        JSON.stringify(customerSuccess).includes("Private synthetic directory name"),
        false,
      );
      assert.equal(
        JSON.stringify(customerSuccess).includes("private.directory@example.test"),
        false,
      );
      assert.equal(publicationSuccess.action, "business.publication.publish");
      assert.equal(publicationSuccess.after.status, "published");
      assert.deepEqual(resourceSuccess.after, { id: workspace.serviceId, version: 2 });
      assert.equal(denial.outcome, "denied");
      assert.equal(denial.reason, "permission-denied");
      assert.deepEqual(denial.before, {});
      assert.deepEqual(denial.after, {});
      assert.equal(memberDenial.outcome, "denied");
      assert.deepEqual(memberDenial.before, {});
      assert.deepEqual(memberDenial.after, {});

      const viewerAudit = await getAudit(viewerCookie);
      assert.equal(viewerAudit.status, 403);
      const exported = await exportAudit(ownerCookie, "?limit=1000");
      assert.equal(exported.status, 200);
      assert.match(exported.headers.get("content-disposition"), /bookslot-audit\.json/);
      const exportedPayload = await exported.json();
      assert.equal(exportedPayload.events.length, 6);
      assert.equal(exportedPayload.truncated, false);
      assert.equal(
        JSON.stringify(exportedPayload).includes("private.synthetic@example.test"),
        false,
      );
      const boundedExport = await exportAudit(ownerCookie, "?limit=1");
      assert.equal((await boundedExport.json()).truncated, true);
      const viewerExport = await exportAudit(viewerCookie);
      assert.equal(viewerExport.status, 403);
      assert.equal((await exportAudit(ownerCookie, "?limit=1001")).status, 400);
      await assert.rejects(
        runtime.query("SELECT * FROM tenant_audit_events WHERE organization_id=$1", [workspace.id]),
        (error) => error?.code === "42501",
      );
      await assert.rejects(
        runtime.query(
          "UPDATE tenant_audit_events SET reason='user-requested' WHERE organization_id=$1",
          [workspace.id],
        ),
        (error) => error?.code === "42501",
      );
      await assert.rejects(
        runtime.query("DELETE FROM tenant_audit_events WHERE organization_id=$1", [workspace.id]),
        (error) => error?.code === "42501",
      );
    } finally {
      // Audit rows are append-only, so synthetic actors/workspace are retained in the disposable DB.
      await runtime.end();
      await owner.end();
    }
  },
);
