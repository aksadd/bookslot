// Optional single staging inbox. The daily probe always goes to the synthetic sink.
import { isAccountEmail } from "../src/server/account-email.ts";
export function stagingRecipients(address) {
  const sink = "delivered@resend.dev";
  if (!address) return [sink];
  if (!isAccountEmail(address) || address !== address.trim().toLowerCase())
    throw Error("Invalid staging address");
  return [...new Set([sink, address])];
}
import { processBookingMail, reconcileBookingMail } from "./booking-mail.mjs";
import { Pool } from "pg";
import { createHash } from "node:crypto";
import { databaseConnection } from "../src/server/db-tls.ts";
import { configuredAuthMailCodec } from "../src/server/auth-mail-configuration.ts";
import { processAuthMailBatch, expireAuthMailContent } from "../src/server/auth-mail-worker.ts";
import { inMailTransaction } from "../src/server/auth-mail.ts";
import {
  createResendProvider,
  parseEvent,
  saveEvent,
  reconcileEvents,
} from "./resend-provider.mjs";
const env = process.env,
  hash = (v) => createHash("sha256").update(v).digest("hex");
let pool;
function db() {
  if (!pool) {
    const url = new URL(env.AUTH_MAIL_WORKER_DATABASE_URL);
    if (
      !url.username.startsWith("bookslot_mail_b001.") ||
      !url.hostname.endsWith(".pooler.supabase.com")
    )
      throw Error("Restricted staging pool required");
    pool = new Pool({
      ...databaseConnection(url.href),
      max: 2,
      connectionTimeoutMillis: 3000,
      statement_timeout: 4000,
      idleTimeoutMillis: 5000,
    });
    pool.on("error", () => console.error("worker.connection"));
  }
  return pool;
}
async function tick(database) {
  const allowed = (
    await database.query(
      `select bookslot_mail_is_worker() and not bookslot_mail_is_enqueue() and not rolsuper and not rolbypassrls and not rolcreatedb and not rolcreaterole and not has_table_privilege(current_user,'"user"','select') and not has_table_privilege(current_user,'appointments','select') as ok from pg_roles where rolname=current_user`,
    )
  ).rows[0]?.ok;
  if (!allowed) throw Error("Worker identity");
  await reconcileEvents(database);
  await expireAuthMailContent(database);
  if (
    !env.RESEND_API_KEY ||
    !env.RESEND_WEBHOOK_SECRET ||
    !env.BETTER_AUTH_URL ||
    env.BOOKSLOT_INTAKE !== "staging"
  )
    return false;
  const codec = configuredAuthMailCodec(env, env.BETTER_AUTH_URL);
  if (!codec) return false;
  const provider = createResendProvider(env.RESEND_API_KEY);
  // Stable bytes and key. Only one synthetic message per UTC day per staging origin.
  const day = new Date().toISOString().slice(0, 10);
  const key = hash("bookslot-mail-check/" + env.BETTER_AUTH_URL + "/" + day);
  let ref = (
    await database.query("SELECT reference_hash FROM bookslot_mail_probes WHERE id=$1", [key])
  ).rows[0]?.reference_hash;
  if (!ref) {
    const probe = await fetch("https://api.resend.com/emails", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(4000),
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
    if (!probe.ok) return false;
    const { id } = await probe.json();
    if (!id) return false;
    ref = hash(id);
    await database.query(
      "INSERT INTO bookslot_mail_probes(id,reference_hash) VALUES($1,$2) ON CONFLICT DO NOTHING",
      [key, ref],
    );
  }
  const check = await inMailTransaction(database, "worker", (c) =>
    c.query(
      "SELECT 1 FROM bookslot_mail_events WHERE reference_hash=$1 AND outcome='delivered' AND received_at>now()-interval '24 hours'",
      [ref],
    ),
  );
  if (!check.rowCount) return false;
  const counts = await processAuthMailBatch(database, codec, provider, {
    approvedRecipients: stagingRecipients(env.BOOKSLOT_STAGING_INBOX),
    batchSize: 3,
    timeoutMs: 5000,
  });
  if (env.BOOKSLOT_BOOKING_MAIL === "staging" && !counts.claimed) {
    try {
      await reconcileBookingMail(database);
      const outcome = await processBookingMail(
        database,
        codec,
        env.RESEND_API_KEY,
        stagingRecipients(env.BOOKSLOT_STAGING_INBOX),
      );
      if (outcome !== "idle") console.info("booking.mail." + outcome);
    } catch {
      console.error("booking.mail.unavailable");
    }
  }
  return !(counts.failed || counts.unknown || counts.retry || counts.stale);
}
async function handler(request) {
  const reply = (status) =>
    new Response(null, { status, headers: { "cache-control": "no-store" } });
  if (request.method !== "POST") return reply(405);
  try {
    const token = request.headers.get("x-bookslot-tick");
    if (token !== null) {
      if (!/^[0-9a-f-]{72}$/.test(token)) return reply(401);
      const database = db();
      const claim = await database.query(
        "UPDATE bookslot_mail_ticks SET used=true WHERE token_hash=$1 AND NOT used AND issued_at>now()-interval '18 seconds' RETURNING used",
        [hash(token)],
      );
      if (claim.rowCount !== 1) return reply(401);
      let ready = false;
      try {
        ready = await tick(database);
      } finally {
        const beat = await database.query(
          "UPDATE bookslot_mail_health SET seen=CASE WHEN $1 THEN now() ELSE NULL END WHERE singleton",
          [ready],
        );
        if (beat.rowCount !== 1) throw Error("Missing health row");
      }
      return reply(ready ? 204 : 503);
    }
    if (!request.headers.has("svix-signature")) return reply(401);
    if (!env.RESEND_WEBHOOK_SECRET) return reply(503);
    let event;
    try {
      const parts = [];
      let size = 0;
      for await (const part of request.body) {
        size += part.length;
        if (size > 65536) return reply(413);
        parts.push(part);
      }
      event = parseEvent(
        env.RESEND_WEBHOOK_SECRET,
        Buffer.concat(parts),
        Object.fromEntries(request.headers),
      );
    } catch {
      return reply(400);
    }
    await saveEvent(db(), event);
    return reply(204);
  } catch {
    console.error("staging.mail.error");
    return reply(503);
  }
}

export default { fetch: handler };
