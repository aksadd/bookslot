import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { Pool } from "pg";
import { Webhook } from "standardwebhooks";
import {
  createResendProvider,
  parseEvent,
  saveEvent,
  reconcileEvents,
} from "../tools/resend-provider.mjs";
import { AuthMailCodec, authMailQueue, inMailTransaction } from "../src/server/auth-mail.ts";
import { processAuthMailBatch } from "../src/server/auth-mail-worker.ts";
const secret = "whsec_" + randomBytes(32).toString("base64"),
  signer = new Webhook(secret),
  ref = randomUUID();
function signed(type, date = new Date()) {
  const id = randomUUID(),
    raw = Buffer.from(JSON.stringify({ type, data: { email_id: ref } }));
  return [
    secret,
    raw,
    {
      "svix-id": id,
      "svix-timestamp": String(Math.floor(date.getTime() / 1000)),
      "svix-signature": signer.sign(id, date, raw),
    },
  ];
}
test("Resend accepts only fresh signed raw payloads", () => {
  const args = signed("email.delivered");
  assert.equal(parseEvent(...args)[2], "delivered");
  assert.throws(() => parseEvent(...signed("email.delivered", new Date(Date.now() - 600000))));
  args[1] = Buffer.concat([args[1], Buffer.from(" ")]);
  assert.throws(() => parseEvent(...args));
});
test("Resend maps ambiguous outcomes conservatively and keeps retry bytes stable", async () => {
  const attempts = [],
    key = randomUUID(),
    provider = createResendProvider("re_" + randomUUID(), async (url, opts) => {
      attempts.push(opts);
      return new Response("{}", { status: [429, 503, 422, 200][attempts.length - 1] });
    });
  for (const status of ["retryable", "unknown", "permanent", "unknown"])
    assert.equal(
      (
        await provider.send(
          { kind: "password-changed", to: "test@example.test" },
          { idempotencyKey: key },
        )
      ).status,
      status,
    );
  assert.equal(new Set(attempts.map((x) => x.body)).size, 1);
  assert.ok(attempts.every((x) => x.headers["Idempotency-Key"] === key));
});
test(
  "Postgres: early and duplicate events, complaint precedence, suppression, heartbeat isolation",
  { skip: !process.env.DATABASE_TEST_URL },
  async () => {
    const runtime = new URL(process.env.DATABASE_TEST_URL),
      worker = new URL(process.env.BOOKSLOT_TEST_MAIL_WORKER_URL);
    assert.equal(runtime.host, worker.host);
    assert.match(runtime.hostname, /^(localhost|127\.0\.0\.1)$/);
    assert.equal(worker.pathname, runtime.pathname);
    assert.match(runtime.pathname, /^\/bookslot_disposable_[a-f0-9]+_test$/);
    const web = new Pool({ connectionString: runtime.href }),
      mail = new Pool({ connectionString: worker.href });
    const to = randomUUID() + "@example.test",
      codec = new AuthMailCodec({
        origin: "https://bookslot.example",
        currentKeyId: "t",
        keys: new Map([["t", randomBytes(32)]]),
        tagKey: randomBytes(32),
      });
    try {
      await assert.rejects(web.query("UPDATE bookslot_mail_health SET seen=NULL"), {
        code: "42501",
      });
      await assert.rejects(web.query("SELECT * FROM bookslot_mail_events"), { code: "42501" });
      assert.equal(
        (await mail.query("UPDATE bookslot_mail_health SET seen=NULL WHERE singleton")).rowCount,
        1,
      );
      assert.equal(
        (await web.query("SELECT seen FROM bookslot_mail_health WHERE singleton")).rows[0].seen,
        null,
      );
      const early = parseEvent(...signed("email.delivered"));
      await saveEvent(mail, early);
      await saveEvent(mail, early);
      assert.equal(await reconcileEvents(mail), 0);
      await authMailQueue(web, codec).enqueue({
        kind: "verification",
        to,
        url:
          "https://bookslot.example/settings?section=account#verify=" +
          randomBytes(32).toString("base64url"),
      });
      const provider = createResendProvider("re_" + randomUUID(), async () =>
        Response.json({ id: ref }),
      );
      assert.equal(
        (await processAuthMailBatch(mail, codec, provider, { approvedRecipients: [to] })).accepted,
        1,
      );
      assert.equal(await reconcileEvents(mail), 1);
      const state = async () =>
        inMailTransaction(
          mail,
          "worker",
          async (c) =>
            (
              await c.query("SELECT state FROM auth_mail_jobs WHERE recipient_tag=$1", [
                codec.tag("recipient:" + to),
              ])
            ).rows[0].state,
        );
      assert.equal(await state(), "delivered");
      await saveEvent(mail, parseEvent(...signed("email.complained")));
      await reconcileEvents(mail);
      await saveEvent(mail, parseEvent(...signed("email.delivered")));
      await reconcileEvents(mail);
      assert.equal(await state(), "bounced");
      await assert.rejects(
        authMailQueue(web, codec).enqueue({ kind: "password-changed", to, eventId: randomUUID() }),
        { reason: "suppressed" },
      );
    } finally {
      await Promise.all([web.end(), mail.end()]);
    }
  },
);
