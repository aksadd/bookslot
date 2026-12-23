import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrateTestDatabase } from "../tools/migrate-test-database.mjs";
import { createApi } from "../src/server/api.ts";
import { createWorkspace } from "../src/server/workspace.ts";
import { defaultPreferences } from "../src/lib/bookslot/seed.ts";
import { inTenantTransaction } from "../src/server/transaction.ts";

test(
  "workspace onboarding: verified account drafts resume by step and create one unpublished workspace",
  { skip: !process.env.DATABASE_TEST_MIGRATOR_URL && "Disposable DB roles required" },
  async (t) => {
    await migrateTestDatabase();
    const owner = new Pool({ connectionString: process.env.DATABASE_TEST_MIGRATOR_URL, max: 2 });
    const runtime = new Pool({ connectionString: process.env.DATABASE_TEST_URL, max: 6 });
    const users = [randomUUID(), randomUUID(), randomUUID()];
    const tenants = new Set();
    let activeUser = users[0];
    const origin = "http://localhost:3100";
    const api = createApi(
      runtime,
      {
        handler: async () => Response.json({}),
        api: {
          getSession: async () => ({
            user: { id: activeUser, emailVerified: true },
            session: { id: `onboarding-${activeUser}`, expiresAt: new Date(Date.now() + 60_000) },
          }),
        },
      },
      origin,
    );
    const call = async (path, body, method = body === undefined ? "GET" : "POST") => {
      const response = await api(
        new Request(origin + path, {
          method,
          headers: {
            origin,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
      return { response, data: await response.json() };
    };
    try {
      for (const user of users)
        await owner.query(
          'INSERT INTO "user"(id,name,email,"emailVerified") VALUES($1,\'Synthetic onboarding actor\',$2,true)',
          [user, `${user}@example.test`],
        );
      await t.test(
        "database RLS hides every draft without current-user context and across users",
        async () => {
          const started = await call("/api/account/onboarding", { startFresh: false });
          assert.equal(started.response.status, 200);
          const draft = started.data.draft;
          assert.equal(draft.state, "in_progress");
          const noContext = await runtime.query("SELECT * FROM workspace_onboarding_drafts");
          assert.deepEqual(noContext.rows, []);
          activeUser = users[1];
          assert.equal((await call("/api/account/onboarding", undefined)).data.draft, null);
          activeUser = users[0];
          const flags = await owner.query(
            "SELECT c.relrowsecurity,c.relforcerowsecurity FROM pg_class c WHERE c.oid='workspace_onboarding_drafts'::regclass",
          );
          assert.equal(flags.rows[0].relrowsecurity, true);
          assert.equal(flags.rows[0].relforcerowsecurity, true);
        },
      );

      let draft = (await call("/api/account/onboarding", undefined)).data.draft;
      const business = {
        name: "Synthetic resumable studio",
        industry: "Health & wellness",
        owner: "Alex Owner",
        slug: `onboard-${randomUUID().slice(0, 8)}`,
      };
      const values = [
        business,
        {
          timezone: "Europe/Paris",
          address: "5 Rue des Tests",
          contact: "owner@example.test",
          phone: "+33100000000",
        },
        {
          name: "First consultation",
          duration: 45,
          buffer: 10,
          price: 55,
          location: "Virtual",
          description: "Synthetic service",
        },
        {
          weekly: Object.fromEntries(
            Array.from({ length: 7 }, (_, day) => [
              String(day),
              { enabled: day > 0 && day < 6, start: "09:00", end: "17:00" },
            ]),
          ),
        },
        { cancellation: 24, notice: 2, reminder: 24, deadline: 2 },
        { accent: "#5f55b8", welcome: "Welcome to the synthetic studio." },
      ];
      const steps = ["business", "location", "service", "hours", "policies", "branding"];

      await t.test(
        "each validated step persists and reload resumes the first incomplete step",
        async () => {
          assert.equal(draft.completedStep, 0);
          for (let step = 0; step < values.length; step++) {
            if (step === 2) {
              const invalid = await call("/api/account/onboarding/step", {
                draftId: draft.id,
                step,
                expectedVersion: draft.version,
                data: { ...values[step], duration: 4 },
              });
              assert.equal(invalid.response.status, 400);
              assert.equal(
                (await call("/api/account/onboarding", undefined)).data.draft.completedStep,
                step,
              );
            }
            if (step === 3) {
              const invalid = await call("/api/account/onboarding/step", {
                draftId: draft.id,
                step,
                expectedVersion: draft.version,
                data: {
                  weekly: Object.fromEntries(
                    Array.from({ length: 7 }, (_, day) => [
                      String(day),
                      { enabled: false, start: "09:00", end: "17:00" },
                    ]),
                  ),
                },
              });
              assert.equal(invalid.response.status, 400);
              assert.equal(
                (await call("/api/account/onboarding", undefined)).data.draft.completedStep,
                step,
              );
            }
            const saved = await call("/api/account/onboarding/step", {
              draftId: draft.id,
              step,
              expectedVersion: draft.version,
              data: values[step],
            });
            assert.equal(saved.response.status, 200);
            assert.equal(saved.data.draft.completedStep, step + 1);
            assert.ok(saved.data.draft.data[steps[step]]);
            draft = (await call("/api/account/onboarding", undefined)).data.draft;
            assert.equal(draft.completedStep, step + 1);
            assert.equal(draft.version, step + 2);
          }
          const stale = await call("/api/account/onboarding/step", {
            draftId: draft.id,
            step: 5,
            expectedVersion: draft.version - 1,
            data: values[5],
          });
          assert.equal(stale.response.status, 409);
        },
      );

      await t.test(
        "double submit creates one empty unpublished workspace and exposes first-run state",
        async () => {
          const [first, second] = await Promise.all([
            call("/api/account/onboarding/complete", {
              draftId: draft.id,
              expectedVersion: draft.version,
            }),
            call("/api/account/onboarding/complete", {
              draftId: draft.id,
              expectedVersion: draft.version,
            }),
          ]);
          assert.equal(first.response.status, 201);
          assert.equal(second.response.status, 201);
          assert.equal(first.data.id, second.data.id);
          tenants.add(first.data.id);
          assert.equal(first.data.published, false);
          const workspace = first.data.id;
          const details = await owner.query(
            "SELECT o.published,o.name,o.timezone FROM organizations o WHERE o.id=$1",
            [workspace],
          );
          assert.deepEqual(details.rows[0], {
            published: false,
            name: business.name,
            timezone: "Europe/Paris",
          });
          for (const [table, expected] of [
            ["staff", 1],
            ["services", 1],
            ["memberships", 1],
            ["workspace_events", 1],
            ["outbox", 1],
          ]) {
            const count = await owner.query(
              `SELECT count(*)::int AS count FROM ${table} WHERE organization_id=$1`,
              [workspace],
            );
            assert.equal(count.rows[0].count, expected, table);
          }
          for (const table of ["appointments", "customers"]) {
            const count = await owner.query(
              `SELECT count(*)::int AS count FROM ${table} WHERE organization_id=$1`,
              [workspace],
            );
            assert.equal(count.rows[0].count, 0, table);
          }
          const configuration = await owner.query(
            "SELECT configuration FROM services WHERE organization_id=$1",
            [workspace],
          );
          assert.equal(configuration.rows[0].configuration.location, "Virtual");
          assert.equal(configuration.rows[0].configuration.description, "Synthetic service");
          const publicPage = await call(`/api/public/${workspace}/config`, undefined);
          assert.equal(publicPage.response.status, 404);
          const resumed = (await call("/api/account/onboarding", undefined)).data.draft;
          assert.equal(resumed.state, "completed");
          assert.equal(resumed.workspaceId, workspace);
        },
      );

      await t.test(
        "start fresh abandons saved data and slug collision cannot create a partial tenant",
        async () => {
          const prior = draft;
          const fresh = await call("/api/account/onboarding", { startFresh: true });
          assert.equal(fresh.response.status, 200);
          assert.notEqual(fresh.data.draft.id, prior.id);
          assert.equal(fresh.data.draft.completedStep, 0);
          assert.deepEqual(fresh.data.draft.data, {});
          const existing = await createWorkspace(
            runtime,
            users[2],
            {
              name: "Reserved slug workspace",
              slug: `reserved-${randomUUID().slice(0, 8)}`,
              staffName: "Sam",
              timezone: "UTC",
              preferences: { ...defaultPreferences, verification: false },
              service: { name: "Consultation", duration: 30, buffer: 0, price: 0 },
            },
            randomUUID(),
          );
          tenants.add(existing.id);
          const conflictDraft = fresh.data.draft;
          const occupied = `reserved-${randomUUID().slice(0, 8)}`;
          const setup = [
            { ...business, name: "Slug conflict", slug: occupied },
            values[1],
            values[2],
            values[3],
            values[4],
            values[5],
          ];
          for (let step = 0; step < setup.length; step++) {
            const saved = await call("/api/account/onboarding/step", {
              draftId: conflictDraft.id,
              step,
              expectedVersion: conflictDraft.version + step,
              data: setup[step],
            });
            assert.equal(saved.response.status, 200);
          }
          // Reserve that exact slug for another tenant immediately before final creation.
          const reserved = await createWorkspace(
            runtime,
            users[2],
            {
              name: "Reserved onboarding slug",
              slug: occupied,
              staffName: "Sam",
              timezone: "UTC",
              preferences: { ...defaultPreferences, verification: false },
              service: { name: "Consultation", duration: 30, buffer: 0, price: 0 },
            },
            randomUUID(),
          );
          tenants.add(reserved.id);
          const collision = await call("/api/account/onboarding/complete", {
            draftId: conflictDraft.id,
            expectedVersion: conflictDraft.version + setup.length,
          });
          assert.equal(collision.response.status, 409);
          const count = await owner.query(
            "SELECT count(*)::int AS count FROM memberships WHERE user_id=$1",
            [users[1]],
          );
          assert.equal(count.rows[0].count, 0);
          const retained = (await call("/api/account/onboarding", undefined)).data.draft;
          assert.equal(retained.state, "in_progress");
          assert.equal(retained.completedStep, 6);
        },
      );
    } finally {
      for (const tenant of tenants) {
        for (const table of ["outbox", "workspace_events", "services", "staff", "memberships"])
          await inTenantTransaction(owner, tenant, (connection) =>
            connection.query(`DELETE FROM ${table} WHERE organization_id=$1`, [tenant]),
          );
        await owner.query("DELETE FROM organizations WHERE id=$1", [tenant]);
      }
      await owner.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [users]);
      await runtime.end();
      await owner.end();
    }
  },
);
