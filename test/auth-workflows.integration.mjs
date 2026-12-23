import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrateTestDatabase } from "../tools/migrate-test-database.mjs";
import { createAuth } from "../src/server/auth.ts";
import { createApi } from "../src/server/api.ts";
import { saveAccountPreferences } from "../src/server/account-preferences.ts";
import { syntheticAuthInbox } from "./auth-inbox.mjs";
import { sqlStatements } from "../src/server/sql-statements.ts";

test(
  "account workflows: actual restricted PostgreSQL verification, uniqueness and reset rollback",
  { skip: !process.env.DATABASE_TEST_MIGRATOR_URL && "Disposable DB roles required" },
  async (t) => {
    await migrateTestDatabase();
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    t.after(() => t.mock.timers.reset());
    const owner = new Pool({ connectionString: process.env.DATABASE_TEST_MIGRATOR_URL, max: 2 }),
      runtime = new Pool({ connectionString: process.env.DATABASE_TEST_URL, max: 4 });
    const origin = "http://localhost:3100",
      email = `auth-${randomUUID()}@example.test`,
      password = "  Synthetic original password 123  ",
      replacement = "  Synthetic replacement password 456  ",
      inbox = syntheticAuthInbox(),
      secret = randomBytes(48).toString("hex");
    const auth = createAuth(runtime, { baseURL: origin, secret, delivery: inbox }),
      api = createApi(runtime, auth, origin);
    const request = (path, body, cookie) =>
      new Request(origin + path, {
        method: "POST",
        headers: { origin, "content-type": "application/json", ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      });
    const cookies = (response) =>
      response.headers
        .getSetCookie()
        .map((value) => value.split(";")[0])
        .join("; ");
    let userId, firstCookie, secondCookie, resetToken;
    try {
      await t.test(
        "canonical signup races create one unverified identity with no live session",
        async () => {
          const responses = await Promise.all(
            [email, email.toUpperCase()].map((value) =>
              api(
                request("/api/auth/sign-up/email", {
                  email: value,
                  password,
                  name: "Synthetic verified operator",
                }),
              ),
            ),
          );
          const details = [];
          for (const response of responses) {
            const body = await response.clone().json();
            details.push({
              status: response.status,
              code: typeof body.code === "string" ? body.code : null,
            });
          }
          assert.deepEqual(
            details.map((response) => response.status),
            [200, 200],
            JSON.stringify(details),
          );
          for (const response of responses) assert.equal((await response.json()).token, null);
          const users = (
            await owner.query('SELECT id,email,"emailVerified" FROM "user" WHERE lower(email)=$1', [
              email,
            ])
          ).rows;
          assert.equal(users.length, 1);
          userId = users[0].id;
          assert.equal(users[0].email, email);
          assert.equal(users[0].emailVerified, false);
          assert.equal(
            (await api(request("/api/auth/sign-in/email", { email, password }))).status,
            403,
          );
          assert.equal(
            (
              await owner.query('SELECT count(*)::int AS n FROM session WHERE "userId"=$1', [
                userId,
              ])
            ).rows[0].n,
            0,
          );
          const mail = inbox.take("verification", email),
            token = new URLSearchParams(new URL(mail.url).hash.slice(1)).get("verify");
          const stored = (
            await owner.query("SELECT value FROM verification WHERE identifier=$1", [
              "email-verification-otp-" + email,
            ])
          ).rows;
          assert.equal(stored.length, 1);
          assert.ok(!stored[0].value.includes(token));
          const verification = await Promise.all(
            Array.from({ length: 2 }, () =>
              api(request("/api/account/verify-email", { email, token })),
            ),
          );
          assert.deepEqual(verification.map((response) => response.status).sort(), [200, 400]);
          assert.equal(
            (await api(request("/api/account/verify-email", { email, token }))).status,
            400,
          );
          assert.equal(
            (await owner.query('SELECT "emailVerified" FROM "user" WHERE id=$1', [userId])).rows[0]
              .emailVerified,
            true,
          );
          await saveAccountPreferences(runtime, userId, {
            expectedVersion: 0,
            locale: "en",
            theme: "dark",
            notifications: {
              appointmentReminders: true,
              securityAlerts: true,
              marketingEmail: false,
            },
          });
          t.mock.timers.tick(11000);
          const first = await api(request("/api/auth/sign-in/email", { email, password }));
          assert.equal(first.status, 200);
          assert.ok(
            first.headers
              .getSetCookie()
              .some((cookie) => cookie.startsWith("bookslot-theme=dark;")),
          );
          firstCookie = cookies(first);
          t.mock.timers.tick(11000);
          const second = await api(request("/api/auth/sign-in/email", { email, password }));
          assert.equal(second.status, 200);
          assert.ok(
            second.headers
              .getSetCookie()
              .some((cookie) => cookie.startsWith("bookslot-theme=dark;")),
          );
          secondCookie = cookies(second);
          assert.notEqual(firstCookie, secondCookie);
        },
      );
      await t.test(
        "reset token, password and session changes roll back together on a controlled DB failure",
        async () => {
          assert.equal(
            (await api(request("/api/auth/request-password-reset", { email }))).status,
            200,
          );
          resetToken = new URLSearchParams(
            new URL(inbox.take("recovery", email).url).hash.slice(1),
          ).get("reset");
          const passwordAuditBefore = (
            await owner.query(
              "SELECT count(*)::int AS n FROM account_audit_events WHERE user_id=$1 AND action='account.password.changed'",
              [userId],
            )
          ).rows[0].n;
          const failingPool = new Proxy(runtime, {
            get(target, key) {
              if (key === "connect")
                return async () => {
                  const client = await target.connect();
                  let changed = false;
                  return new Proxy(client, {
                    get(connection, property) {
                      if (property === "query")
                        return (sql, values) => {
                          if (/update\s+"account"/i.test(sql) && sql.includes('"password"'))
                            changed = true;
                          if (changed && /^\s*commit\s*$/i.test(sql))
                            throw Error("Controlled auth failure before commit");
                          return connection.query(sql, values);
                        };
                      const value = Reflect.get(connection, property, connection);
                      return typeof value === "function" ? value.bind(connection) : value;
                    },
                  });
                };
              const value = Reflect.get(target, key, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
          const failingAuth = createAuth(failingPool, { baseURL: origin, secret, delivery: inbox }),
            failingApi = createApi(failingPool, failingAuth, origin);
          const originalConsole = console.error,
            logged = [];
          let failed;
          try {
            console.error = (...values) => logged.push(values);
            failed = await failingApi(
              request("/api/auth/reset-password", { token: resetToken, newPassword: replacement }),
            );
          } finally {
            console.error = originalConsole;
          }
          assert.equal(failed.status, 500);
          assert.ok(logged.length > 0);
          assert.ok(
            logged.every(
              (values) =>
                values.length === 1 &&
                typeof values[0] === "string" &&
                JSON.parse(values[0]).event === "api.failure",
            ),
          );
          assert.ok(
            logged.every(
              (values) =>
                !values[0].includes(resetToken) &&
                !values[0].includes(replacement) &&
                !values[0].includes("Controlled auth"),
            ),
          );
          const publicFailure = await failed.json();
          assert.ok(publicFailure.correlationId);
          assert.equal(publicFailure.error, "Request failed");
          assert.equal(
            (
              await owner.query(
                "SELECT count(*)::int AS n FROM auth_security_events WHERE user_id=$1",
                [userId],
              )
            ).rows[0].n,
            0,
          );
          assert.equal(
            (
              await owner.query(
                "SELECT count(*)::int AS n FROM account_audit_events WHERE user_id=$1 AND action='account.password.changed'",
                [userId],
              )
            ).rows[0].n,
            passwordAuditBefore,
          );
          for (const cookie of [firstCookie, secondCookie])
            assert.ok(await auth.api.getSession({ headers: new Headers({ cookie }) }));
          const reset = await api(
            request("/api/auth/reset-password", { token: resetToken, newPassword: replacement }),
          );
          assert.equal(reset.status, 200);
          assert.equal(
            (
              await owner.query(
                "SELECT count(*)::int AS n FROM auth_security_events WHERE user_id=$1",
                [userId],
              )
            ).rows[0].n,
            1,
          );
          assert.equal(
            (
              await owner.query(
                "SELECT count(*)::int AS n FROM account_audit_events WHERE user_id=$1 AND action='account.password.changed'",
                [userId],
              )
            ).rows[0].n,
            passwordAuditBefore + 1,
          );
          assert.equal(
            (
              await api(
                request("/api/auth/reset-password", {
                  token: resetToken,
                  newPassword: replacement,
                }),
              )
            ).status,
            400,
          );
          for (const cookie of [firstCookie, secondCookie])
            assert.equal(await auth.api.getSession({ headers: new Headers({ cookie }) }), null);
          t.mock.timers.tick(11000);
          assert.equal(
            (await api(request("/api/auth/sign-in/email", { email, password }))).status,
            401,
          );
          t.mock.timers.tick(11000);
          assert.equal(
            (await api(request("/api/auth/sign-in/email", { email, password: replacement })))
              .status,
            200,
          );
          assert.equal(inbox.take("password-changed", email).url, undefined);
        },
      );
      await t.test(
        "simultaneous reset use changes password once across independent auth instances",
        async () => {
          await api(request("/api/auth/request-password-reset", { email }));
          const token = new URLSearchParams(
            new URL(inbox.take("recovery", email).url).hash.slice(1),
          ).get("reset");
          const otherAuth = createAuth(runtime, { baseURL: origin, secret, delivery: inbox }),
            otherApi = createApi(runtime, otherAuth, origin);
          const responses = await Promise.all(
            [api, otherApi].map((handle) =>
              handle(
                request("/api/auth/reset-password", {
                  token,
                  newPassword: "  Synthetic final password 789  ",
                }),
              ),
            ),
          );
          assert.deepEqual(responses.map((response) => response.status).sort(), [200, 400]);
          assert.equal(
            (
              await owner.query('SELECT count(*)::int AS n FROM session WHERE "userId"=$1', [
                userId,
              ])
            ).rows[0].n,
            0,
          );
        },
      );
      await t.test(
        "session inventory omits credentials and remote revocation requires fresh password proof for only the current account",
        async () => {
          const finalPassword = "  Synthetic final password 789  ";
          const login = async () => {
            t.mock.timers.tick(11000);
            const response = await api(
              request("/api/auth/sign-in/email", { email, password: finalPassword }),
            );
            assert.equal(response.status, 200);
            return cookies(response);
          };
          const currentCookie = await login(),
            targetCookie = await login();
          const current = await auth.api.getSession({
              headers: new Headers({ cookie: currentCookie }),
            }),
            target = await auth.api.getSession({ headers: new Headers({ cookie: targetCookie }) });
          const foreignUser = randomUUID(),
            foreignSession = randomUUID(),
            foreignToken = randomBytes(48).toString("hex");
          await owner.query(
            'INSERT INTO "user" (id,name,email,"emailVerified") VALUES ($1,\'Synthetic other account\',$2,true)',
            [foreignUser, `${foreignUser}@example.test`],
          );
          try {
            await owner.query(
              'INSERT INTO session (id,"userId",token,"expiresAt") VALUES ($1,$2,$3,$4)',
              [foreignSession, foreignUser, foreignToken, new Date(Date.now() + 86400000)],
            );
            const fixtures = (
              await owner.query(
                `INSERT INTO session (id,"userId",token,"expiresAt","userAgent","ipAddress","createdAt","updatedAt")
              SELECT gen_random_uuid()::text,$1,gen_random_uuid()::text,$2,'Mozilla Windows Chrome/999 PRIVATE-AGENT-VALUE','192.0.2.1',$3::timestamptz,$3::timestamptz FROM generate_series(1,65) RETURNING id,token`,
                [
                  userId,
                  new Date(Date.now() + 86400000),
                  new Date(Date.now() - 60000).toISOString().slice(0, 19) + ".123456Z",
                ],
              )
            ).rows;
            await owner.query(
              'INSERT INTO session (id,"userId",token,"expiresAt") VALUES ($1,$2,$3,$4)',
              [randomUUID(), userId, randomBytes(48).toString("hex"), new Date(Date.now() - 60000)],
            );
            const records = [],
              seen = new Set();
            let cursor, firstCursor;
            do {
              const response = await api(
                request(
                  "/api/account/sessions/search",
                  { limit: 17, ...(cursor ? { cursor } : {}) },
                  currentCookie,
                ),
              );
              assert.equal(response.status, 200);
              assert.equal(response.headers.get("cache-control"), "no-store, private");
              const page = await response.json();
              assert.ok(page.sessions.length <= 17);
              const encoded = JSON.stringify(page);
              for (const token of [foreignToken, ...fixtures.map((fixture) => fixture.token)])
                assert.ok(!encoded.includes(token));
              for (const secret of [
                "192.0.2.1",
                "PRIVATE-AGENT-VALUE",
                finalPassword,
                '"userAgent"',
                '"ipAddress"',
                '"token"',
              ])
                assert.ok(!encoded.includes(secret));
              for (const record of page.sessions) {
                assert.ok(!seen.has(record.id));
                seen.add(record.id);
                records.push(record);
                assert.equal(new Date(record.createdAt).getUTCMinutes(), 0);
              }
              cursor = page.nextCursor;
              if (!firstCursor) firstCursor = cursor;
            } while (cursor);
            assert.equal(seen.size, 67);
            assert.equal(records.filter((record) => record.current).length, 1);
            assert.ok(!seen.has(foreignSession));
            assert.equal(
              (
                await api(
                  request("/api/account/sessions/search", { cursor: firstCursor }, targetCookie),
                )
              ).status,
              400,
            );
            assert.equal(
              (await api(request("/api/account/sessions/search", { limit: 51 }, currentCookie)))
                .status,
              400,
            );
            const revoke = (body, cookie = currentCookie) =>
              api(request("/api/account/sessions/revoke", body, cookie));
            assert.equal(
              (
                await revoke({
                  mode: "one",
                  sessionId: target.session.id,
                  password: "Incorrect synthetic password 123",
                })
              ).status,
              403,
            );
            assert.ok(
              await auth.api.getSession({ headers: new Headers({ cookie: targetCookie }) }),
            );
            const foreign = await revoke({
              mode: "one",
              sessionId: foreignSession,
              password: finalPassword,
            });
            assert.equal(foreign.status, 200);
            assert.deepEqual(await foreign.json(), { status: true, currentRevoked: false });
            assert.equal(
              (await owner.query("SELECT token FROM session WHERE id=$1", [foreignSession])).rows[0]
                .token,
              foreignToken,
            );
            const revoked = await revoke({
              mode: "one",
              sessionId: target.session.id,
              password: finalPassword,
            });
            assert.equal(revoked.status, 200);
            assert.equal((await revoked.json()).currentRevoked, false);
            const secondAuth = createAuth(runtime, { baseURL: origin, secret, delivery: inbox });
            assert.equal(
              await secondAuth.api.getSession({ headers: new Headers({ cookie: targetCookie }) }),
              null,
            );
            assert.ok(
              await secondAuth.api.getSession({ headers: new Headers({ cookie: currentCookie }) }),
            );
            assert.equal(
              (await revoke({ mode: "one", sessionId: target.session.id, password: finalPassword }))
                .status,
              200,
            );
            t.mock.timers.tick(16 * 60000);
            const anotherCookie = await login();
            const others = await revoke({ mode: "others", password: finalPassword });
            assert.equal(others.status, 200);
            assert.equal((await others.json()).currentRevoked, false);
            assert.equal(
              await secondAuth.api.getSession({ headers: new Headers({ cookie: anotherCookie }) }),
              null,
            );
            assert.ok(
              await secondAuth.api.getSession({ headers: new Headers({ cookie: currentCookie }) }),
            );
            assert.equal(
              (
                await owner.query(
                  'SELECT count(*)::int AS n FROM session WHERE "userId"=$1 AND "expiresAt">$2',
                  [userId, new Date(Date.now())],
                )
              ).rows[0].n,
              1,
            );
            const all = await revoke({ mode: "all", password: finalPassword });
            assert.equal(all.status, 200);
            assert.equal((await all.json()).currentRevoked, true);
            assert.ok(all.headers.getSetCookie().some((cookie) => cookie.includes("Max-Age=0")));
            assert.equal(
              await secondAuth.api.getSession({ headers: new Headers({ cookie: currentCookie }) }),
              null,
            );
            assert.equal(
              (
                await owner.query("SELECT count(*)::int AS n FROM session WHERE id=$1", [
                  foreignSession,
                ])
              ).rows[0].n,
              1,
            );
            assert.equal(
              (await api(request("/api/account/sessions/search", {}, currentCookie))).status,
              401,
            );
            assert.equal((await revoke({ mode: "all", password: finalPassword })).status, 401);
            const expiredCookie = await login();
            const expired = await auth.api.getSession({
              headers: new Headers({ cookie: expiredCookie }),
            });
            await owner.query('UPDATE session SET "expiresAt"=$2 WHERE id=$1', [
              expired.session.id,
              new Date(Date.now() - 60000),
            ]);
            assert.equal(
              (await api(request("/api/account/sessions/search", {}, expiredCookie))).status,
              401,
            );
            assert.equal(
              (
                await api(
                  new Request(origin + "/api/auth/list-sessions", {
                    headers: { cookie: expiredCookie },
                  }),
                )
              ).status,
              404,
            );
            assert.equal(
              (
                await api(
                  request("/api/auth/revoke-session", { token: foreignToken }, expiredCookie),
                )
              ).status,
              404,
            );
          } finally {
            await owner.query('DELETE FROM "user" WHERE id=$1', [foreignUser]);
          }
        },
      );
      await t.test(
        "normalization migration refuses collisions inside an isolated transactional temp fixture",
        async () => {
          const c = await owner.connect();
          try {
            await c.query("BEGIN");
            await c.query('CREATE TEMP TABLE "user" (id text PRIMARY KEY,email text NOT NULL)');
            await c.query(
              "INSERT INTO pg_temp.\"user\" (id,email) VALUES ('collision-a','Case@Example.test'),('collision-b','case@example.test')",
            );
            const migration = await readFile(
              new URL("../database/migrations/012_canonical_account_email.sql", import.meta.url),
              "utf8",
            );
            await assert.rejects(
              c.query(sqlStatements(migration)[0].sql),
              (error) => error.code === "P0001" && error.message.includes("owner review"),
            );
          } finally {
            await c.query("ROLLBACK");
            c.release();
          }
          assert.equal(
            (await owner.query('SELECT count(*)::int AS n FROM "user" WHERE email=$1', [email]))
              .rows[0].n,
            1,
          );
        },
      );
      await t.test("sign out resets the account theme cookie to system", async () => {
        const response = await api(request("/api/auth/sign-out", {}));
        assert.equal(response.status, 200);
        assert.ok(
          response.headers
            .getSetCookie()
            .some((cookie) => cookie.startsWith("bookslot-theme=system;")),
        );
      });
    } finally {
      // Only this randomly generated synthetic identity and its auth artifacts are removed.
      const users = (
        await owner.query('SELECT id FROM "user" WHERE lower(email)=$1', [email])
      ).rows.map((user) => user.id);
      if (users.length) {
        await owner.query("DELETE FROM verification WHERE value=ANY($1::text[]) OR identifier=$2", [
          users,
          "email-verification-otp-" + email,
        ]);
        await owner.query('DELETE FROM session WHERE "userId"=ANY($1::text[])', [users]);
        await owner.query('DELETE FROM account WHERE "userId"=ANY($1::text[])', [users]);
        await owner.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [users]);
      }
      await runtime.end();
      await owner.end();
    }
  },
);
