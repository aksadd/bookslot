import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrateTestDatabase } from "../tools/migrate-test-database.mjs";
import { createWorkspace } from "../src/server/workspace.ts";
import { defaultPreferences } from "../src/lib/bookslot/seed.ts";
import { createApi } from "../src/server/api.ts";
import {
  listWorkspaceMembers,
  readWorkspaceOwnerTransfer,
  requestWorkspaceOwnerTransfer,
  respondWorkspaceOwnerTransfer,
  updateWorkspaceMember,
} from "../src/server/workspace-members.ts";
import { inTenantTransaction } from "../src/server/transaction.ts";
import { AccessDenied } from "../src/server/authorization.ts";

test(
  "workspace member controls enforce the role matrix, last-owner guard and consented ownership transfer",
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
    const email = (userId) => `${userId}@example.test`;
    const tenants = new Set();
    const origin = "http://localhost:3100";
    let workspaceId;
    let foreignWorkspaceId;
    let activeUser = users.owner;
    let passwordProof = true;
    let workspaceVersion = 1;
    const api = createApi(
      runtime,
      {
        deliveryReady: false,
        handler: async () => Response.json({ status: true }),
        api: {
          getSession: async () => ({
            user: { id: activeUser, email: email(activeUser), emailVerified: true },
            session: { id: `synthetic-${activeUser}`, expiresAt: new Date(Date.now() + 60_000) },
          }),
          verifyPassword: async ({ body }) => {
            assert.equal(body.password, "  Exact current owner password 123  ");
            return Response.json({ status: passwordProof }, { status: passwordProof ? 200 : 403 });
          },
        },
      },
      origin,
    );
    const request = (path, method, body) =>
      api(
        new Request(origin + path, {
          method,
          headers: { origin, "content-type": "application/json" },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      );
    const identity = (userId) => ({
      userId,
      sessionId: `synthetic-${userId}`,
      expiresAt: Date.now() + 60_000,
      revoked: false,
    });
    try {
      for (const userId of Object.values(users))
        await ownerPool.query(
          'INSERT INTO "user"(id,name,email,"emailVerified") VALUES($1,$2,$3,true)',
          [userId, `Synthetic ${userId.slice(0, 8)}`, email(userId)],
        );
      workspaceId = (
        await createWorkspace(
          runtime,
          users.owner,
          {
            name: "Synthetic member-control workspace",
            slug: `members-${randomUUID()}`,
            staffName: "Owner resource",
            timezone: "UTC",
            preferences: { ...defaultPreferences, verification: false, allowed: [] },
            service: { name: "Consultation", duration: 30, buffer: 0, price: 25 },
          },
          randomUUID(),
        )
      ).id;
      tenants.add(workspaceId);
      foreignWorkspaceId = (
        await createWorkspace(
          runtime,
          users.outsider,
          {
            name: "Synthetic foreign member-control workspace",
            slug: `foreign-members-${randomUUID()}`,
            staffName: "Foreign owner resource",
            timezone: "UTC",
            preferences: { ...defaultPreferences, verification: false, allowed: [] },
            service: { name: "Consultation", duration: 30, buffer: 0, price: 25 },
          },
          randomUUID(),
        )
      ).id;
      tenants.add(foreignWorkspaceId);
      const staffId = (
        await ownerPool.query("SELECT id FROM staff WHERE organization_id=$1 LIMIT 1", [
          workspaceId,
        ])
      ).rows[0].id;
      await ownerPool.query(
        "INSERT INTO memberships(organization_id,user_id,role,active,staff_id) VALUES($1,$2,'manager',true,NULL),($1,$3,'staff',true,$4),($1,$5,'viewer',true,NULL)",
        [workspaceId, users.manager, users.staff, staffId, users.viewer],
      );
      await ownerPool.query(
        'INSERT INTO session(id,"userId",token,"expiresAt") VALUES($1,$2,$3,$4)',
        [randomUUID(), users.staff, randomUUID(), new Date(Date.now() + 60_000)],
      );

      await t.test(
        "members are tenant-scoped and managers cannot alter owners or create managers",
        async () => {
          const listed = await listWorkspaceMembers(runtime, workspaceId, identity(users.manager));
          assert.equal(listed.members.length, 4);
          assert.equal(
            listed.members.some((member) => member.userId === users.outsider),
            false,
          );
          await assert.rejects(
            listWorkspaceMembers(runtime, foreignWorkspaceId, identity(users.owner)),
            (error) => error instanceof AccessDenied,
            "a valid identifier for another workspace must not cross the tenant boundary",
          );
          await assert.rejects(
            listWorkspaceMembers(runtime, workspaceId, identity(users.staff)),
            (error) => error instanceof AccessDenied,
            "staff cannot administer workspace members",
          );
          await assert.rejects(
            listWorkspaceMembers(runtime, workspaceId, identity(users.viewer)),
            (error) => error instanceof AccessDenied,
            "viewers cannot administer workspace members",
          );
          await assert.rejects(
            listWorkspaceMembers(runtime, workspaceId, identity(users.outsider)),
            (error) => error instanceof AccessDenied,
          );
          const noContext = await runtime.query(
            "SELECT count(*)::int AS n FROM workspace_owner_transfers",
          );
          assert.equal(noContext.rows[0].n, 0);
        },
      );

      await t.test(
        "password proof gates role updates; manager ceiling and last-owner DB guard hold",
        async () => {
          activeUser = users.manager;
          const memberUrl = `/api/workspace/${workspaceId}/members/${users.staff}`;
          passwordProof = false;
          const rejected = await request(memberUrl, "POST", {
            role: "viewer",
            active: true,
            expectedVersion: workspaceVersion,
            currentPassword: "  Exact current owner password 123  ",
          });
          assert.equal(rejected.status, 403);
          passwordProof = true;
          const changed = await request(memberUrl, "POST", {
            role: "viewer",
            active: true,
            expectedVersion: workspaceVersion,
            currentPassword: "  Exact current owner password 123  ",
          });
          assert.equal(changed.status, 200);
          const changedResult = await changed.json();
          workspaceVersion = changedResult.version;
          assert.equal(changedResult.sessionsRevoked, 1);
          assert.equal(
            (
              await ownerPool.query('SELECT count(*)::int AS n FROM session WHERE "userId"=$1', [
                users.staff,
              ])
            ).rows[0].n,
            0,
          );
          await assert.rejects(
            listWorkspaceMembers(runtime, workspaceId, identity(users.staff)),
            (error) => error instanceof AccessDenied,
            "a caller's changed database role takes effect immediately even when the request session ID is unchanged",
          );
          const roleAudit = await ownerPool.query(
            "SELECT action,actor_user_id FROM workspace_events WHERE organization_id=$1 AND action='workspace.member-role-changed'",
            [workspaceId],
          );
          assert.equal(roleAudit.rowCount, 1);
          assert.equal(roleAudit.rows[0].actor_user_id, users.manager);
          const roleOutbox = await ownerPool.query(
            "SELECT kind,payload FROM outbox WHERE organization_id=$1 AND kind='workspace.membership-changed'",
            [workspaceId],
          );
          assert.equal(roleOutbox.rowCount, 1);
          assert.equal(roleOutbox.rows[0].payload.subjectUserId, users.staff);
          assert.equal(roleOutbox.rows[0].payload.role, "viewer");
          assert.equal("email" in roleOutbox.rows[0].payload, false);
          assert.equal("password" in roleOutbox.rows[0].payload, false);
          const promote = await request(
            `/api/workspace/${workspaceId}/members/${users.viewer}`,
            "POST",
            {
              role: "manager",
              active: true,
              expectedVersion: workspaceVersion,
              currentPassword: "  Exact current owner password 123  ",
            },
          );
          assert.equal(promote.status, 403);
          const ownerChange = await request(
            `/api/workspace/${workspaceId}/members/${users.owner}`,
            "POST",
            {
              role: "manager",
              active: true,
              expectedVersion: workspaceVersion,
              currentPassword: "  Exact current owner password 123  ",
            },
          );
          assert.equal(ownerChange.status, 403);
          await assert.rejects(
            ownerPool.query(
              "UPDATE memberships SET role='manager' WHERE organization_id=$1 AND user_id=$2",
              [workspaceId, users.owner],
            ),
            (error) => error.code === "23514" && error.constraint === "workspace_last_owner",
          );
          assert.equal(
            (
              await ownerPool.query(
                "SELECT has_table_privilege($1,'memberships','DELETE') AS allowed",
                [process.env.DATABASE_TEST_URL.match(/postgres(?:ql)?:\/\/([^:]+)/)?.[1]],
              )
            ).rows[0].allowed,
            false,
          );
        },
      );

      await t.test(
        "only explicit, reauthenticated recipient consent completes ownership transfer",
        async () => {
          await ownerPool.query(
            'INSERT INTO session(id,"userId",token,"expiresAt") VALUES($1,$2,$3,$4),($5,$6,$7,$4)',
            [
              randomUUID(),
              users.owner,
              randomUUID(),
              new Date(Date.now() + 60_000),
              randomUUID(),
              users.manager,
              randomUUID(),
            ],
          );
          const requestBody = {
            targetUserId: users.manager,
            operationId: randomUUID(),
            expectedVersion: workspaceVersion,
            currentPassword: "  Exact current owner password 123  ",
          };
          activeUser = users.owner;
          passwordProof = false;
          const wrongPassword = await request(
            `/api/workspace/${workspaceId}/owner-transfer`,
            "POST",
            requestBody,
          );
          assert.equal(wrongPassword.status, 403);
          passwordProof = true;
          const started = await request(
            `/api/workspace/${workspaceId}/owner-transfer`,
            "POST",
            requestBody,
          );
          assert.equal(started.status, 200);
          const transfer = await started.json();
          workspaceVersion = transfer.version;
          assert.equal(transfer.targetUserId, users.manager);
          assert.equal(
            (await readWorkspaceOwnerTransfer(runtime, workspaceId, identity(users.manager)))
              .transfer.id,
            transfer.transferId,
          );
          await ownerPool.query("UPDATE organizations SET owner_mfa_required=true WHERE id=$1", [
            workspaceId,
          ]);
          activeUser = users.manager;
          const withoutMfa = await request(
            `/api/workspace/${workspaceId}/owner-transfer/${transfer.transferId}/accept`,
            "POST",
            {
              consent: true,
              currentPassword: "  Exact current owner password 123  ",
            },
          );
          assert.equal(withoutMfa.status, 409);
          await assert.rejects(
            respondWorkspaceOwnerTransfer(
              runtime,
              workspaceId,
              transfer.transferId,
              identity(users.manager),
              false,
            ),
            (error) => error instanceof AccessDenied,
          );
          await ownerPool.query('UPDATE "user" SET "twoFactorEnabled"=true WHERE id=$1', [
            users.manager,
          ]);
          await ownerPool.query(
            'INSERT INTO "twoFactor"(id,"userId",secret,"backupCodes",verified) VALUES($1,$2,\'test-encrypted-secret\',\'test-encrypted-recovery\',true)',
            [randomUUID(), users.manager],
          );
          const accepted = await request(
            `/api/workspace/${workspaceId}/owner-transfer/${transfer.transferId}/accept`,
            "POST",
            {
              consent: true,
              currentPassword: "  Exact current owner password 123  ",
            },
          );
          assert.equal(accepted.status, 200);
          const result = await accepted.json();
          workspaceVersion = result.version;
          assert.equal(result.transferred, true);
          assert.equal(result.sessionsRevoked, 2);
          const roles = (
            await ownerPool.query(
              "SELECT user_id,role,active FROM memberships WHERE organization_id=$1 AND user_id=ANY($2::text[])",
              [workspaceId, [users.owner, users.manager]],
            )
          ).rows;
          assert.deepEqual(Object.fromEntries(roles.map((row) => [row.user_id, row.role])), {
            [users.owner]: "manager",
            [users.manager]: "owner",
          });
          assert.ok(roles.every((row) => row.active));
          assert.equal(
            (
              await ownerPool.query(
                'SELECT count(*)::int AS n FROM session WHERE "userId"=ANY($1::text[])',
                [[users.owner, users.manager]],
              )
            ).rows[0].n,
            0,
          );
          const transferAudit = await ownerPool.query(
            "SELECT action,actor_user_id FROM workspace_events WHERE organization_id=$1 AND action IN ('workspace.owner-transfer-requested','workspace.owner-transfer-accepted') ORDER BY action",
            [workspaceId],
          );
          assert.deepEqual(
            transferAudit.rows.map((row) => [row.action, row.actor_user_id]).sort(),
            [
              ["workspace.owner-transfer-accepted", users.manager],
              ["workspace.owner-transfer-requested", users.owner],
            ].sort(),
          );
          const transferOutbox = await ownerPool.query(
            "SELECT payload FROM outbox WHERE organization_id=$1 AND kind='workspace.membership-changed' ORDER BY id",
            [workspaceId],
          );
          assert.equal(transferOutbox.rowCount, 3);
          assert.ok(
            transferOutbox.rows.some(
              ({ payload }) =>
                payload.subjectUserId === users.manager && typeof payload.transferId === "string",
            ),
          );
        },
      );
    } finally {
      for (const tenant of tenants) {
        await inTenantTransaction(ownerPool, tenant, async (connection) => {
          await connection.query("DELETE FROM workspace_owner_transfers WHERE organization_id=$1", [
            tenant,
          ]);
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
