import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrateTestDatabase } from "../tools/migrate-test-database.mjs";
import { inTenantTransaction } from "../src/server/transaction.ts";
import { createApi } from "../src/server/api.ts";
import {
  createSupportTicket,
  listSupportTickets,
  readSupportTicket,
  supportTicketUserAction,
  platformSupportPage,
  platformSupportTicket,
  platformSupportAction,
  platformSupportOperators,
} from "../src/server/support-tickets.ts";
import { AccessDenied } from "../src/server/authorization.ts";
import { BookingFailure } from "../src/server/booking-contract.ts";

test(
  "support tickets are consented, tenant/account scoped, append-audited and operator-gated",
  {
    skip: !process.env.DATABASE_TEST_MIGRATOR_URL && "Disposable DB roles required",
  },
  async (t) => {
    await migrateTestDatabase();
    const owner = new Pool({ connectionString: process.env.DATABASE_TEST_MIGRATOR_URL, max: 2 });
    const runtime = new Pool({ connectionString: process.env.DATABASE_TEST_URL, max: 4 });
    const ids = {
      requester: `support-user-${randomUUID()}`,
      other: `support-other-${randomUUID()}`,
      admin: `support-admin-${randomUUID()}`,
      denied: `support-denied-${randomUUID()}`,
    };
    const email = (userId) => `${userId}@example.test`;
    const workspaceId = randomUUID();
    const sessionIds = Object.fromEntries(
      Object.entries(ids).map(([key]) => [key, `support-session-${randomUUID()}`]),
    );
    const identity = (key) => ({
      userId: ids[key],
      sessionId: sessionIds[key],
      expiresAt: Date.now() + 60 * 60_000,
      revoked: false,
    });
    const origin = "http://localhost:3100";
    const api = createApi(
      runtime,
      {
        handler: async () => Response.json({ status: true }),
        api: {
          getSession: async ({ headers }) => {
            const key = Object.keys(ids).find(
              (name) => ids[name] === headers.get("cookie")?.slice("support-user=".length),
            );
            return key
              ? {
                  user: { id: ids[key], email: email(ids[key]), emailVerified: true },
                  session: { id: sessionIds[key], expiresAt: new Date(Date.now() + 60 * 60_000) },
                }
              : null;
          },
        },
      },
      origin,
    );
    const request = (userId, path, body) =>
      api(
        new Request(origin + path, {
          method: body === undefined ? "GET" : "POST",
          headers: { origin, cookie: `support-user=${userId}`, "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    let ticketId;
    const operations = new Set();
    const op = () => {
      const value = randomUUID();
      operations.add(value);
      return value;
    };
    try {
      for (const userId of Object.values(ids))
        await owner.query(
          'INSERT INTO "user"(id,name,email,"emailVerified","twoFactorEnabled") VALUES($1,$2,$3,true,$4)',
          [userId, "Synthetic support account", email(userId), userId === ids.admin],
        );
      await inTenantTransaction(owner, workspaceId, async (connection) => {
        await connection.query(
          "INSERT INTO organizations(id,slug,name,timezone,preferences) VALUES($1,$2,'Synthetic support workspace','UTC','{}'::jsonb)",
          [workspaceId, `support-${workspaceId.slice(0, 8)}`],
        );
        await connection.query(
          "INSERT INTO memberships(organization_id,user_id,role,active) VALUES($1,$2,'owner',true),($1,$3,'viewer',true)",
          [workspaceId, ids.requester, ids.other],
        );
      });
      for (const userId of Object.values(ids))
        await owner.query(
          'INSERT INTO session(id,"userId",token,"expiresAt") VALUES($1,$2,$3,$4)',
          [
            sessionIds[Object.keys(ids).find((key) => ids[key] === userId)],
            userId,
            randomUUID(),
            new Date(Date.now() + 60 * 60_000),
          ],
        );
      await owner.query(
        'INSERT INTO "twoFactor"(id,"userId",secret,"backupCodes",verified) VALUES($1,$2,$3,$4,true)',
        [randomUUID(), ids.admin, "synthetic-secret", "[]"],
      );
      await owner.query(
        `INSERT INTO platform_admin_grants(user_id,permission,approval_reference,expires_at)
      VALUES($1,'platform.support.read','synthetic support read grant',$2),($1,'platform.support.operate','synthetic support operator grant',$2)`,
        [ids.admin, new Date(Date.now() + 60 * 60_000)],
      );
      await inTenantTransaction(
        owner,
        "platform-admin",
        (connection) =>
          connection.query(
            `INSERT INTO platform_admin_sessions(auth_session_id,user_id,audience,mfa_verified_at,reauthenticated_at,expires_at)
       VALUES($1,$2,'platform-admin',clock_timestamp(),clock_timestamp(),clock_timestamp()+interval '30 minutes')`,
            [sessionIds.admin, ids.admin],
          ),
        ids.admin,
      );

      await t.test("creation requires explicit case scope and excludes credentials", async () => {
        await assert.rejects(
          createSupportTicket(runtime, workspaceId, identity("requester"), {
            operationId: op(),
            category: "general",
            description: "A safe issue description",
            consent: false,
          }),
          (error) => error instanceof BookingFailure,
        );
        await assert.rejects(
          createSupportTicket(runtime, workspaceId, identity("requester"), {
            operationId: op(),
            category: "general",
            description: "password=synthetic-password-123",
            consent: true,
          }),
          (error) => error instanceof BookingFailure,
        );
        const operationId = op();
        const command = {
          operationId,
          category: "accessibility",
          description: "<b>Keyboard</b> focus is lost after saving a setting.",
          consent: true,
        };
        const created = await createSupportTicket(
          runtime,
          workspaceId,
          identity("requester"),
          command,
        );
        ticketId = created.id;
        assert.match(created.receipt_id, /^BS-[A-F0-9]{12}$/);
        assert.equal(created.state, "open");
        assert.equal(created.priority, "normal");
        const replay = await createSupportTicket(
          runtime,
          workspaceId,
          identity("requester"),
          command,
        );
        assert.equal(replay.id, ticketId);
        assert.equal(
          (await listSupportTickets(runtime, workspaceId, identity("requester"))).length,
          1,
        );
        const urgent = await createSupportTicket(runtime, workspaceId, identity("requester"), {
          operationId: op(),
          category: "urgent_security",
          description: "A suspicious login alert appeared for this workspace.",
          consent: true,
        });
        const urgentStored = (
          await owner.query(
            "SELECT priority,escalated,created_at,response_target_at FROM support_tickets WHERE id=$1",
            [urgent.id],
          )
        ).rows[0];
        assert.equal(urgentStored.priority, "urgent");
        assert.equal(urgentStored.escalated, true);
        assert.ok(
          urgentStored.response_target_at.getTime() - urgentStored.created_at.getTime() <=
            60 * 60_000,
        );
        assert.deepEqual(await listSupportTickets(runtime, workspaceId, identity("other")), []);
        await assert.rejects(
          readSupportTicket(runtime, workspaceId, identity("other"), ticketId),
          (error) => error instanceof BookingFailure && error.code === "NOT_FOUND",
        );
        await assert.rejects(
          runtime.query("SELECT * FROM support_tickets"),
          (error) => error?.code === "42501",
        );
      });

      await t.test(
        "requester replies and close/reopen transitions persist with optimistic versions",
        async () => {
          let result = await supportTicketUserAction(
            runtime,
            workspaceId,
            identity("requester"),
            ticketId,
            {
              operationId: op(),
              expectedVersion: 1,
              action: "reply",
              body: "This also occurs when keyboard navigation is used.",
            },
          );
          assert.equal(result.version, 2);
          assert.equal(result.state, "open");
          result = await supportTicketUserAction(
            runtime,
            workspaceId,
            identity("requester"),
            ticketId,
            { operationId: op(), expectedVersion: 2, action: "close" },
          );
          assert.equal(result.state, "closed");
          result = await supportTicketUserAction(
            runtime,
            workspaceId,
            identity("requester"),
            ticketId,
            { operationId: op(), expectedVersion: 3, action: "reopen" },
          );
          assert.equal(result.state, "open");
          const detail = await readSupportTicket(
            runtime,
            workspaceId,
            identity("requester"),
            ticketId,
          );
          assert.equal(detail.messages.length, 1);
          assert.equal(detail.ticket.version, 4);
          await assert.rejects(
            supportTicketUserAction(runtime, workspaceId, identity("requester"), ticketId, {
              operationId: op(),
              expectedVersion: 1,
              action: "close",
            }),
            (error) => error?.code === "VERSION_CONFLICT",
          );
        },
      );

      await t.test(
        "MFA platform support can assign, escalate, reply and keep internal notes private",
        async () => {
          const page = await platformSupportPage(runtime, identity("admin"), { limit: 10 });
          const listed = page.tickets.find((ticket) => ticket.id === ticketId);
          assert.ok(listed);
          assert.equal(listed.requester_user_id, ids.requester);
          await assert.rejects(
            platformSupportPage(runtime, identity("denied"), { limit: 10 }),
            (error) => error instanceof AccessDenied,
          );
          await assert.rejects(
            platformSupportTicket(runtime, identity("denied"), ticketId),
            (error) => error instanceof AccessDenied,
          );
          assert.ok(
            (await platformSupportOperators(runtime, identity("admin"))).some(
              (operator) => operator.user_id === ids.admin,
            ),
          );
          await assert.rejects(
            platformSupportOperators(runtime, identity("denied")),
            (error) => error instanceof AccessDenied,
          );
          const assignCommand = {
            operationId: op(),
            expectedVersion: 4,
            action: "assign",
            value: "self",
          };
          let result = await platformSupportAction(
            runtime,
            identity("admin"),
            ticketId,
            assignCommand,
          );
          assert.equal(result.version, 5);
          result = await platformSupportAction(runtime, identity("admin"), ticketId, assignCommand);
          assert.equal(
            result.version,
            5,
            "idempotent replay does not increment ticket state twice",
          );
          result = await platformSupportAction(runtime, identity("admin"), ticketId, {
            operationId: op(),
            expectedVersion: 5,
            action: "escalate",
          });
          assert.equal(result.version, 6);
          result = await platformSupportAction(runtime, identity("admin"), ticketId, {
            operationId: op(),
            expectedVersion: 6,
            action: "reply",
            body: "We’ve received this case and are reviewing it.",
          });
          assert.equal(result.version, 7);
          result = await platformSupportAction(runtime, identity("admin"), ticketId, {
            operationId: op(),
            expectedVersion: 7,
            action: "internal_note",
            body: "Route this to accessibility review.",
          });
          assert.equal(result.version, 8);
          const customerView = await readSupportTicket(
            runtime,
            workspaceId,
            identity("requester"),
            ticketId,
          );
          assert.equal(customerView.messages.length, 2);
          assert.equal(
            customerView.messages.some((message) => message.body.includes("Route this")),
            false,
          );
          const supportView = await platformSupportTicket(runtime, identity("admin"), ticketId);
          assert.equal(supportView.ticket.escalated, true);
          assert.equal(supportView.messages.length, 3);
          assert.equal(supportView.messages.at(-1).internal, true);
          assert.equal(JSON.stringify(supportView).includes("request_hash"), false);
          const deniedOperation = op();
          await assert.rejects(
            platformSupportAction(runtime, identity("denied"), ticketId, {
              operationId: deniedOperation,
              expectedVersion: 8,
              action: "state",
              value: "closed",
            }),
            (error) => error instanceof AccessDenied,
          );
          assert.equal(
            (await platformSupportTicket(runtime, identity("admin"), ticketId)).ticket.version,
            8,
          );
          const deniedAudit = await owner.query(
            "SELECT permission,action,outcome,reason FROM support_ticket_denied_actions WHERE actor_user_id=$1 AND operation_id=$2",
            [ids.denied, deniedOperation],
          );
          assert.deepEqual(deniedAudit.rows[0], {
            permission: "platform.support.operate",
            action: "state",
            outcome: "denied",
            reason: "platform support authorization denied",
          });
        },
      );

      await t.test(
        "HTTP routes apply the same requester and platform permission boundaries",
        async () => {
          const created = await request(ids.requester, "/api/support/tickets", {
            organizationId: workspaceId,
            operationId: op(),
            category: "general",
            description: "The public booking page displays the wrong opening time.",
            consent: true,
          });
          assert.equal(created.status, 201);
          const ticket = await created.json();
          const listed = await request(
            ids.requester,
            `/api/support/tickets?organizationId=${workspaceId}`,
          );
          assert.equal(listed.status, 200);
          assert.ok((await listed.json()).some((item) => item.id === ticket.id));
          const deniedDetail = await request(
            ids.other,
            `/api/support/tickets/${ticket.id}?organizationId=${workspaceId}`,
          );
          assert.equal(deniedDetail.status, 404);
          const adminPage = await request(ids.admin, "/api/platform-admin/support?limit=50");
          assert.equal(adminPage.status, 200);
          assert.ok((await adminPage.json()).tickets.some((item) => item.id === ticket.id));
          const deniedConsole = await request(ids.denied, "/api/platform-admin/support?limit=50");
          assert.equal(deniedConsole.status, 403);
          const deniedOperation = op();
          const deniedAction = await request(
            ids.denied,
            `/api/platform-admin/support/${ticket.id}/action`,
            {
              operationId: deniedOperation,
              expectedVersion: 1,
              action: "state",
              value: "closed",
            },
          );
          assert.equal(deniedAction.status, 403);
          assert.equal(
            (
              await owner.query(
                "SELECT count(*)::integer AS count FROM support_ticket_denied_actions WHERE actor_user_id=$1 AND operation_id=$2",
                [ids.denied, deniedOperation],
              )
            ).rows[0].count,
            1,
          );
        },
      );
    } finally {
      await owner.end();
      await runtime.end();
    }
  },
);
