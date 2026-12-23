import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrateTestDatabase } from "../tools/migrate-test-database.mjs";
import { createApi } from "../src/server/api.ts";
import { inTenantTransaction } from "../src/server/transaction.ts";
import { saveAccountPreferences } from "../src/server/account-preferences.ts";

test(
  "account security history records minimized lifecycle events and remains self-scoped",
  { skip: !process.env.DATABASE_TEST_MIGRATOR_URL && "Disposable DB roles required" },
  async () => {
    await migrateTestDatabase();
    const owner = new Pool({ connectionString: process.env.DATABASE_TEST_MIGRATOR_URL, max: 2 });
    const runtime = new Pool({ connectionString: process.env.DATABASE_TEST_URL, max: 3 });
    const first = `audit-first-${randomUUID()}`;
    const second = `audit-second-${randomUUID()}`;
    const firstSession = randomUUID();
    const firstReaderSession = randomUUID();
    const secondSession = randomUUID();
    const origin = "http://localhost:3100";
    const sessions = new Map([
      [
        firstReaderSession,
        {
          user: { id: first, emailVerified: true },
          session: { id: firstReaderSession, expiresAt: new Date(Date.now() + 60000) },
        },
      ],
      [
        secondSession,
        {
          user: { id: second, emailVerified: true },
          session: { id: secondSession, expiresAt: new Date(Date.now() + 60000) },
        },
      ],
    ]);
    const auth = {
      persistentDatabase: true,
      handler: async () => Response.json({ error: "Not found" }, { status: 404 }),
      api: { getSession: async ({ headers }) => sessions.get(headers.get("cookie")) ?? null },
    };
    const api = createApi(runtime, auth, origin);
    const request = (cookie, query = "") =>
      api(
        new Request(origin + "/api/account/security/events" + query, {
          method: "GET",
          headers: cookie ? { cookie } : {},
        }),
      );
    const secretText = "DO-NOT-STORE-THIS-TOTP-SECRET";
    try {
      for (const userId of [first, second])
        await owner.query(
          'INSERT INTO "user"(id,name,email,"emailVerified") VALUES($1,$2,$3,true)',
          [userId, `Private profile text ${userId}`, `${userId}@example.test`],
        );
      await owner.query(
        'INSERT INTO account(id,"userId","accountId","providerId",password) VALUES($1,$2,$2,\'credential\',$3)',
        [randomUUID(), first, "password-hash-never-audit"],
      );
      await owner.query(
        'UPDATE account SET password=$2 WHERE "userId"=$1 AND "providerId"=\'credential\'',
        [first, "replacement-password-hash-never-audit"],
      );
      await owner.query(
        'INSERT INTO session(id,"userId",token,"expiresAt") VALUES($1,$2,$3,$4),($5,$2,$6,$4),($7,$8,$9,$4)',
        [
          firstSession,
          first,
          "PRIVATE-SESSION-TOKEN-FIRST",
          new Date(Date.now() + 3600000),
          firstReaderSession,
          "PRIVATE-SESSION-TOKEN-READER",
          secondSession,
          second,
          "PRIVATE-SESSION-TOKEN-SECOND",
        ],
      );
      await owner.query('UPDATE "user" SET name=$2 WHERE id=$1', [
        first,
        "Name that must not be logged",
      ]);
      await owner.query(
        'INSERT INTO "twoFactor"(id,"userId",secret,"backupCodes",verified) VALUES($1,$2,$3,$4,false)',
        [randomUUID(), first, secretText, "PRIVATE-RECOVERY-CODE"],
      );
      await owner.query('UPDATE "twoFactor" SET verified=true WHERE "userId"=$1', [first]);
      await owner.query('UPDATE "twoFactor" SET "backupCodes"=$2 WHERE "userId"=$1', [
        first,
        "ROTATED-PRIVATE-RECOVERY-CODE",
      ]);
      await saveAccountPreferences(runtime, first, {
        expectedVersion: 0,
        locale: "fr",
        theme: "dark",
        notifications: { appointmentReminders: false, securityAlerts: true, marketingEmail: false },
      });
      const deletionRequest = randomUUID();
      await owner.query(
        "INSERT INTO account_deletion_requests(id,user_id,operation_id,request_hash,receipt_hash) VALUES($1,$2,$3,$4,$5)",
        [deletionRequest, first, randomUUID(), "a".repeat(64), "b".repeat(64)],
      );
      await owner.query(
        "INSERT INTO account_deletion_events(request_id,event) VALUES($1,'requested')",
        [deletionRequest],
      );
      await owner.query(
        "UPDATE account_deletion_requests SET state='cancelled',cancelled_at=clock_timestamp() WHERE id=$1",
        [deletionRequest],
      );
      await owner.query(
        "INSERT INTO account_deletion_events(request_id,event) VALUES($1,'cancelled')",
        [deletionRequest],
      );
      await owner.query("DELETE FROM session WHERE id=$1", [firstSession]);

      const firstPage = await request(firstReaderSession, "?limit=100");
      assert.equal(firstPage.status, 200);
      assert.equal(firstPage.headers.get("cache-control"), "no-store, private");
      const page = await firstPage.json();
      const actions = page.events.map((event) => event.action);
      for (const action of [
        "account.created",
        "account.credential.created",
        "account.password.changed",
        "account.session.created",
        "account.session.revoked",
        "account.profile.name.changed",
        "account.mfa.factor.created",
        "account.mfa.factor.verified",
        "account.mfa.recovery_codes.rotated",
        "account.preferences.changed",
        "account.deletion.requested",
        "account.deletion.cancelled",
      ])
        assert.ok(actions.includes(action), `missing ${action}`);
      assert.ok(page.events.every((event) => typeof event.occurredAt === "string"));
      const serialized = JSON.stringify(page);
      for (const secret of [
        secretText,
        "PRIVATE-RECOVERY-CODE",
        "ROTATED-PRIVATE-RECOVERY-CODE",
        "PRIVATE-SESSION-TOKEN-FIRST",
        "Name that must not be logged",
        "password-hash-never-audit",
      ])
        assert.ok(!serialized.includes(secret));

      const firstSmallPage = await request(firstReaderSession, "?limit=3");
      const firstSmall = await firstSmallPage.json();
      assert.equal(firstSmall.events.length, 3);
      assert.equal(typeof firstSmall.nextCursor, "string");
      const firstOlderPage = await request(
        firstReaderSession,
        "?limit=3&cursor=" + encodeURIComponent(firstSmall.nextCursor),
      );
      const firstOlder = await firstOlderPage.json();
      assert.ok(
        firstOlder.events.every((event) => !firstSmall.events.some((item) => item.id === event.id)),
      );

      const secondPage = await request(secondSession);
      const secondEvents = await secondPage.json();
      assert.equal(secondEvents.events.length, 2);
      assert.ok(
        secondEvents.events.every(
          (event) =>
            event.action === "account.created" || event.action === "account.session.created",
        ),
      );
      assert.equal((await request(null)).status, 401);
      assert.equal((await request(firstReaderSession, "?limit=1000")).status, 400);
      assert.equal((await request(firstReaderSession, "?cursor=bad-cursor")).status, 400);

      await assert.rejects(
        inTenantTransaction(
          runtime,
          "account-audit",
          (connection) => connection.query("SELECT * FROM account_audit_events"),
          first,
        ),
        (error) => error.code === "42501",
      );
      await assert.rejects(
        inTenantTransaction(
          runtime,
          "account-audit",
          (connection) =>
            connection.query("SELECT * FROM bookslot_account_audit_page_v1($1,$2,10,NULL,NULL)", [
              second,
              secondSession,
            ]),
          first,
          firstReaderSession,
        ),
        (error) => error.code === "42501",
      );
      for (const sql of [
        "INSERT INTO account_audit_events(user_id,action) VALUES($1,'account.created')",
        "UPDATE account_audit_events SET summary='{}'::jsonb WHERE user_id=$1",
        "DELETE FROM account_audit_events WHERE user_id=$1",
      ])
        await assert.rejects(
          inTenantTransaction(
            runtime,
            "account-audit",
            (connection) => connection.query(sql, [first]),
            first,
          ),
          (error) => error.code === "42501",
        );
      const ownRows = await inTenantTransaction(
        runtime,
        "account-audit",
        (connection) =>
          connection.query("SELECT * FROM bookslot_account_audit_page_v1($1,$2,100,NULL,NULL)", [
            second,
            secondSession,
          ]),
        second,
        secondSession,
      );
      assert.equal(ownRows.rows.length, 2);
      assert.ok(
        ownRows.rows.every(
          (event) =>
            event.action === "account.created" || event.action === "account.session.created",
        ),
      );
      await owner.query(
        "UPDATE session SET \"expiresAt\"=clock_timestamp()-interval '1 minute' WHERE id=$1",
        [secondSession],
      );
      await assert.rejects(
        inTenantTransaction(
          runtime,
          "account-audit",
          (connection) =>
            connection.query("SELECT * FROM bookslot_account_audit_page_v1($1,$2,10,NULL,NULL)", [
              second,
              secondSession,
            ]),
          second,
          secondSession,
        ),
        (error) => error.code === "42501",
      );
    } finally {
      await runtime.end();
      await owner.query(
        "DELETE FROM account_deletion_events WHERE request_id IN (SELECT id FROM account_deletion_requests WHERE user_id IN ($1,$2))",
        [first, second],
      );
      await owner.query("DELETE FROM account_deletion_requests WHERE user_id IN ($1,$2)", [
        first,
        second,
      ]);
      await owner.query('DELETE FROM "user" WHERE id IN ($1,$2)', [first, second]);
      await owner.end();
    }
  },
);
