import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrateTestDatabase } from "../tools/migrate-test-database.mjs";
import { createApi } from "../src/server/api.ts";
import { inTenantTransaction } from "../src/server/transaction.ts";

test(
  "account preferences persist independently with optimistic versions and RLS isolation",
  { skip: !process.env.DATABASE_TEST_MIGRATOR_URL && "Disposable DB roles required" },
  async () => {
    await migrateTestDatabase();
    const owner = new Pool({ connectionString: process.env.DATABASE_TEST_MIGRATOR_URL, max: 2 });
    const runtime = new Pool({ connectionString: process.env.DATABASE_TEST_URL, max: 3 });
    const origin = "http://localhost:3100";
    const firstUser = randomUUID();
    const secondUser = randomUUID();
    const sessionByCookie = new Map();
    for (const userId of [firstUser, secondUser]) {
      const sessionId = randomUUID();
      const cookie = "bookslot-test-session=" + sessionId;
      sessionByCookie.set(cookie, {
        user: { id: userId, emailVerified: true },
        session: { id: sessionId, expiresAt: new Date(Date.now() + 60 * 60_000) },
      });
      await owner.query('INSERT INTO "user"(id,name,email,"emailVerified") VALUES($1,$2,$3,true)', [
        userId,
        "Synthetic preferences user",
        userId + "@example.test",
      ]);
    }
    const auth = {
      persistentDatabase: true,
      handler: async () => Response.json({ error: "Not found" }, { status: 404 }),
      api: {
        getSession: async ({ headers }) => sessionByCookie.get(headers.get("cookie")) ?? null,
      },
    };
    const api = createApi(runtime, auth, origin);
    const cookieFor = (userId) =>
      [...sessionByCookie].find(([, session]) => session.user.id === userId)?.[0];
    const request = (body, cookie) =>
      new Request(origin + "/api/account/preferences", {
        method: body === undefined ? "GET" : "PUT",
        headers: {
          origin,
          ...(cookie ? { cookie } : {}),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    try {
      const unauthenticated = await api(request(undefined, undefined));
      assert.equal(unauthenticated.status, 401);
      const firstDefaults = await api(request(undefined, cookieFor(firstUser)));
      const firstInitial = await firstDefaults.json();
      assert.equal(firstDefaults.status, 200);
      assert.ok(
        firstDefaults.headers
          .getSetCookie()
          .some((cookie) => cookie.startsWith("bookslot-theme=system;")),
      );
      assert.equal(firstInitial.version, 0);
      assert.equal(firstInitial.locale, "en");
      assert.equal(firstInitial.theme, "system");

      const secondDefaults = await api(request(undefined, cookieFor(secondUser)));
      assert.equal((await secondDefaults.json()).version, 0);
      const updated = await api(
        request(
          {
            expectedVersion: 0,
            locale: "fr",
            theme: "dark",
            notifications: {
              appointmentReminders: false,
              securityAlerts: true,
              marketingEmail: false,
            },
          },
          cookieFor(firstUser),
        ),
      );
      const saved = await updated.json();
      assert.equal(updated.status, 200);
      assert.ok(
        updated.headers.getSetCookie().some((cookie) => cookie.startsWith("bookslot-theme=dark;")),
      );
      assert.equal(saved.version, 1);
      assert.equal(saved.locale, "fr");
      assert.equal(saved.theme, "dark");
      assert.equal(saved.notifications.appointmentReminders, false);

      const reread = await api(request(undefined, cookieFor(firstUser)));
      assert.deepEqual(await reread.json(), saved);
      const stale = await api(
        request(
          {
            expectedVersion: 0,
            locale: "en",
            theme: "light",
            notifications: saved.notifications,
          },
          cookieFor(firstUser),
        ),
      );
      assert.equal(stale.status, 409);
      const extraField = await api(
        request(
          {
            expectedVersion: 1,
            locale: "fr",
            theme: "dark",
            notifications: saved.notifications,
            userId: secondUser,
          },
          cookieFor(firstUser),
        ),
      );
      assert.equal(extraField.status, 400);

      const secondReads = await inTenantTransaction(
        runtime,
        "account-preferences",
        (connection) => connection.query("SELECT user_id FROM account_preferences"),
        secondUser,
      );
      assert.deepEqual(secondReads.rows, []);
      const crossUserUpdate = await inTenantTransaction(
        runtime,
        "account-preferences",
        (connection) =>
          connection.query("UPDATE account_preferences SET theme='light' WHERE user_id=$1", [
            firstUser,
          ]),
        secondUser,
      );
      assert.equal(crossUserUpdate.rowCount, 0);
      const firstStillOwns = await api(request(undefined, cookieFor(firstUser)));
      assert.equal((await firstStillOwns.json()).theme, "dark");
      await assert.rejects(
        runtime.query("DELETE FROM account_preferences WHERE user_id=$1", [firstUser]),
        (error) => error?.code === "42501",
      );
    } finally {
      await owner.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [[firstUser, secondUser]]);
      await runtime.end();
      await owner.end();
    }
  },
);
