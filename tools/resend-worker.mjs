import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Pool } from "pg";
import { databaseConnection } from "../src/server/db-tls.ts";
import { configuredAuthMailCodec } from "../src/server/auth-mail-configuration.ts";
import { inMailTransaction } from "../src/server/auth-mail.ts";
import { processAuthMailBatch, expireAuthMailContent } from "../src/server/auth-mail-worker.ts";
import {
  createResendProvider,
  parseEvent,
  saveEvent,
  reconcileEvents,
} from "./resend-provider.mjs";
import { isAccountEmail } from "../src/server/account-email.ts";
const env = process.env;
const codec = configuredAuthMailCodec(env, env.BETTER_AUTH_URL);
const secret = env.RESEND_WEBHOOK_SECRET;
const approved = env.BOOKSLOT_MAIL_RECIPIENTS?.split(",").map((x) => x.trim().toLowerCase());
const live = env.BOOKSLOT_INTAKE === "production";
if (
  !codec ||
  !env.BETTER_AUTH_URL.startsWith("https://") ||
  !/^whsec_[a-zA-Z0-9+/=]{24,}$/.test(secret || "") ||
  env.BOOKSLOT_MAIL_MODE !== "resend" ||
  (!live && (!approved?.length || approved.some((x) => !isAccountEmail(x)))) ||
  env.BOOKSLOT_MAIL_CANARY !== "enabled"
)
  throw Error("Worker configuration incomplete");
const provider = createResendProvider(env.RESEND_API_KEY);
const pool = new Pool({
  ...databaseConnection(env.AUTH_MAIL_WORKER_DATABASE_URL),
  max: 5,
  connectionTimeoutMillis: 4000,
  statement_timeout: 10000,
});
pool.on("error", () => console.error("mail.pool.error"));
let stopping = false;
const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (req, res) => {
  const finish = (status) => {
    res.writeHead(status, { "cache-control": "no-store" });
    res.end();
  };
  if (req.method !== "POST" || req.url !== "/webhooks/resend") return finish(404);
  let event;
  try {
    const parts = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 65536) return finish(413);
      parts.push(chunk);
    }
    event = parseEvent(secret, Buffer.concat(parts), req.headers);
  } catch {
    return finish(400);
  }
  try {
    await saveEvent(pool, event);
    finish(204);
  } catch {
    finish(503);
  }
});
const allowed = (
  await pool.query(`SELECT bookslot_mail_is_worker() AND NOT bookslot_mail_is_enqueue() AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
 AND NOT has_table_privilege(current_user,'"user"','SELECT') AND NOT has_table_privilege(current_user,'appointments','SELECT')
 AND NOT EXISTS(SELECT FROM pg_tables WHERE schemaname='public' AND tableowner=current_user) AS ok FROM pg_roles WHERE rolname=current_user`)
).rows[0]?.ok;
if (!allowed) throw Error("Restricted mail worker required");
await new Promise((resolve, reject) =>
  server.once("error", reject).listen(Number(env.PORT || 8080), env.HOST || "127.0.0.1", resolve),
);
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => {
    stopping = true;
  });
const health = async (ok) => {
  const result = await pool.query(
    "UPDATE bookslot_mail_health SET seen=CASE WHEN $1 THEN now() ELSE NULL END WHERE singleton",
    [ok],
  );
  if (result.rowCount !== 1) throw Error("Missing singleton");
};
let provedUntil = 0,
  nextProbe = 0,
  reference;
async function checkDelivery() {
  if (Date.now() < provedUntil) return true;
  if (Date.now() >= nextProbe) {
    nextProbe = Date.now() + 60000;
    const day = new Date().toISOString().slice(0, 10);
    const key = createHash("sha256")
      .update("bookslot-mail-check/" + env.BETTER_AUTH_URL + "/" + day)
      .digest("hex");
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(6000),
      headers: {
        Authorization: "Bearer " + env.RESEND_API_KEY,
        "Content-Type": "application/json",
        "Idempotency-Key": key,
      },
      body: JSON.stringify({
        from: "Bookslot <auth@mail.bookslot.me>",
        to: ["delivered@resend.dev"],
        subject: "Bookslot delivery check",
        text: "Automated Bookslot transport check. No action required.",
      }),
    });
    if (!response.ok) throw Error("Provider unavailable");
    const { id } = await response.json();
    if (!id) throw Error("Missing provider reference");
    reference = createHash("sha256").update(id).digest("hex");
  }
  if (!reference) return false;
  const result = await inMailTransaction(pool, "worker", (c) =>
    c.query(
      "SELECT 1 FROM bookslot_mail_events WHERE reference_hash=$1 AND outcome='delivered' AND received_at>now()-interval '24 hours'",
      [reference],
    ),
  );
  if (result.rowCount === 1) {
    provedUntil = Date.now() + 3600000;
    return true;
  }
  return false;
}
try {
  await health(false);
  while (!stopping) {
    try {
      await reconcileEvents(pool);
      if (!(await checkDelivery())) {
        await health(false);
        await sleep(5000);
        continue;
      }
      await expireAuthMailContent(pool);
      const counts = await processAuthMailBatch(pool, codec, provider, {
        approvedRecipients: live ? "production" : approved,
        batchSize: 4,
        timeoutMs: 8000,
      });
      if (counts.failed || counts.unknown || counts.retry) {
        provedUntil = 0;
        reference = undefined;
        nextProbe = 0;
        throw Error("Delivery degraded");
      }
      if (!stopping) await health(true);
    } catch {
      await health(false).catch(() => {});
      console.error("mail.worker.unavailable");
      await sleep(10000);
    }
    if (!stopping) await sleep(5000);
  }
} finally {
  server.close();
  await health(false).catch(() => {});
  await pool.end();
}
