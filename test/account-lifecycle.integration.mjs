import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { Pool } from "pg";
import { migrateTestDatabase } from "../tools/migrate-test-database.mjs";
import { createAuth } from "../src/server/auth.ts";
import { createApi } from "../src/server/api.ts";
import { syntheticAuthInbox } from "./auth-inbox.mjs";

test(
  "account lifecycle: actual serializable native-library changes, session rotation, races and commit uncertainty",
  { skip: !process.env.DATABASE_TEST_MIGRATOR_URL && "Disposable DB roles required" },
  async (t) => {
    await migrateTestDatabase();
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    t.after(() => t.mock.timers.reset());
    const owner = new Pool({ connectionString: process.env.DATABASE_TEST_MIGRATOR_URL, max: 2 }),
      runtime = new Pool({ connectionString: process.env.DATABASE_TEST_URL, max: 4 });
    const origin = "http://localhost:3100",
      email = `lifecycle-${randomUUID()}@example.test`,
      inbox = syntheticAuthInbox(),
      begins = [],
      discarded = [];
    let beforeCommit = false,
      afterCommit = false,
      barrier;
    const database = {
      async connect() {
        const c = await runtime.connect();
        let accountTransaction = false;
        return {
          async query(sql, values) {
            const text = typeof sql === "string" ? sql : sql.text;
            if (/^\s*begin/i.test(text)) {
              begins.push(text);
              accountTransaction = /serializable/i.test(text);
            }
            if (beforeCommit && accountTransaction && /^\s*commit\s*$/i.test(text)) {
              beforeCommit = false;
              throw new Error("Controlled account before-commit failure");
            }
            const result = await c.query(sql, values);
            if (afterCommit && accountTransaction && /^\s*commit\s*$/i.test(text)) {
              afterCommit = false;
              throw new Error("Controlled lost account commit acknowledgement");
            }
            if (barrier && /\bfrom\s+"account"(?:\s|$)/i.test(text)) {
              barrier.seen++;
              if (barrier.kind === "pair") {
                if (barrier.seen === 2) barrier.release();
                await barrier.wait;
              } else if (barrier.seen === 1) {
                barrier.observed();
                await barrier.wait;
              }
            }
            return result;
          },
          release(error) {
            if (error) discarded.push(error.message);
            c.release(error);
          },
        };
      },
    };
    const secret = randomBytes(48).toString("hex"),
      auth = createAuth(database, { baseURL: origin, secret, delivery: inbox }),
      api = createApi(runtime, auth, origin);
    const post = (path, body, cookie) =>
      api(
        new Request(origin + path, {
          method: "POST",
          headers: { origin, "content-type": "application/json", ...(cookie ? { cookie } : {}) },
          body: JSON.stringify(body),
        }),
      );
    const cookies = (response) =>
      response.headers
        .getSetCookie()
        .map((value) => value.split(";")[0])
        .join("; ");
    let password = "  Original synthetic lifecycle password 123  ",
      currentCookie,
      otherCookie,
      userId,
      name = "Synthetic account operator";
    const login = async (candidate = password) => {
      t.mock.timers.tick(11000);
      const response = await post("/api/auth/sign-in/email", { email, password: candidate });
      assert.equal(response.status, 200);
      return cookies(response);
    };
    const change = (body, cookie = currentCookie) =>
      post("/api/account/password/change", body, cookie);
    const profile = (body) => post("/api/account/profile/name", body, currentCookie);
    const current = async (cookie) => auth.api.getSession({ headers: new Headers({ cookie }) });
    const events = async () =>
      Number(
        (
          await owner.query(
            "SELECT count(*)::int AS n FROM auth_security_events WHERE user_id=$1",
            [userId],
          )
        ).rows[0].n,
      );
    const advance = () => t.mock.timers.tick(16 * 60000);
    const uncertain = async (work) => {
      const previous = console.error,
        messages = [];
      let response;
      try {
        console.error = (...args) => messages.push(args.join(" "));
        response = await work();
      } finally {
        console.error = previous;
      }
      assert.equal(messages.length, 1);
      const entry = JSON.parse(messages[0]);
      assert.deepEqual(Object.keys(entry).sort(), ["correlationId", "event"]);
      assert.equal(entry.event, "account.change.unconfirmed");
      assert.match(entry.correlationId, /^[0-9a-f-]{36}$/);
      assert.ok(!messages.join("").includes(password));
      return response;
    };
    try {
      assert.equal((await post("/api/auth/sign-up/email", { email, password, name })).status, 200);
      userId = (await owner.query('SELECT id FROM "user" WHERE email=$1', [email])).rows[0].id;
      const token = new URLSearchParams(
        new URL(inbox.take("verification", email).url).hash.slice(1),
      ).get("verify");
      assert.equal((await post("/api/account/verify-email", { email, token })).status, 200);
      currentCookie = await login();
      otherCookie = await login();
      await t.test(
        "name updates require fresh exact proof, preserve Unicode and reject stale/foreign profile fields",
        async () => {
          assert.equal(
            (
              await profile({
                currentPassword: password,
                name: "New name",
                expectedName: name,
                email: "other@example.test",
              })
            ).status,
            400,
          );
          assert.equal(
            (
              await profile({
                currentPassword: "Incorrect synthetic password 123",
                name: "New name",
                expectedName: name,
              })
            ).status,
            403,
          );
          assert.equal(
            (await owner.query('SELECT name FROM "user" WHERE id=$1', [userId])).rows[0].name,
            name,
          );
          const desired = "李 😀 أمينة";
          const response = await profile({
            currentPassword: password,
            name: `  ${desired}  `,
            expectedName: name,
          });
          assert.equal(response.status, 200);
          assert.deepEqual(await response.json(), { status: true, name: desired });
          name = desired;
          assert.equal(
            (await owner.query('SELECT name FROM "user" WHERE id=$1', [userId])).rows[0].name,
            name,
          );
          assert.equal(
            (
              await profile({
                currentPassword: password,
                name: "Unreviewed overwrite",
                expectedName: "Old other-tab name",
              })
            ).status,
            409,
          );
          assert.ok(await current(currentCookie));
          assert.ok(await current(otherCookie));
          assert.equal(await events(), 0);
          assert.ok(begins.some((sql) => /serializable/i.test(sql)));
        },
      );
      await t.test(
        "concurrent reviewed name edits cannot silently overwrite each other",
        async () => {
          advance();
          const results = await Promise.all(
            ["Profile race A", "Profile race B"].map((value) =>
              profile({ currentPassword: password, name: value, expectedName: name }),
            ),
          );
          assert.deepEqual(results.map((response) => response.status).sort(), [200, 409]);
          name = (await owner.query('SELECT name FROM "user" WHERE id=$1', [userId])).rows[0].name;
          assert.ok(["Profile race A", "Profile race B"].includes(name));
        },
      );
      await t.test(
        "failure before outer commit restores credential, both old sessions and durable security facts without returning cookies",
        async () => {
          advance();
          otherCookie = await login();
          const before = (
              await owner.query(
                'SELECT password FROM account WHERE "userId"=$1 AND "providerId"=\'credential\'',
                [userId],
              )
            ).rows[0].password,
            count = await events();
          beforeCommit = true;
          const response = await uncertain(() =>
            change({
              currentPassword: password,
              newPassword: "  Rolled-back synthetic password 456  ",
            }),
          );
          assert.equal(response.status, 503);
          assert.equal(response.headers.getSetCookie().length, 0);
          assert.ok(!JSON.stringify(await response.json()).includes(password));
          assert.equal(
            (
              await owner.query(
                'SELECT password FROM account WHERE "userId"=$1 AND "providerId"=\'credential\'',
                [userId],
              )
            ).rows[0].password,
            before,
          );
          assert.equal(await events(), count);
          assert.ok(await current(currentCookie));
          assert.ok(await current(otherCookie));
        },
      );
      await t.test(
        "two independent old-password changes observe one success and one conflict, rotate bearer cookies and revoke every old session",
        async () => {
          advance();
          let release;
          const wait = new Promise((resolve) => {
            release = resolve;
          });
          barrier = { kind: "pair", seen: 0, release, wait };
          const timer = setTimeout(release, 4000);
          const proposed = [
            "  Concurrent synthetic candidate A 123  ",
            "  Concurrent synthetic candidate B 456  ",
          ];
          const responses = await Promise.all(
            proposed.map((newPassword) => change({ currentPassword: password, newPassword })),
          );
          clearTimeout(timer);
          assert.ok(barrier.seen >= 2);
          barrier = null;
          assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
          const index = responses.findIndex((response) => response.status === 200),
            accepted = responses[index];
          const body = await accepted.clone().json();
          assert.deepEqual(body, { status: true, sessionChanged: true });
          assert.ok(!JSON.stringify(body).includes("token"));
          const old = currentCookie;
          currentCookie = cookies(accepted);
          assert.ok(currentCookie && currentCookie !== old);
          assert.equal(Boolean(await current(old)), false);
          assert.equal(Boolean(await current(otherCookie)), false);
          assert.ok(await current(currentCookie));
          password = proposed[index];
          assert.equal(await events(), 1);
        },
      );
      await t.test(
        "a reset committed after the old-password read cannot be overwritten by the stale logged-in password change",
        async () => {
          advance();
          assert.equal((await post("/api/auth/request-password-reset", { email })).status, 200);
          const token = new URLSearchParams(
            new URL(inbox.take("recovery", email).url).hash.slice(1),
          ).get("reset");
          let release, observed;
          const wait = new Promise((resolve) => {
              release = resolve;
            }),
            read = new Promise((resolve) => {
              observed = resolve;
            });
          barrier = { kind: "hold-first", seen: 0, release, observed, wait };
          const changing = change({
            currentPassword: password,
            newPassword: "  Stale change must not win 123  ",
          });
          const timer = setTimeout(observed, 4000);
          await read;
          clearTimeout(timer);
          assert.ok(barrier.seen >= 1);
          const next = "  Reset overrides stale proof 789  ";
          try {
            assert.equal(
              (await post("/api/auth/reset-password", { token, newPassword: next })).status,
              200,
            );
          } finally {
            release();
          }
          const response = await changing;
          barrier = null;
          assert.equal(response.status, 409);
          assert.equal(response.headers.getSetCookie().length, 0);
          assert.equal(Boolean(await current(currentCookie)), false);
          password = next;
          currentCookie = await login();
          assert.equal(await events(), 2);
        },
      );
      await t.test(
        "lost commit acknowledgement never returns success or rotated cookie even when the password committed",
        async () => {
          advance();
          const previous = currentCookie,
            next = "  Committed acknowledgement lost 123  ";
          afterCommit = true;
          const response = await uncertain(() =>
            change({ currentPassword: password, newPassword: next }),
          );
          assert.equal(response.status, 503);
          assert.equal(response.headers.getSetCookie().length, 0);
          const body = await response.json();
          assert.ok(!("status" in body));
          assert.match(body.error, /could not be confirmed/);
          assert.equal(Boolean(await current(previous)), false);
          assert.ok(discarded.some((message) => message.includes("commit outcome unknown")));
          assert.equal(await events(), 3);
          password = next;
          currentCookie = await login();
          assert.ok(await current(currentCookie));
        },
      );
    } finally {
      if (barrier) barrier.release();
      if (userId) {
        await owner.query('DELETE FROM session WHERE "userId"=$1', [userId]);
        await owner.query('DELETE FROM account WHERE "userId"=$1', [userId]);
        await owner.query('DELETE FROM "user" WHERE id=$1', [userId]);
      }
      await runtime.end();
      await owner.end();
    }
  },
);
