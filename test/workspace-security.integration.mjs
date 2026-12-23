import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrateTestDatabase } from "../tools/migrate-test-database.mjs";
import { createWorkspace } from "../src/server/workspace.ts";
import { defaultPreferences } from "../src/lib/bookslot/seed.ts";
import { createApi } from "../src/server/api.ts";
import {
  ownerMfaPolicyRequiredForUser,
  setWorkspaceOwnerMfaPolicy,
} from "../src/server/workspace-security.ts";
import { inTenantTransaction } from "../src/server/transaction.ts";
import { CommandFailure } from "../src/server/command-errors.ts";

test(
  "workspace owner MFA policy: all-owner prerequisites, fresh password, session revocation and DB guard",
  { skip: !process.env.DATABASE_TEST_MIGRATOR_URL && "Disposable DB roles required" },
  async (t) => {
    await migrateTestDatabase();
    const ownerPool = new Pool({
      connectionString: process.env.DATABASE_TEST_MIGRATOR_URL,
      max: 2,
    });
    const runtime = new Pool({ connectionString: process.env.DATABASE_TEST_URL, max: 4 });
    const users = { owner: randomUUID(), secondOwner: randomUUID(), manager: randomUUID() };
    const email = (userId) => `${userId}@example.test`;
    const tenants = new Set();
    const origin = "http://localhost:3100";
    let workspaceId;
    let activeUser = users.owner;
    let passwordProof = true;
    let authCalls = 0;
    let forwardedAuth = 0;
    const api = createApi(
      runtime,
      {
        deliveryReady: false,
        handler: async () => {
          forwardedAuth++;
          return Response.json({ status: true });
        },
        api: {
          getSession: async () => ({
            user: {
              id: activeUser,
              email: email(activeUser),
              emailVerified: true,
              twoFactorEnabled: true,
            },
            session: {
              id: `synthetic-${activeUser}`,
              expiresAt: new Date(Date.now() + 60_000),
            },
          }),
          verifyPassword: async ({ body }) => {
            authCalls++;
            assert.equal(body.password, "  Exact current owner password 123  ");
            return Response.json({ status: passwordProof }, { status: passwordProof ? 200 : 403 });
          },
        },
      },
      origin,
    );
    const request = (path, body) =>
      api(
        new Request(origin + path, {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    const identity = (userId) => ({
      userId,
      sessionId: `synthetic-${userId}`,
      expiresAt: Date.now() + 60_000,
      revoked: false,
    });
    const setPolicy = (required, expectedVersion) =>
      request(`/api/workspace/${workspaceId}/security/owner-mfa`, {
        required,
        expectedVersion,
        currentPassword: "  Exact current owner password 123  ",
      });
    const addVerifiedFactor = async (userId) => {
      await ownerPool.query('UPDATE "user" SET "twoFactorEnabled"=true WHERE id=$1', [userId]);
      await ownerPool.query(
        'INSERT INTO "twoFactor"(id,"userId",secret,"backupCodes",verified) VALUES($1,$2,\'test-encrypted-secret\',\'test-encrypted-recovery\',true)',
        [randomUUID(), userId],
      );
    };
    try {
      for (const userId of Object.values(users))
        await ownerPool.query(
          'INSERT INTO "user"(id,name,email,"emailVerified") VALUES($1,\'Synthetic policy actor\',$2,true)',
          [userId, email(userId)],
        );
      workspaceId = (
        await createWorkspace(
          runtime,
          users.owner,
          {
            name: "Synthetic owner policy workspace",
            slug: `owner-mfa-${randomUUID()}`,
            staffName: "Owner",
            timezone: "UTC",
            preferences: { ...defaultPreferences, verification: false, allowed: [] },
            service: { name: "Consultation", duration: 30, buffer: 0, price: 25 },
          },
          randomUUID(),
        )
      ).id;
      tenants.add(workspaceId);
      await ownerPool.query(
        "INSERT INTO memberships(organization_id,user_id,role,active) VALUES($1,$2,'owner',true),($1,$3,'manager',true)",
        [workspaceId, users.secondOwner, users.manager],
      );

      await t.test("policy cannot enable until every active owner has verified MFA", async () => {
        await assert.rejects(
          setWorkspaceOwnerMfaPolicy(runtime, workspaceId, identity(users.owner), {
            required: true,
            expectedVersion: 1,
          }),
          (error) => error instanceof CommandFailure && error.code === "RULE_REJECTED",
        );
        await addVerifiedFactor(users.owner);
        await assert.rejects(
          setWorkspaceOwnerMfaPolicy(runtime, workspaceId, identity(users.owner), {
            required: true,
            expectedVersion: 1,
          }),
          (error) => error instanceof CommandFailure && error.code === "RULE_REJECTED",
        );
        await addVerifiedFactor(users.secondOwner);
        assert.equal(await ownerMfaPolicyRequiredForUser(runtime, users.owner), false);
      });

      await t.test(
        "owner changes require a fresh password and enabling revokes every owner session",
        async () => {
          await ownerPool.query(
            'INSERT INTO session(id,"userId",token,"expiresAt") VALUES($1,$2,$3,$4),($5,$6,$7,$4)',
            [
              randomUUID(),
              users.owner,
              randomUUID(),
              new Date(Date.now() + 60_000),
              randomUUID(),
              users.secondOwner,
              randomUUID(),
            ],
          );
          passwordProof = false;
          const rejectedProof = await setPolicy(true, 1);
          assert.equal(rejectedProof.status, 403);
          assert.equal(
            (
              await ownerPool.query("SELECT owner_mfa_required FROM organizations WHERE id=$1", [
                workspaceId,
              ])
            ).rows[0].owner_mfa_required,
            false,
          );
          passwordProof = true;
          const enabledResponse = await setPolicy(true, 1);
          assert.equal(enabledResponse.status, 200);
          const enabled = await enabledResponse.json();
          assert.deepEqual(enabled, {
            ownerMfaRequired: true,
            version: 2,
            sessionsRevoked: 2,
            changed: true,
          });
          assert.equal(await ownerMfaPolicyRequiredForUser(runtime, users.owner), true);
          assert.equal(await ownerMfaPolicyRequiredForUser(runtime, users.manager), false);
          assert.equal(
            (
              await ownerPool.query(
                'SELECT count(*)::int AS n FROM session WHERE "userId"=ANY($1::text[])',
                [[users.owner, users.secondOwner]],
              )
            ).rows[0].n,
            0,
          );
          await assert.rejects(
            setWorkspaceOwnerMfaPolicy(runtime, workspaceId, identity(users.owner), {
              required: false,
              expectedVersion: 1,
            }),
            (error) => error instanceof CommandFailure && error.code === "VERSION_CONFLICT",
          );
        },
      );

      await t.test(
        "MFA disable is rejected by the API and database trigger until the owner disables policy",
        async () => {
          const disable = await request("/api/auth/two-factor/disable", {
            password: "  Exact current owner password 123  ",
          });
          assert.equal(disable.status, 409);
          assert.equal((await disable.json()).error, "OWNER_MFA_REQUIRED");
          assert.equal(forwardedAuth, 0);
          await assert.rejects(
            ownerPool.query('UPDATE "user" SET "twoFactorEnabled"=false WHERE id=$1', [
              users.owner,
            ]),
            (error) => error.code === "23514" && error.constraint === "owner_mfa_policy",
          );

          activeUser = users.manager;
          const managerAttempt = await setPolicy(false, 2);
          assert.equal(managerAttempt.status, 403);
          activeUser = users.owner;
          const disabledResponse = await setPolicy(false, 2);
          assert.equal(
            disabledResponse.status,
            200,
            JSON.stringify(await disabledResponse.clone().json()),
          );
          assert.deepEqual(await disabledResponse.json(), {
            ownerMfaRequired: false,
            version: 3,
            sessionsRevoked: 0,
            changed: true,
          });
          assert.equal(await ownerMfaPolicyRequiredForUser(runtime, users.owner), false);
          const allowedDisable = await request("/api/auth/two-factor/disable", {
            password: "  Exact current owner password 123  ",
          });
          assert.equal(
            allowedDisable.status,
            200,
            JSON.stringify(await allowedDisable.clone().json()),
          );
          assert.equal(forwardedAuth, 1);
          assert.ok(authCalls >= 2);
        },
      );
    } finally {
      for (const tenant of tenants) {
        await inTenantTransaction(ownerPool, tenant, async (connection) => {
          await connection.query("DELETE FROM outbox WHERE organization_id=$1", [tenant]);
          await connection.query("DELETE FROM workspace_events WHERE organization_id=$1", [tenant]);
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
