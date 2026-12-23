import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrateTestDatabase } from "../tools/migrate-test-database.mjs";
import { createWorkspace, workspaceCreationStatus } from "../src/server/workspace.ts";
import { defaultPreferences } from "../src/lib/bookslot/seed.ts";
import { inTenantTransaction } from "../src/server/transaction.ts";
import { createApi } from "../src/server/api.ts";
import { VerificationRequired } from "../src/server/identity-verification.ts";
test(
  "workspace creation: restricted PostgreSQL atomic receipts, races, current ownership and lost acknowledgements",
  { skip: !process.env.DATABASE_TEST_MIGRATOR_URL && "Disposable DB roles required" },
  async (t) => {
    await migrateTestDatabase();
    const owner = new Pool({ connectionString: process.env.DATABASE_TEST_MIGRATOR_URL, max: 2 }),
      runtime = new Pool({ connectionString: process.env.DATABASE_TEST_URL, max: 4 });
    const users = [randomUUID(), randomUUID()],
      tenants = new Set(),
      operation = randomUUID();
    const setup = {
      name: "Synthetic creation business",
      slug: `create-${randomUUID()}`,
      staffName: "Alex",
      timezone: "UTC",
      preferences: {
        ...defaultPreferences,
        verification: false,
        allowed: [" FRIEND@Example.test "],
      },
      service: { name: "Consultation", duration: 30, buffer: 5, price: 20 },
    };
    let original;
    const status = (op, user = users[0]) => workspaceCreationStatus(runtime, user, op);
    const create = async (payload = setup, op = operation, user = users[0], pool = runtime) => {
      const value = await createWorkspace(pool, user, payload, op);
      tenants.add(value.id);
      return value;
    };
    try {
      for (const user of users)
        await owner.query(
          'INSERT INTO "user"(id,name,email,"emailVerified") VALUES($1,\'Synthetic creation actor\',$2,true)',
          [user, `${user}@example.test`],
        );
      await t.test(
        "twelve same-key attempts create exactly one unpublished tenant, resource pair, membership, event, outbox and receipt",
        async () => {
          const results = await Promise.all(Array.from({ length: 12 }, () => create()));
          original = results[0];
          assert.equal(new Set(results.map((value) => value.id)).size, 1);
          assert.equal(results.filter((value) => !value.replayed).length, 1);
          assert.ok(results.every((value) => value.published === false));
          for (const table of ["staff", "services", "memberships", "workspace_events", "outbox"]) {
            const count = (
              await owner.query(
                `SELECT count(*)::int AS n FROM ${table} WHERE organization_id=$1`,
                [original.id],
              )
            ).rows[0].n;
            assert.equal(count, 1, table);
          }
          for (const table of ["appointments", "customers"])
            assert.equal(
              (
                await owner.query(
                  `SELECT count(*)::int AS n FROM ${table} WHERE organization_id=$1`,
                  [original.id],
                )
              ).rows[0].n,
              0,
            );
          assert.equal(
            (await owner.query("SELECT published FROM organizations WHERE id=$1", [original.id]))
              .rows[0].published,
            false,
          );
          const receipts = await inTenantTransaction(
            owner,
            "user-list",
            async (c) =>
              (
                await c.query(
                  "SELECT operation_id FROM workspace_creation_receipts WHERE user_id=$1",
                  [users[0]],
                )
              ).rows,
            users[0],
          );
          assert.equal(receipts.length, 1);
        },
      );
      await t.test(
        "canonical retries and status stay actor-scoped; missing context and metadata rewriting are denied",
        async () => {
          const replay = await create({
            ...setup,
            name: "  " + setup.name + "  ",
            preferences: { ...setup.preferences, allowed: ["friend@example.test"] },
          });
          assert.equal(replay.id, original.id);
          assert.equal(replay.replayed, true);
          const receipt = await status(operation);
          assert.equal(receipt.found, true);
          assert.equal(receipt.result.id, original.id);
          assert.deepEqual(await status(operation, users[1]), { found: false });
          assert.equal(
            (await runtime.query("SELECT * FROM workspace_creation_receipts")).rows.length,
            0,
          );
          const foreign = await inTenantTransaction(
            runtime,
            "user-list",
            async (c) =>
              (
                await c.query("SELECT * FROM workspace_creation_receipts WHERE operation_id=$1", [
                  operation,
                ])
              ).rows,
            users[1],
          );
          assert.equal(foreign.length, 0);
          await assert.rejects(
            inTenantTransaction(
              runtime,
              "user-list",
              (c) =>
                c.query("UPDATE workspace_creation_receipts SET request_hash=$1 WHERE user_id=$2", [
                  "0".repeat(64),
                  users[0],
                ]),
              users[0],
            ),
            (e) => e.code === "42501",
          );
          const ownB = await create(
            { ...setup, slug: `other-${randomUUID()}` },
            operation,
            users[1],
          );
          assert.notEqual(ownB.id, original.id);
          assert.equal((await status(operation, users[1])).result.id, ownB.id);
          await assert.rejects(
            create({ ...setup, name: "Different payload" }),
            (e) => e.code === "OPERATION_CONFLICT",
          );
        },
      );
      await t.test(
        "replay rechecks canonical verification and current ownership rather than restoring revoked access",
        async () => {
          await owner.query(
            "INSERT INTO memberships(organization_id,user_id,role,active) VALUES($1,$2,'owner',true)",
            [original.id, users[1]],
          );
          await owner.query(
            "UPDATE memberships SET active=false WHERE organization_id=$1 AND user_id=$2",
            [original.id, users[0]],
          );
          await assert.rejects(create(), (e) => e.name === "AccessDenied");
          await assert.rejects(status(operation), (e) => e.name === "AccessDenied");
          await owner.query(
            "UPDATE memberships SET active=true,role='viewer' WHERE organization_id=$1 AND user_id=$2",
            [original.id, users[0]],
          );
          await assert.rejects(create(), (e) => e.name === "AccessDenied");
          await owner.query(
            "UPDATE memberships SET role='owner' WHERE organization_id=$1 AND user_id=$2",
            [original.id, users[0]],
          );
          await owner.query('UPDATE "user" SET "emailVerified"=false WHERE id=$1', [users[0]]);
          try {
            await assert.rejects(create(), (e) => e instanceof VerificationRequired);
          } finally {
            await owner.query('UPDATE "user" SET "emailVerified"=true WHERE id=$1', [users[0]]);
          }
          assert.equal((await status(operation)).result.id, original.id);
        },
      );
      await t.test(
        "receipt failure rolls back every new row; committed lost acknowledgement recovers the original IDs",
        async () => {
          const failingOperation = randomUUID(),
            draft = { ...setup, slug: `rollback-${randomUUID()}` };
          let attemptedId;
          const failing = {
            async connect() {
              const c = await runtime.connect();
              return {
                query(sql, values) {
                  if (sql.startsWith("INSERT INTO organizations")) attemptedId = values[0];
                  if (sql.startsWith("INSERT INTO workspace_creation_receipts"))
                    throw new Error("Controlled creation receipt failure");
                  return c.query(sql, values);
                },
                release(error) {
                  c.release(error);
                },
              };
            },
          };
          await assert.rejects(
            create(draft, failingOperation, users[0], failing),
            /Controlled creation receipt failure/,
          );
          assert.deepEqual(await status(failingOperation), { found: false });
          for (const table of ["staff", "services", "memberships", "workspace_events", "outbox"])
            assert.equal(
              (
                await owner.query(
                  `SELECT count(*)::int AS n FROM ${table} WHERE organization_id=$1`,
                  [attemptedId],
                )
              ).rows[0].n,
              0,
            );
          assert.equal(
            (await owner.query("SELECT id FROM organizations WHERE slug=$1", [draft.slug])).rows
              .length,
            0,
          );
          const healthy = await create(draft, failingOperation);
          assert.notEqual(healthy.id, attemptedId);
          const lostOp = randomUUID(),
            lostDraft = { ...setup, slug: `lost-${randomUUID()}` };
          let lostId,
            discarded = false;
          const lost = {
            async connect() {
              const c = await runtime.connect();
              return {
                async query(sql, values) {
                  if (sql.startsWith("INSERT INTO organizations")) lostId = values[0];
                  const value = await c.query(sql, values);
                  if (sql === "COMMIT") throw new Error("Controlled creation acknowledgement loss");
                  return value;
                },
                release(error) {
                  discarded = !!error;
                  c.release(error);
                },
              };
            },
          };
          await assert.rejects(
            create(lostDraft, lostOp, users[0], lost),
            /Controlled creation acknowledgement loss/,
          );
          tenants.add(lostId);
          assert.equal(discarded, true);
          const found = await status(lostOp);
          assert.equal(found.found, true);
          assert.equal(found.result.id, lostId);
          assert.equal((await create(lostDraft, lostOp)).id, lostId);
          assert.equal(
            (
              await owner.query("SELECT count(*)::int AS n FROM organizations WHERE slug=$1", [
                lostDraft.slug,
              ])
            ).rows[0].n,
            1,
          );
        },
      );
      await t.test(
        "HTTP operations validate IDs and expose private receipt projection without accepting claimed actor fields",
        async () => {
          const origin = "http://localhost:3100",
            api = createApi(
              runtime,
              {
                handler: async () => Response.json({}),
                api: {
                  getSession: async () => ({
                    user: { id: users[0], emailVerified: true },
                    session: { id: "synthetic-adapter", expiresAt: new Date(Date.now() + 60000) },
                  }),
                },
              },
              origin,
            );
          const post = (path, body) =>
            api(
              new Request(origin + path, {
                method: "POST",
                headers: { origin, "content-type": "application/json" },
                body: JSON.stringify(body),
              }),
            );
          const op = randomUUID(),
            input = { ...setup, slug: `api-${randomUUID()}`, operationId: op };
          const response = await post("/api/workspaces", input);
          assert.equal(response.status, 201);
          const record = await response.json();
          tenants.add(record.id);
          const repeated = await post("/api/workspaces", input);
          assert.equal(repeated.status, 200);
          assert.equal((await repeated.json()).id, record.id);
          const receipt = await post("/api/workspaces/creation-status", { operationId: op });
          assert.equal(receipt.status, 200);
          assert.equal(receipt.headers.get("cache-control"), "no-store, private");
          assert.equal((await receipt.json()).result.id, record.id);
          assert.equal(
            (await post("/api/workspaces", { ...input, operationId: null })).status,
            400,
          );
          assert.equal(
            (await post("/api/workspaces/creation-status", { operationId: op, userId: users[1] }))
              .status,
            400,
          );
        },
      );
    } finally {
      for (const tenant of tenants) {
        for (const table of ["outbox", "workspace_events", "services", "staff", "memberships"])
          await inTenantTransaction(owner, tenant, (c) =>
            c.query(`DELETE FROM ${table} WHERE organization_id=$1`, [tenant]),
          );
        await owner.query("DELETE FROM organizations WHERE id=$1", [tenant]);
      }
      await owner.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [users]);
      await runtime.end();
      await owner.end();
    }
  },
);
