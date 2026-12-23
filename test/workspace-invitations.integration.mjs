import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrateTestDatabase } from "../tools/migrate-test-database.mjs";
import { createWorkspace } from "../src/server/workspace.ts";
import { defaultPreferences } from "../src/lib/bookslot/seed.ts";
import { inTenantTransaction } from "../src/server/transaction.ts";
import { createApi } from "../src/server/api.ts";
import { VerificationRequired } from "../src/server/identity-verification.ts";
import { createAuth } from "../src/server/auth.ts";
import { AuthMailCodec, authMailQueue } from "../src/server/auth-mail.ts";
import {
  acceptWorkspaceInvitation,
  createWorkspaceInvitation,
  listWorkspaceInvitations,
  resendWorkspaceInvitation,
  revokeWorkspaceInvitation,
} from "../src/server/workspace-invitations.ts";

test(
  "workspace invitations: verified role-scoped tokens, single-use acceptance, revocation and RLS",
  { skip: !process.env.DATABASE_TEST_MIGRATOR_URL && "Disposable DB roles required" },
  async (t) => {
    await migrateTestDatabase();
    const ownerPool = new Pool({
      connectionString: process.env.DATABASE_TEST_MIGRATOR_URL,
      max: 2,
    });
    const runtime = new Pool({ connectionString: process.env.DATABASE_TEST_URL, max: 8 });
    const users = {
      owner: randomUUID(),
      secondOwner: randomUUID(),
      invitee: randomUUID(),
      wrongEmail: randomUUID(),
      manager: randomUUID(),
      staff: randomUUID(),
      expiring: randomUUID(),
      revokeTarget: randomUUID(),
      replayTarget: randomUUID(),
      racingTarget: randomUUID(),
      resendTarget: randomUUID(),
    };
    const email = (id) => `${id}@example.test`;
    const invitationCodec = new AuthMailCodec({
      origin: "http://localhost:3100",
      currentKeyId: "invitation-test-v1",
      keys: new Map([["invitation-test-v1", randomBytes(32)]]),
      tagKey: randomBytes(32),
    });
    const invitationAuth = createAuth(runtime, {
      baseURL: "http://localhost:3100",
      secret: randomBytes(32).toString("base64url"),
      delivery: authMailQueue(runtime, invitationCodec),
    });
    const tenants = new Set();
    const identity = (userId) => ({
      userId,
      sessionId: `session-${userId}`,
      expiresAt: Date.now() + 60_000,
      revoked: false,
    });
    const setup = (slug) => ({
      name: "Synthetic invitation workspace",
      slug,
      staffName: "Staff One",
      timezone: "UTC",
      preferences: { ...defaultPreferences, verification: false, allowed: [] },
      service: { name: "Consultation", duration: 30, buffer: 0, price: 25 },
    });
    let activeUser = users.owner;
    let deliveryReady = false;
    const delivered = [];
    const origin = "http://localhost:3100";
    const api = createApi(
      runtime,
      {
        deliveryReady,
        sendWorkspaceInvitation: async (message) => {
          delivered.push(message);
        },
        handler: async () => Response.json({}),
        api: {
          getSession: async () => ({
            user: {
              id: activeUser,
              email: email(activeUser),
              emailVerified: true,
            },
            session: { id: `session-${activeUser}`, expiresAt: new Date(Date.now() + 60_000) },
          }),
        },
      },
      origin,
    );
    // The readiness flag is immutable in the API adapter, so create a ready API with the same actor.
    const readyApi = createApi(
      runtime,
      {
        deliveryReady: true,
        sendWorkspaceInvitation: async (message) => {
          delivered.push(message);
          await invitationAuth.sendWorkspaceInvitation(message);
        },
        handler: async () => Response.json({}),
        api: {
          getSession: async () => ({
            user: {
              id: activeUser,
              email: email(activeUser),
              emailVerified: true,
            },
            session: { id: `session-${activeUser}`, expiresAt: new Date(Date.now() + 60_000) },
          }),
        },
      },
      origin,
    );
    const request = (targetApi, method, path, body) =>
      targetApi(
        new Request(origin + path, {
          method,
          headers: { origin, "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    const postInvite = (
      targetApi,
      organizationId,
      targetEmail,
      role = "staff",
      operationId = randomUUID(),
    ) =>
      request(targetApi, "POST", `/api/workspace/${organizationId}/invitations`, {
        email: targetEmail,
        role,
        operationId,
      });
    let workspaceId;
    let secondWorkspaceId;
    try {
      for (const userId of Object.values(users))
        await ownerPool.query(
          'INSERT INTO "user"(id,name,email,"emailVerified") VALUES($1,\'Synthetic invitation actor\',$2,true)',
          [userId, email(userId)],
        );
      workspaceId = (
        await createWorkspace(runtime, users.owner, setup(`invite-${randomUUID()}`), randomUUID())
      ).id;
      secondWorkspaceId = (
        await createWorkspace(
          runtime,
          users.secondOwner,
          setup(`invite-other-${randomUUID()}`),
          randomUUID(),
        )
      ).id;
      tenants.add(workspaceId);
      tenants.add(secondWorkspaceId);
      await ownerPool.query(
        "INSERT INTO memberships(organization_id,user_id,role,active) VALUES($1,$2,'manager',true),($1,$3,'staff',true)",
        [workspaceId, users.manager, users.staff],
      );

      await t.test(
        "delivery stays disabled without creating an invitation; owner and manager UI routes are tenant scoped",
        async () => {
          const blocked = await postInvite(api, workspaceId, email(users.invitee));
          assert.equal(blocked.status, 503);
          assert.equal(
            (
              await ownerPool.query(
                "SELECT count(*)::int AS n FROM workspace_invitations WHERE organization_id=$1",
                [workspaceId],
              )
            ).rows[0].n,
            0,
          );
          const hidden = await request(
            api,
            "GET",
            `/api/workspace/${secondWorkspaceId}/invitations`,
          );
          assert.equal(hidden.status, 403);
          const empty = await request(api, "GET", `/api/workspace/${workspaceId}/invitations`);
          assert.equal(empty.status, 200);
          assert.equal((await empty.json()).deliveryAvailable, false);
        },
      );

      let acceptedToken;
      let acceptedInvitationId;
      await t.test(
        "owner invitation normalizes email, stores only a token digest and never returns or logs the secret",
        async () => {
          const response = await postInvite(
            readyApi,
            workspaceId,
            ` ${email(users.invitee).toUpperCase()} `,
          );
          assert.equal(response.status, 200);
          const result = await response.json();
          assert.equal(result.queued, true);
          assert.equal(result.invitation.email, email(users.invitee));
          assert.equal(result.invitation.role, "staff");
          assert.equal("token" in result.invitation, false);
          acceptedInvitationId = result.invitation.id;
          assert.equal(delivered.length, 1);
          assert.equal(delivered[0].to, email(users.invitee));
          const token = delivered[0].token;
          assert.match(token, /^[A-Za-z0-9_-]{43}$/);
          assert.equal(delivered[0].workspaceId, workspaceId);
          acceptedToken = token;
          const stored = await inTenantTransaction(
            ownerPool,
            workspaceId,
            async (connection) =>
              (
                await connection.query(
                  "SELECT token_hash,state,role FROM workspace_invitations WHERE organization_id=$1 AND id=$2",
                  [workspaceId, acceptedInvitationId],
                )
              ).rows[0],
          );
          assert.equal(
            stored.token_hash,
            (await import("node:crypto")).createHash("sha256").update(token).digest("hex"),
          );
          assert.equal(stored.token_hash.includes(token), false);
          assert.equal(stored.state, "pending");
          assert.equal(stored.role, "staff");
          const queued = (
            await ownerPool.query("SELECT * FROM auth_mail_jobs WHERE recipient_tag=$1", [
              invitationCodec.tag("recipient:" + email(users.invitee)),
            ])
          ).rows;
          assert.equal(queued.length, 1);
          const queuedMessage = invitationCodec.open(queued[0]);
          assert.equal(queuedMessage.kind, "invitation");
          assert.equal(queuedMessage.to, email(users.invitee));
          assert.equal(new URL(queuedMessage.url).searchParams.get("workspace"), workspaceId);
          assert.equal(
            new URLSearchParams(new URL(queuedMessage.url).hash.slice(1)).get("invite"),
            token,
          );
          assert.equal(queued[0].ciphertext.includes(Buffer.from(token)), false);
          const duplicate = await postInvite(readyApi, workspaceId, email(users.invitee));
          assert.equal(duplicate.status, 200);
          assert.equal((await duplicate.json()).queued, false);
          assert.equal(delivered.length, 1);
          const listed = await request(
            readyApi,
            "GET",
            `/api/workspace/${workspaceId}/invitations`,
          );
          const listData = await listed.json();
          assert.equal(listData.deliveryAvailable, true);
          assert.equal(listData.invitations[0].token, undefined);
        },
      );

      await t.test(
        "wrong verified identity is rejected, intended identity accepts once and replay is idempotent",
        async () => {
          activeUser = users.wrongEmail;
          const wrong = await request(readyApi, "POST", "/api/account/invitations/accept", {
            workspaceId,
            token: acceptedToken,
          });
          assert.equal(wrong.status, 404, await wrong.clone().text());
          activeUser = users.invitee;
          const accept = () =>
            request(readyApi, "POST", "/api/account/invitations/accept", {
              workspaceId,
              token: acceptedToken,
            });
          const first = await accept();
          assert.equal(first.status, 200);
          assert.deepEqual(await first.json(), { workspaceId, role: "staff", replayed: false });
          const replay = await accept();
          assert.equal(replay.status, 200);
          assert.deepEqual(await replay.json(), { workspaceId, role: "staff", replayed: true });
          assert.equal(
            (
              await ownerPool.query(
                "SELECT count(*)::int AS n FROM memberships WHERE user_id=$1 AND organization_id=$2 AND role='staff'",
                [users.invitee, workspaceId],
              )
            ).rows[0].n,
            1,
          );
          assert.equal(
            (
              await ownerPool.query("SELECT count(*)::int AS n FROM memberships WHERE user_id=$1", [
                users.invitee,
              ])
            ).rows[0].n,
            1,
          );
        },
      );

      await t.test(
        "managers can invite staff and viewers but cannot invite managers or themselves",
        async () => {
          const staffInvite = await createWorkspaceInvitation(
            runtime,
            workspaceId,
            identity(users.manager),
            { email: email(users.replayTarget), role: "viewer", operationId: randomUUID() },
          );
          assert.equal(staffInvite.role, "viewer");
          await assert.rejects(
            createWorkspaceInvitation(runtime, workspaceId, identity(users.manager), {
              email: email(randomUUID()),
              role: "manager",
              operationId: randomUUID(),
            }),
            (error) => error.name === "AccessDenied",
          );
          await assert.rejects(
            createWorkspaceInvitation(runtime, workspaceId, identity(users.owner), {
              email: email(users.owner),
              role: "manager",
              operationId: randomUUID(),
            }),
            (error) => error.name === "AccessDenied",
          );
          await assert.rejects(
            createWorkspaceInvitation(runtime, workspaceId, identity(users.staff), {
              email: email(users.expiring),
              role: "staff",
              operationId: randomUUID(),
            }),
            (error) => error.name === "AccessDenied",
          );
        },
      );

      await t.test(
        "revoke invalidates the link; expiry is enforced; resend rotates old tokens",
        async () => {
          const revoked = await createWorkspaceInvitation(
            runtime,
            workspaceId,
            identity(users.owner),
            {
              email: email(users.revokeTarget),
              role: "viewer",
              operationId: randomUUID(),
            },
          );
          await revokeWorkspaceInvitation(runtime, workspaceId, revoked.id, identity(users.owner));
          await assert.rejects(
            acceptWorkspaceInvitation(
              runtime,
              workspaceId,
              identity(users.revokeTarget),
              email(users.revokeTarget),
              revoked.token,
            ),
            (error) => error.code === "NOT_FOUND",
          );
          const expiredAt = Date.now() - 10 * 24 * 60 * 60 * 1000;
          const expired = await createWorkspaceInvitation(
            runtime,
            workspaceId,
            identity(users.owner),
            { email: email(users.expiring), role: "viewer", operationId: randomUUID() },
            expiredAt,
          );
          await assert.rejects(
            acceptWorkspaceInvitation(
              runtime,
              workspaceId,
              identity(users.expiring),
              email(users.expiring),
              expired.token,
              Date.now(),
            ),
            (error) => error.code === "NOT_FOUND",
          );
          const replace = await createWorkspaceInvitation(
            runtime,
            workspaceId,
            identity(users.owner),
            {
              email: email(users.resendTarget),
              role: "staff",
              operationId: randomUUID(),
            },
          );
          const resent = await resendWorkspaceInvitation(
            runtime,
            workspaceId,
            replace.id,
            identity(users.owner),
          );
          assert.notEqual(resent.token, replace.token);
          await assert.rejects(
            acceptWorkspaceInvitation(
              runtime,
              workspaceId,
              identity(users.resendTarget),
              email(users.resendTarget),
              replace.token,
            ),
            (error) => error.code === "NOT_FOUND",
          );
          const accepted = await acceptWorkspaceInvitation(
            runtime,
            workspaceId,
            identity(users.resendTarget),
            email(users.resendTarget),
            resent.token,
          );
          assert.equal(accepted.replayed, false);
        },
      );

      await t.test(
        "parallel acceptance grants one exact-role membership and retry observes the accepted receipt",
        async () => {
          const draft = await createWorkspaceInvitation(
            runtime,
            workspaceId,
            identity(users.owner),
            {
              email: email(users.racingTarget),
              role: "viewer",
              operationId: randomUUID(),
            },
          );
          const results = await Promise.all(
            Array.from({ length: 10 }, () =>
              acceptWorkspaceInvitation(
                runtime,
                workspaceId,
                identity(users.racingTarget),
                email(users.racingTarget),
                draft.token,
              ),
            ),
          );
          assert.equal(results.filter((result) => result.replayed === false).length, 1);
          assert.equal(results.filter((result) => result.replayed === true).length, 9);
          assert.equal(
            (
              await ownerPool.query(
                "SELECT role FROM memberships WHERE user_id=$1 AND organization_id=$2",
                [users.racingTarget, workspaceId],
              )
            ).rows[0].role,
            "viewer",
          );
        },
      );

      await t.test(
        "cross-tenant token use, unverified actors and broad runtime reads are denied",
        async () => {
          const invite = await createWorkspaceInvitation(
            runtime,
            workspaceId,
            identity(users.owner),
            {
              email: email(users.wrongEmail),
              role: "viewer",
              operationId: randomUUID(),
            },
          );
          await assert.rejects(
            acceptWorkspaceInvitation(
              runtime,
              secondWorkspaceId,
              identity(users.wrongEmail),
              email(users.wrongEmail),
              invite.token,
            ),
            (error) => error.code === "NOT_FOUND" || error.name === "AccessDenied",
          );
          await ownerPool.query('UPDATE "user" SET "emailVerified"=false WHERE id=$1', [
            users.owner,
          ]);
          try {
            await assert.rejects(
              listWorkspaceInvitations(runtime, workspaceId, identity(users.owner)),
              (error) => error instanceof VerificationRequired,
            );
          } finally {
            await ownerPool.query('UPDATE "user" SET "emailVerified"=true WHERE id=$1', [
              users.owner,
            ]);
          }
          assert.equal(
            (await runtime.query("SELECT id FROM workspace_invitations")).rows.length,
            0,
          );
          const tenantRows = await inTenantTransaction(
            runtime,
            workspaceId,
            async (connection) =>
              (await connection.query("SELECT id FROM workspace_invitations")).rows,
          );
          assert.ok(tenantRows.length > 0);
          assert.ok(tenantRows.every((row) => row.id));
          const foreignRows = await inTenantTransaction(
            runtime,
            secondWorkspaceId,
            async (connection) =>
              (
                await connection.query(
                  "SELECT id FROM workspace_invitations WHERE organization_id=$1",
                  [workspaceId],
                )
              ).rows,
          );
          assert.equal(foreignRows.length, 0);
          await assert.rejects(
            inTenantTransaction(runtime, workspaceId, (connection) =>
              connection.query(
                "UPDATE workspace_invitations SET intended_email=$1 WHERE organization_id=$2 AND id=$3",
                [email(users.invitee), workspaceId, acceptedInvitationId],
              ),
            ),
            (error) => error.code === "42501",
          );
        },
      );
    } finally {
      for (const tenant of tenants) {
        await inTenantTransaction(ownerPool, tenant, async (connection) => {
          await connection.query("DELETE FROM workspace_invitations WHERE organization_id=$1", [
            tenant,
          ]);
          await connection.query("DELETE FROM memberships WHERE organization_id=$1", [tenant]);
          await connection.query("DELETE FROM outbox WHERE organization_id=$1", [tenant]);
          await connection.query("DELETE FROM workspace_events WHERE organization_id=$1", [tenant]);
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
