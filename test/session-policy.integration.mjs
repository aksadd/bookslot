import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { Pool } from "pg";
import { migrateTestDatabase } from "../tools/migrate-test-database.mjs";
import { createAuth } from "../src/server/auth.ts";
import { createApi } from "../src/server/api.ts";
import {
  recordSessionAccess,
  SESSION_ABSOLUTE_SECONDS,
  SESSION_IDLE_SECONDS,
} from "../src/server/session-policy.ts";
import { inTenantTransaction } from "../src/server/transaction.ts";
import { syntheticAuthInbox } from "./auth-inbox.mjs";

test(
  "session policy: real durable idle/absolute bounds and private library projections",
  { skip: !process.env.DATABASE_TEST_MIGRATOR_URL && "Disposable DB roles required" },
  async (t) => {
    await migrateTestDatabase();
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    t.after(() => t.mock.timers.reset());
    const owner = new Pool({ connectionString: process.env.DATABASE_TEST_MIGRATOR_URL, max: 2 }),
      runtime = new Pool({ connectionString: process.env.DATABASE_TEST_URL, max: 4 });
    const origin = "http://localhost:3100",
      email = `policy-${randomUUID()}@example.test`,
      password = "  Synthetic policy password 123  ",
      inbox = syntheticAuthInbox();
    const auth = createAuth(runtime, {
        baseURL: origin,
        secret: randomBytes(48).toString("hex"),
        delivery: inbox,
      }),
      api = createApi(runtime, auth, origin);
    const request = (path, body, cookie) =>
      new Request(origin + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { origin, "content-type": "application/json", ...(cookie ? { cookie } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const cookies = (response) =>
      response.headers
        .getSetCookie()
        .map((value) => value.split(";")[0])
        .join("; ");
    let userId;
    const metadata = (sessionId) =>
      inTenantTransaction(
        owner,
        "account-sessions",
        async (c) =>
          (
            await c.query(
              "SELECT (extract(epoch FROM last_seen_at)*1000)::float8 AS seen FROM auth_session_activity WHERE session_id=$1 AND user_id=$2",
              [sessionId, userId],
            )
          ).rows[0],
        userId,
      );
    const login = async () => {
      t.mock.timers.tick(11000);
      const response = await api(request("/api/auth/sign-in/email", { email, password }));
      assert.equal(response.status, 200);
      assert.deepEqual(await response.clone().json(), { status: true });
      assert.ok(
        response.headers
          .getSetCookie()
          .some((value) => value.includes("HttpOnly") && value.includes("SameSite=Lax")),
      );
      const cookie = cookies(response),
        session = await auth.api.getSession({ headers: new Headers({ cookie }) });
      assert.ok(session);
      return { cookie, session };
    };
    try {
      assert.equal(
        (
          await api(
            request("/api/auth/sign-up/email", {
              email,
              password,
              name: "Synthetic policy operator",
            }),
          )
        ).status,
        200,
      );
      const token = new URLSearchParams(
        new URL(inbox.take("verification", email).url).hash.slice(1),
      ).get("verify");
      assert.equal((await api(request("/api/account/verify-email", { email, token }))).status, 200);
      userId = (await owner.query('SELECT id FROM "user" WHERE email=$1', [email])).rows[0].id;
      await t.test(
        "public sign-in/current-session have no bearer, raw agent or IP; native lifetime never rolls",
        async () => {
          const { cookie, session } = await login();
          const before = (
            await owner.query(
              'SELECT "createdAt","updatedAt","expiresAt",token FROM session WHERE id=$1',
              [session.session.id],
            )
          ).rows[0];
          assert.equal(
            before.expiresAt.getTime() - before.createdAt.getTime(),
            SESSION_ABSOLUTE_SECONDS * 1000,
          );
          const response = await api(request("/api/auth/get-session", undefined, cookie));
          const payload = await response.json(),
            text = JSON.stringify(payload);
          assert.equal(response.headers.get("cache-control"), "no-store, private");
          assert.deepEqual(Object.keys(payload.session).sort(), ["expiresAt", "id"]);
          assert.deepEqual(Object.keys(payload.user).sort(), [
            "email",
            "emailVerified",
            "id",
            "name",
            "twoFactorEnabled",
          ]);
          assert.equal(payload.user.twoFactorEnabled, false);
          assert.ok(
            !text.includes(before.token) &&
              !text.includes('"userAgent"') &&
              !text.includes('"ipAddress"'),
          );
          t.mock.timers.tick((SESSION_IDLE_SECONDS - 1) * 1000);
          assert.ok(await auth.api.getSession({ headers: new Headers({ cookie }) }));
          const after = (
            await owner.query(
              'SELECT "createdAt","updatedAt","expiresAt" FROM session WHERE id=$1',
              [session.session.id],
            )
          ).rows[0];
          assert.equal(after.expiresAt.getTime(), before.expiresAt.getTime());
          assert.equal(after.updatedAt.getTime(), before.updatedAt.getTime());
          assert.equal((await metadata(session.session.id)).seen, Date.now());
          t.mock.timers.tick(SESSION_IDLE_SECONDS * 1000);
          assert.equal(await auth.api.getSession({ headers: new Headers({ cookie }) }), null);
          assert.equal(
            (await owner.query("SELECT 1 FROM session WHERE id=$1", [session.session.id])).rows
              .length,
            0,
          );
          assert.equal(await metadata(session.session.id), undefined);
          assert.equal(
            (await api(request("/api/account/sessions/search", {}, cookie))).status,
            401,
          );
        },
      );
      await t.test(
        "activity cannot extend absolute expiry; existing long-lived and never-used idle sessions fail closed",
        async () => {
          const { cookie, session } = await login(),
            created = session.session.createdAt.getTime();
          for (let i = 0; i < 16; i++) {
            t.mock.timers.tick(29 * 60000);
            assert.ok(await auth.api.getSession({ headers: new Headers({ cookie }) }));
          }
          t.mock.timers.tick(created + SESSION_ABSOLUTE_SECONDS * 1000 - 1 - Date.now());
          assert.ok(await auth.api.getSession({ headers: new Headers({ cookie }) }));
          t.mock.timers.tick(1);
          assert.equal(await auth.api.getSession({ headers: new Headers({ cookie }) }), null);
          for (const age of [9 * 3600000, 31 * 60000]) {
            const legacy = await login();
            await inTenantTransaction(
              owner,
              "account-sessions",
              async (c) => {
                await c.query(
                  "DELETE FROM auth_session_activity WHERE session_id=$1 AND user_id=$2",
                  [legacy.session.session.id, userId],
                );
                await c.query('UPDATE session SET "createdAt"=$2,"expiresAt"=$3 WHERE id=$1', [
                  legacy.session.session.id,
                  new Date(Date.now() - age),
                  new Date(Date.now() + 7 * 86400000),
                ]);
              },
              userId,
            );
            assert.equal(
              await auth.api.getSession({ headers: new Headers({ cookie: legacy.cookie }) }),
              null,
            );
            assert.equal(
              (await api(request("/api/auth/get-session", undefined, legacy.cookie))).status,
              200,
            );
            assert.equal(
              (await api(request("/api/account/sessions/search", {}, legacy.cookie))).status,
              401,
            );
          }
        },
      );
      await t.test(
        "concurrent activity is monotonic, user-purpose RLS/FK deny cross-account metadata, and commit failure rolls back",
        async () => {
          const { session } = await login(),
            id = session.session.id,
            now = Date.now();
          const answers = await Promise.all(
            Array.from({ length: 24 }, (_, i) => recordSessionAccess(runtime, userId, id, now + i)),
          );
          assert.ok(answers.every(Boolean));
          assert.equal((await metadata(id)).seen, now + 23);
          const other = randomUUID(),
            otherSession = randomUUID();
          await owner.query(
            'INSERT INTO "user"(id,name,email,"emailVerified") VALUES($1,\'Other policy fixture\',$2,true)',
            [other, `${other}@example.test`],
          );
          try {
            await owner.query(
              'INSERT INTO session(id,"userId",token,"expiresAt") VALUES($1,$2,$3,$4)',
              [otherSession, other, randomBytes(48).toString("hex"), new Date(now + 3600000)],
            );
            assert.equal(await recordSessionAccess(runtime, userId, otherSession, now), false);
            assert.equal(
              (await runtime.query("SELECT * FROM auth_session_activity")).rows.length,
              0,
            );
            const visible = await inTenantTransaction(
              runtime,
              "account-sessions",
              async (c) => (await c.query("SELECT session_id FROM auth_session_activity")).rows,
              other,
            );
            assert.equal(visible.length, 0);
            await assert.rejects(
              inTenantTransaction(
                runtime,
                "account-sessions",
                (c) =>
                  c.query(
                    "INSERT INTO auth_session_activity(session_id,user_id,last_seen_at) VALUES($1,$2,$3)",
                    [otherSession, userId, new Date(now)],
                  ),
                userId,
              ),
              (e) => e.code === "23503",
            );
            await assert.rejects(
              inTenantTransaction(
                runtime,
                "account-sessions",
                (c) =>
                  c.query("UPDATE auth_session_activity SET user_id=$2 WHERE session_id=$1", [
                    id,
                    other,
                  ]),
                userId,
              ),
              (e) => e.code === "42501",
            );
            const failing = {
              async connect() {
                const c = await runtime.connect();
                return {
                  query(sql, values) {
                    if (sql === "COMMIT") throw new Error("Controlled policy precommit failure");
                    return c.query(sql, values);
                  },
                  release(error) {
                    c.release(error);
                  },
                };
              },
            };
            await assert.rejects(
              recordSessionAccess(failing, userId, id, now + 500),
              /Controlled policy precommit failure/,
            );
            assert.equal((await metadata(id)).seen, now + 23);
          } finally {
            await owner.query('DELETE FROM "user" WHERE id=$1', [other]);
          }
        },
      );
    } finally {
      if (userId) {
        await owner.query("DELETE FROM verification WHERE value=$1 OR identifier=$2", [
          userId,
          "email-verification-otp-" + email,
        ]);
        await owner.query('DELETE FROM "user" WHERE id=$1', [userId]);
      }
      await runtime.end();
      await owner.end();
    }
  },
);
