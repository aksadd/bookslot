import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { AuthMailCodec, AuthMailUnavailable, authMailQueue } from "../src/server/auth-mail.ts";
import { processAuthMailBatch, expireAuthMailContent } from "../src/server/auth-mail-worker.ts";
import { configuredAuthMailCodec } from "../src/server/auth-mail-configuration.ts";
import { dispatchAuthSecurityEvents } from "../src/server/auth-security-dispatcher.ts";

const origin = "https://bookslot.example",
  recipient = "auth-mail@example.test",
  token = "T".repeat(43);
const mail = {
  kind: "verification",
  to: recipient,
  url: origin + "/settings?section=account#verify=" + token,
};
const key = randomBytes(32),
  tagKey = randomBytes(32);
const codec = () =>
  new AuthMailCodec({ origin, currentKeyId: "test-v1", keys: new Map([["test-v1", key]]), tagKey });
function scriptedPool(handler) {
  const statements = [];
  return {
    statements,
    async connect() {
      return {
        async query(sql, values = []) {
          statements.push({ sql, values });
          return handler(sql, values) ?? { rows: [] };
        },
        release() {},
      };
    },
  };
}
test("mail configuration fails closed on missing/partial keys and never serializes injected key material", () => {
  assert.equal(configuredAuthMailCodec({}, origin), null);
  for (const configuration of [
    { AUTH_MAIL_CURRENT_KEY_ID: "v1" },
    {
      AUTH_MAIL_KEYS_JSON: "not-json",
      AUTH_MAIL_CURRENT_KEY_ID: "v1",
      AUTH_MAIL_TAG_KEY: tagKey.toString("hex"),
    },
    {
      AUTH_MAIL_KEYS_JSON: JSON.stringify({ v1: "short" }),
      AUTH_MAIL_CURRENT_KEY_ID: "v1",
      AUTH_MAIL_TAG_KEY: tagKey.toString("hex"),
    },
  ])
    assert.throws(() => configuredAuthMailCodec(configuration, origin), AuthMailUnavailable);
  const configured = configuredAuthMailCodec(
    {
      AUTH_MAIL_KEYS_JSON: JSON.stringify({ v1: key.toString("hex") }),
      AUTH_MAIL_CURRENT_KEY_ID: "v1",
      AUTH_MAIL_TAG_KEY: tagKey.toString("hex"),
    },
    origin,
  );
  assert.deepEqual(configured.open(configured.seal(mail)), mail);
  assert.equal(JSON.stringify(configured), "{}");
});
test("auth mail codec preserves functional roundtrip and key rotation; DB envelope carries no plaintext address or token", () => {
  const c = codec(),
    sealed = c.seal(mail);
  assert.deepEqual(c.open(sealed), mail);
  assert.equal(JSON.stringify(c), "{}", "Codec instances must not serialize injected secrets");
  assert.ok(!sealed.ciphertext.includes(Buffer.from(recipient)));
  assert.ok(!sealed.ciphertext.includes(Buffer.from(token)));
  const rotated = new AuthMailCodec({
    origin,
    currentKeyId: "test-v2",
    keys: new Map([
      ["test-v1", key],
      ["test-v2", randomBytes(32)],
    ]),
    tagKey,
  });
  assert.deepEqual(rotated.open(sealed), mail);
  assert.throws(() => c.open({ ...sealed, id: randomUUID() }), AuthMailUnavailable);
  assert.throws(() => c.open({ ...sealed, kind: "recovery" }), AuthMailUnavailable);
  const altered = Buffer.from(sealed.ciphertext);
  altered[0] ^= 1;
  assert.throws(() => c.open({ ...sealed, ciphertext: altered }), AuthMailUnavailable);
  const unknown = new AuthMailCodec({
    origin,
    currentKeyId: "other",
    keys: new Map([["other", randomBytes(32)]]),
    tagKey,
  });
  assert.throws(() => unknown.open(sealed), AuthMailUnavailable);
});
test("auth mail rejects untrusted origins, unexpected fields and non-canonical addresses before persistence", () => {
  const c = codec();
  for (const message of [
    { ...mail, to: " Auth-Mail@example.test " },
    { ...mail, to: "first@example.test,second@example.test" },
    { ...mail, to: "first@example.test\r\nBcc:second@example.test" },
    { ...mail, url: "https://untrusted.example/settings?section=account#verify=" + token },
    { ...mail, url: origin + "/settings?section=account&recipient=private#verify=" + token },
    { ...mail, notes: "Internal note" },
    { kind: "password-changed", to: recipient, url: mail.url, eventId: randomUUID() },
    { kind: "password-changed", to: recipient },
  ])
    assert.throws(() => c.seal(message), AuthMailUnavailable);
  const notice = { kind: "password-changed", to: recipient, eventId: randomUUID() };
  assert.deepEqual(c.open(c.seal(notice)), notice);
});
test("workspace invitation mail accepts one workspace query and a fragment-only invitation token", () => {
  const c = codec();
  const workspaceId = randomUUID();
  const invitation = {
    kind: "invitation",
    to: recipient,
    url: `${origin}/settings?section=account&workspace=${workspaceId}#invite=${token}`,
  };
  assert.deepEqual(c.open(c.seal(invitation)), invitation);
  for (const url of [
    `${origin}/settings?section=account#invite=${token}`,
    `${origin}/settings?section=account&workspace=${workspaceId}&email=${recipient}#invite=${token}`,
    `${origin}/settings?section=account&workspace=${workspaceId}#invite=${token}&extra=1`,
  ])
    assert.throws(() => c.seal({ ...invitation, url }), AuthMailUnavailable);
});
test("queue is unavailable for account activation, scopes transactions and never passes raw contact or token into SQL", async () => {
  const pool = scriptedPool((sql) =>
      /RETURNING used/.test(sql) ? { rows: [{ used: 1 }] } : undefined,
    ),
    queue = authMailQueue(pool, codec());
  assert.equal(queue.ready, false);
  await queue.enqueue(mail);
  assert.ok(
    pool.statements.some(
      (statement) =>
        statement.sql.includes("bookslot.mail_role") && statement.values[0] === "enqueue",
    ),
  );
  assert.ok(
    pool.statements.some((statement) => statement.sql.startsWith("INSERT INTO auth_mail_jobs")),
  );
  assert.equal(pool.statements.at(-1).sql, "COMMIT");
  const captured = JSON.stringify(pool.statements);
  assert.ok(!captured.includes(recipient));
  assert.ok(!captured.includes(token));
});
test("duplicate enqueue does not spend quota and quota refusal rolls back before creating a mail job", async () => {
  const duplicate = scriptedPool((sql) =>
    sql.startsWith("SELECT id FROM auth_mail_jobs") ? { rows: [{ id: randomUUID() }] } : undefined,
  );
  await authMailQueue(duplicate, codec()).enqueue(mail);
  assert.ok(
    !duplicate.statements.some((statement) => statement.sql.startsWith("UPDATE auth_mail_budgets")),
  );
  const full = scriptedPool(() => undefined);
  await assert.rejects(authMailQueue(full, codec()).enqueue(mail), AuthMailUnavailable);
  assert.equal(full.statements.at(-1).sql, "ROLLBACK");
  assert.ok(
    !full.statements.some((statement) => statement.sql.startsWith("INSERT INTO auth_mail_jobs")),
  );
  const failed = scriptedPool((sql) => {
    if (sql.startsWith("INSERT INTO auth_mail_jobs")) throw Error("Controlled enqueue failure");
    if (/RETURNING used/.test(sql)) return { rows: [{ used: 1 }] };
  });
  await assert.rejects(authMailQueue(failed, codec()).enqueue(mail), /Controlled enqueue failure/);
  assert.equal(failed.statements.at(-1).sql, "ROLLBACK");
});
test("security-event dispatch acknowledges only an atomically queued job and keeps quota/DB failures retryable", async () => {
  const now = Date.now(),
    event = { id: randomUUID(), email: recipient, occurred_at: new Date(now), attempts: 0 };
  for (const mode of ["success", "quota", "database"]) {
    let connects = 0;
    const pool = scriptedPool((sql) => {
      if (sql.startsWith("SELECT e.id")) return { rows: [event] };
      if (mode === "database" && sql.startsWith("INSERT INTO auth_mail_jobs"))
        throw Error("Controlled transactional insert failure");
      if (/RETURNING used/.test(sql)) return { rows: mode === "quota" ? [] : [{ used: 1 }] };
    });
    const original = pool.connect;
    pool.connect = async () => {
      connects++;
      return original();
    };
    const result = await dispatchAuthSecurityEvents(pool, codec(), {
      batchSize: 1,
      clock: () => now,
    });
    assert.equal(connects, 1);
    assert.equal(pool.statements.at(-1).sql, "COMMIT");
    if (mode === "success") {
      assert.equal(result.queued, 1);
      assert.ok(
        pool.statements.some((statement) => statement.sql.startsWith("INSERT INTO auth_mail_jobs")),
      );
    } else {
      assert.equal(result.queued, 0);
      assert.equal(result.deferred, 1);
      assert.ok(
        pool.statements.some(
          (statement) => statement.sql === "ROLLBACK TO SAVEPOINT auth_notice_enqueue",
        ),
      );
      const update = pool.statements.find((statement) =>
        statement.sql.startsWith("UPDATE auth_security_events SET state=$2"),
      );
      assert.equal(update.values[1], "pending");
      assert.equal(update.values[4], mode === "quota" ? "global-quota" : "database");
    }
  }
});
function workerFixture({ attempts = 1, stale = false, recipientTag, cleanup = 0 } = {}) {
  const c = codec(),
    sealed = c.seal(mail),
    job = {
      ...sealed,
      attempts,
      recipient_tag: recipientTag || c.tag("recipient:" + recipient),
      expires_at: new Date(Date.now() + 3600000),
      lease_token: randomUUID(),
    };
  const pool = scriptedPool((sql, values) => {
    if (sql.startsWith("WITH expired"))
      return { rows: Array.from({ length: cleanup }, () => ({ id: randomUUID() })) };
    if (sql.startsWith("WITH pending")) return { rows: [{ ...job, lease_token: values[2] }] };
    if (sql.startsWith("SELECT id FROM auth_mail_jobs WHERE id=$1"))
      return { rows: [{ id: job.id }] };
    if (sql.startsWith("UPDATE auth_mail_jobs SET state=$3"))
      return { rows: stale ? [] : [{ id: job.id }] };
  });
  return { pool, c, job };
}
const provider = (send, reconcile = async () => ({ status: "unknown" })) => ({
  ready: true,
  supportsIdempotency: true,
  send,
  reconcile,
});
test("worker reports accepted separately from delivered and erases content only after a guarded terminal acknowledgement", async () => {
  const { pool, c, job } = workerFixture({ cleanup: 2 });
  let calls = 0;
  const counts = await processAuthMailBatch(
    pool,
    c,
    provider(async (message, input) => {
      calls++;
      assert.deepEqual(message, mail);
      assert.equal(input.idempotencyKey, job.id);
      assert.equal(pool.statements.at(-1).sql, "COMMIT");
      return { status: "accepted", reference: "provider-reference" };
    }),
    { approvedRecipients: [recipient] },
  );
  assert.equal(calls, 1);
  assert.equal(counts.accepted, 1);
  assert.equal(counts.delivered, 0);
  assert.equal(counts.expired, 2);
  const ack = pool.statements.find((statement) =>
    statement.sql.startsWith("UPDATE auth_mail_jobs SET state=$3"),
  );
  assert.equal(ack.values[7], true);
  assert.match(ack.values[6], /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(pool.statements).includes("provider-reference"));
});
test("worker never resends unknown outcomes until reconciliation confirms absence; original job ID is reused", async () => {
  for (const reconciliation of ["unknown", "accepted", "absent"]) {
    const { pool, c, job } = workerFixture({ attempts: 2 });
    let sends = 0,
      checks = 0;
    const counts = await processAuthMailBatch(
      pool,
      c,
      provider(
        async (_message, input) => {
          sends++;
          assert.equal(input.idempotencyKey, job.id);
          return { status: "delivered" };
        },
        async (input) => {
          checks++;
          assert.equal(input.idempotencyKey, job.id);
          return { status: reconciliation };
        },
      ),
      { approvedRecipients: [recipient] },
    );
    assert.equal(checks, 1);
    assert.equal(sends, reconciliation === "absent" ? 1 : 0);
    assert.equal(counts[reconciliation === "absent" ? "delivered" : reconciliation], 1);
  }
});
test("worker timeout remains unknown, stale leases cannot acknowledge, and mismatched/unauthorized recipients never reach provider", async () => {
  const timeout = workerFixture();
  let signal;
  const unknown = await processAuthMailBatch(
    timeout.pool,
    timeout.c,
    provider(async (_message, input) => {
      signal = input.signal;
      return new Promise(() => {});
    }),
    { approvedRecipients: [recipient], timeoutMs: 5 },
  );
  assert.equal(unknown.unknown, 1);
  assert.equal(signal.aborted, true);
  const stale = workerFixture({ stale: true });
  const staleCounts = await processAuthMailBatch(
    stale.pool,
    stale.c,
    provider(async () => ({ status: "accepted" })),
    { approvedRecipients: [recipient] },
  );
  assert.equal(staleCounts.stale, 1);
  assert.equal(staleCounts.accepted, 0);
  for (const fixture of [workerFixture({ recipientTag: "f".repeat(64) }), workerFixture()]) {
    const denied = await processAuthMailBatch(
      fixture.pool,
      fixture.c,
      provider(async () => assert.fail("Unapproved or mismatched mail reached provider")),
      {
        approvedRecipients:
          fixture.job.recipient_tag === "f".repeat(64) ? [recipient] : ["other@example.test"],
      },
    );
    assert.equal(denied.failed, 1);
  }
});
test("permanent bounce suppresses future mail and a known transient refusal has bounded retries", async () => {
  const bounce = workerFixture();
  const bounced = await processAuthMailBatch(
    bounce.pool,
    bounce.c,
    provider(async () => ({ status: "permanent", reason: "bounce" })),
    { approvedRecipients: [recipient] },
  );
  assert.equal(bounced.bounced, 1);
  assert.ok(
    bounce.pool.statements.some((statement) =>
      statement.sql.startsWith("INSERT INTO auth_mail_suppressions"),
    ),
  );
  const retry = workerFixture({ attempts: 5 });
  const failed = await processAuthMailBatch(
    retry.pool,
    retry.c,
    provider(
      async () => ({ status: "retryable" }),
      async () => ({ status: "absent" }),
    ),
    { approvedRecipients: [recipient] },
  );
  assert.equal(failed.failed, 1);
  assert.equal(failed.retry, 0);
  const never = scriptedPool(() => assert.fail("Unconfigured worker reached database"));
  await assert.rejects(
    processAuthMailBatch(
      never,
      codec(),
      provider(async () => ({ status: "accepted" })),
      { approvedRecipients: [] },
    ),
    AuthMailUnavailable,
  );
});
test("expiry maintenance is bounded, preserves known delivery outcomes and never invokes decryption or a provider", async () => {
  const pool = scriptedPool((sql) =>
    sql.startsWith("WITH expired")
      ? { rows: [{ id: randomUUID() }, { id: randomUUID() }] }
      : undefined,
  );
  assert.deepEqual(await expireAuthMailContent(pool, Date.now(), 10), { cleared: 2 });
  const query = pool.statements.find((statement) => statement.sql.startsWith("WITH expired"));
  assert.equal(query.values[1], 10);
  assert.ok(query.sql.includes("THEN state ELSE 'expired'"));
  assert.equal(pool.statements.at(-1).sql, "COMMIT");
  await assert.rejects(expireAuthMailContent(pool, Date.now(), 101), AuthMailUnavailable);
});
