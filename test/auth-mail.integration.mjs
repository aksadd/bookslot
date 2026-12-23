import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrateTestDatabase } from "../tools/migrate-test-database.mjs";
import {
  AuthMailCodec,
  AuthMailUnavailable,
  authMailQueue,
  inMailTransaction,
} from "../src/server/auth-mail.ts";
import { processAuthMailBatch } from "../src/server/auth-mail-worker.ts";
import { dispatchAuthSecurityEvents } from "../src/server/auth-security-dispatcher.ts";

try {
  process.loadEnvFile(".env.test-mail.local");
} catch (error) {
  if (error.code !== "ENOENT") throw Error("Unable to load local mail test configuration");
}
test(
  "auth mail: actual PostgreSQL quotas, dedupe, isolated worker privileges and lease reconciliation",
  { skip: !process.env.DATABASE_TEST_MIGRATOR_URL && "Disposable DB roles required" },
  async (t) => {
    await migrateTestDatabase();
    assert.ok(
      process.env.BOOKSLOT_TEST_MAIL_WORKER_URL,
      "Configure the dedicated worker with npm run db:test:mail-worker",
    );
    const workerUrl = new URL(process.env.BOOKSLOT_TEST_MAIL_WORKER_URL),
      runtimeUrl = new URL(process.env.DATABASE_TEST_URL);
    assert.equal(workerUrl.host, runtimeUrl.host);
    assert.equal(workerUrl.pathname, runtimeUrl.pathname);
    assert.match(workerUrl.username, /^bookslot_mail_[a-f0-9]+$/);
    assert.notEqual(workerUrl.username, runtimeUrl.username);
    const owner = new Pool({ connectionString: process.env.DATABASE_TEST_MIGRATOR_URL, max: 2 }),
      runtime = new Pool({ connectionString: runtimeUrl.toString(), max: 4 }),
      worker = new Pool({ connectionString: workerUrl.toString(), max: 4 });
    const recipient = `mail-${randomUUID()}@example.test`,
      codec = new AuthMailCodec({
        origin: "https://bookslot.example",
        currentKeyId: "synthetic-v1",
        keys: new Map([["synthetic-v1", randomBytes(32)]]),
        tagKey: randomBytes(32),
      }),
      tag = codec.tag("recipient:" + recipient),
      days = new Set();
    const random = randomBytes(4);
    let now = Date.UTC(
      2100 + (random.readUInt16BE(0) % 500),
      random[2] % 12,
      1 + (random[3] % 25),
      12,
    );
    const day = () => {
      const date = new Date(now);
      date.setUTCHours(0, 0, 0, 0);
      return date.toISOString();
    };
    const message = (kind, token = randomBytes(32).toString("base64url")) =>
      kind === "password-changed"
        ? { kind, to: recipient, eventId: randomUUID() }
        : {
            kind,
            to: recipient,
            url:
              "https://bookslot.example/settings?section=account#" +
              (kind === "verification" ? "verify" : "reset") +
              "=" +
              token,
          };
    const queue = (limit) => authMailQueue(runtime, codec, { dailyLimit: limit, clock: () => now });
    const enqueue = async (value, limit = 100) => {
      days.add(day());
      await queue(limit).enqueue(value);
    };
    const policy = { approvedRecipients: [recipient], clock: () => now, batchSize: 1 };
    const provider = (send, reconcile = async () => ({ status: "unknown" })) => ({
      ready: true,
      supportsIdempotency: true,
      send,
      reconcile,
    });
    const securityUser = randomUUID();
    try {
      // Own a synthetic future quota day; never reset an existing/global operational bucket.
      for (
        let attempts = 0;
        (
          await owner.query(
            "SELECT 1 FROM auth_mail_budgets WHERE key='global' AND bucket>=$1 AND bucket<$1::timestamptz+interval '6 days'",
            [day()],
          )
        ).rows.length;
        attempts++
      ) {
        assert.ok(attempts < 30, "Unable to reserve a fresh synthetic mail-quota day");
        now += 86400000;
      }
      await t.test(
        "ten retries create one encrypted job and quota; exhausted quotas roll back atomically",
        async () => {
          const first = message("verification");
          await Promise.all(Array.from({ length: 10 }, () => enqueue(first, 2)));
          const records = (
            await owner.query("SELECT * FROM auth_mail_jobs WHERE recipient_tag=$1", [tag])
          ).rows;
          assert.equal(records.length, 1);
          assert.deepEqual(codec.open(records[0]), first);
          assert.ok(!records[0].ciphertext.includes(Buffer.from(recipient)));
          assert.equal(
            (
              await owner.query(
                "SELECT used FROM auth_mail_budgets WHERE key='global' AND bucket=$1",
                [day()],
              )
            ).rows[0].used,
            1,
          );
          await enqueue(message("recovery"), 2);
          await assert.rejects(enqueue(message("password-changed"), 2), AuthMailUnavailable);
          assert.equal(
            (
              await owner.query(
                "SELECT count(*)::int AS n FROM auth_mail_jobs WHERE recipient_tag=$1",
                [tag],
              )
            ).rows[0].n,
            2,
          );
          assert.equal(
            (
              await owner.query(
                "SELECT used FROM auth_mail_budgets WHERE key='global' AND bucket=$1",
                [day()],
              )
            ).rows[0].used,
            2,
          );
        },
      );
      await t.test(
        "runtime cannot read encrypted content or forge worker state; worker cannot read auth/tenant data",
        async () => {
          const role = (
            await worker.query(
              "SELECT rolsuper,rolbypassrls,rolcreatedb,rolcreaterole FROM pg_roles WHERE rolname=current_user",
            )
          ).rows[0];
          assert.deepEqual(role, {
            rolsuper: false,
            rolbypassrls: false,
            rolcreatedb: false,
            rolcreaterole: false,
          });
          assert.equal(
            (
              await worker.query(
                "SELECT count(*)::int AS n FROM pg_tables WHERE tableowner=current_user",
              )
            ).rows[0].n,
            0,
          );
          for (const table of [
            '"user"',
            "session",
            "appointments",
            "operation_receipts",
            "auth_mail_budgets",
            "auth_security_events",
          ])
            await assert.rejects(
              worker.query(`SELECT * FROM ${table}`),
              (error) => error.code === "42501",
            );
          await assert.rejects(
            inMailTransaction(runtime, "enqueue", (c) =>
              c.query("SELECT ciphertext FROM auth_mail_jobs"),
            ),
            (error) => error.code === "42501",
          );
          await assert.rejects(
            runtime.query("SET ROLE bookslot_mail_worker"),
            (error) => error.code === "42501",
          );
          await inMailTransaction(runtime, "worker", async (c) => {
            assert.equal((await c.query("SELECT id FROM auth_mail_jobs")).rows.length, 0);
            assert.equal(
              (
                await c.query("UPDATE auth_mail_jobs SET state='accepted' WHERE recipient_tag=$1", [
                  tag,
                ])
              ).rowCount,
              0,
            );
          });
          await assert.rejects(
            inMailTransaction(runtime, "enqueue", (c) =>
              c.query("UPDATE auth_mail_jobs SET state='accepted' WHERE recipient_tag=$1", [tag]),
            ),
            (error) => error.code === "42501",
          );
          assert.equal((await runtime.query("SELECT id FROM auth_mail_jobs")).rows.length, 0);
          assert.equal((await worker.query("SELECT id FROM auth_mail_jobs")).rows.length, 0);
        },
      );
      await t.test(
        "concurrent restricted workers claim each job once and never equate accepted with delivered",
        async () => {
          let sends = 0;
          const seen = new Set(),
            p = provider(async (_mail, input) => {
              sends++;
              assert.ok(!seen.has(input.idempotencyKey));
              seen.add(input.idempotencyKey);
              await new Promise((resolve) => setTimeout(resolve, 5));
              return { status: "accepted", reference: "synthetic-" + input.idempotencyKey };
            });
          const outcomes = await Promise.all(
            Array.from({ length: 8 }, () => processAuthMailBatch(worker, codec, p, policy)),
          );
          assert.equal(sends, 2);
          assert.equal(
            outcomes.reduce((sum, item) => sum + item.accepted, 0),
            2,
          );
          assert.equal(
            outcomes.reduce((sum, item) => sum + item.delivered, 0),
            0,
          );
          const records = (
            await owner.query(
              "SELECT state,ciphertext,lease_token FROM auth_mail_jobs WHERE recipient_tag=$1",
              [tag],
            )
          ).rows;
          assert.ok(
            records.every(
              (row) =>
                row.state === "accepted" && row.ciphertext === null && row.lease_token === null,
            ),
          );
        },
      );
      await t.test(
        "unknown outcomes reconcile without resending; an expired lease cannot acknowledge a newer claim",
        async () => {
          now += 86400000;
          await enqueue(message("verification"));
          let sends = 0,
            checks = 0;
          const p = provider(
            async () => {
              sends++;
              return { status: "unknown" };
            },
            async () => {
              checks++;
              return { status: checks === 1 ? "unknown" : "accepted" };
            },
          );
          assert.equal((await processAuthMailBatch(worker, codec, p, policy)).unknown, 1);
          now += 60000;
          assert.equal((await processAuthMailBatch(worker, codec, p, policy)).unknown, 1);
          now += 120000;
          assert.equal((await processAuthMailBatch(worker, codec, p, policy)).accepted, 1);
          assert.equal(sends, 1);
          assert.equal(checks, 2);
          await enqueue(message("recovery"));
          let release, startedResolve, timeout;
          const started = new Promise((resolve) => {
            startedResolve = resolve;
          });
          const slow = provider(
            async () => {
              sends++;
              startedResolve();
              return new Promise((resolve) => {
                release = () => resolve({ status: "accepted" });
              });
            },
            async () => ({ status: "accepted" }),
          );
          const first = processAuthMailBatch(worker, codec, slow, policy);
          try {
            await Promise.race([
              started,
              new Promise((_, reject) => {
                timeout = setTimeout(() => reject(Error("Synthetic provider did not start")), 3000);
              }),
            ]);
            clearTimeout(timeout);
            now += 121000;
            assert.equal((await processAuthMailBatch(worker, codec, slow, policy)).accepted, 1);
            release();
            assert.equal((await first).stale, 1);
            assert.equal(sends, 2);
          } finally {
            clearTimeout(timeout);
            release?.();
            await first;
          }
        },
      );
      await t.test(
        "credential rollback creates no security event; committed facts survive enqueue failure and dispatch exactly once",
        async () => {
          await owner.query(
            'INSERT INTO "user" (id,name,email,"emailVerified") VALUES ($1,\'Synthetic security notice user\',$2,true)',
            [securityUser, recipient],
          );
          await owner.query(
            'INSERT INTO account (id,"userId","accountId","providerId",password) VALUES ($1,$2,$2,\'credential\',\'synthetic-non-login-fixture\')',
            [randomUUID(), securityUser],
          );
          const c = await runtime.connect();
          try {
            await c.query("BEGIN");
            await c.query(
              "UPDATE account SET password='synthetic-rolled-back-fixture' WHERE \"userId\"=$1",
              [securityUser],
            );
            await c.query("ROLLBACK");
          } finally {
            c.release();
          }
          assert.equal(
            (
              await owner.query(
                "SELECT count(*)::int AS n FROM auth_security_events WHERE user_id=$1",
                [securityUser],
              )
            ).rows[0].n,
            0,
          );
          await runtime.query(
            "UPDATE account SET password='synthetic-committed-fixture' WHERE \"userId\"=$1",
            [securityUser],
          );
          // Align only this generated event with the controlled future mail clock.
          await owner.query("UPDATE auth_security_events SET occurred_at=$2 WHERE user_id=$1", [
            securityUser,
            new Date(now),
          ]);
          const broken = {
            async connect() {
              const connection = await runtime.connect();
              return {
                query(sql, values) {
                  return sql.startsWith("INSERT INTO auth_mail_jobs")
                    ? connection.query("SELECT 1/0")
                    : connection.query(sql, values);
                },
                release(error) {
                  connection.release(error);
                },
              };
            },
          };
          assert.equal(
            (
              await dispatchAuthSecurityEvents(broken, codec, {
                userId: securityUser,
                batchSize: 1,
                clock: () => now,
              })
            ).deferred,
            1,
          );
          assert.equal(
            (
              await owner.query(
                "SELECT used FROM auth_mail_budgets WHERE key='global' AND bucket=$1",
                [day()],
              )
            ).rows[0].used,
            2,
          );
          now += 61000;
          assert.equal(
            (
              await dispatchAuthSecurityEvents(runtime, codec, {
                userId: securityUser,
                batchSize: 1,
                dailyLimit: 2,
                clock: () => now,
              })
            ).deferred,
            1,
          );
          const pending = (
            await owner.query(
              "SELECT state,last_error_code,next_attempt_at FROM auth_security_events WHERE user_id=$1",
              [securityUser],
            )
          ).rows[0];
          assert.equal(pending.state, "pending");
          assert.equal(pending.last_error_code, "global-quota");
          now = pending.next_attempt_at.getTime() + 1;
          days.add(day());
          assert.equal(
            (
              await dispatchAuthSecurityEvents(runtime, codec, {
                userId: securityUser,
                batchSize: 1,
                clock: () => now,
              })
            ).queued,
            1,
          );
          assert.equal(
            (
              await dispatchAuthSecurityEvents(runtime, codec, {
                userId: securityUser,
                batchSize: 1,
                clock: () => now,
              })
            ).queued,
            0,
          );
          assert.equal(
            (
              await owner.query(
                "SELECT count(*)::int AS n FROM auth_mail_jobs WHERE recipient_tag=$1 AND kind='password-changed'",
                [tag],
              )
            ).rows[0].n,
            1,
          );
          assert.equal(
            (
              await processAuthMailBatch(
                worker,
                codec,
                provider(async () => ({ status: "accepted" })),
                policy,
              )
            ).accepted,
            1,
          );
        },
      );
      await t.test(
        "expired jobs clear content without send; permanent bounce suppresses further queueing",
        async () => {
          await enqueue(message("password-changed"));
          now += 48 * 3600000 + 1;
          const expired = await processAuthMailBatch(
            worker,
            codec,
            provider(async () => assert.fail("Expired message reached provider")),
            policy,
          );
          assert.equal(expired.expired, 1);
          assert.equal(expired.claimed, 0);
          await enqueue(message("verification"));
          const bounced = await processAuthMailBatch(
            worker,
            codec,
            provider(async () => ({ status: "permanent", reason: "bounce" })),
            policy,
          );
          assert.equal(bounced.bounced, 1);
          const count = (
            await owner.query(
              "SELECT count(*)::int AS n FROM auth_mail_jobs WHERE recipient_tag=$1",
              [tag],
            )
          ).rows[0].n;
          await assert.rejects(enqueue(message("password-changed")), AuthMailUnavailable);
          assert.equal(
            (
              await owner.query(
                "SELECT count(*)::int AS n FROM auth_mail_jobs WHERE recipient_tag=$1",
                [tag],
              )
            ).rows[0].n,
            count,
          );
        },
      );
    } finally {
      // Remove only this recipient's generated rows and its previously empty synthetic quota days.
      await owner.query("DELETE FROM auth_mail_jobs WHERE recipient_tag=$1", [tag]);
      await owner.query("DELETE FROM auth_mail_suppressions WHERE recipient_tag=$1", [tag]);
      await owner.query(
        "DELETE FROM auth_mail_budgets WHERE key=ANY($1::text[]) OR (key='global' AND bucket=ANY($2::timestamptz[]))",
        [["recipient:" + tag, "security:" + tag], [...days]],
      );
      await owner.query('DELETE FROM account WHERE "userId"=$1', [securityUser]);
      await owner.query('DELETE FROM "user" WHERE id=$1', [securityUser]);
      await worker.end();
      await runtime.end();
      await owner.end();
    }
  },
);
