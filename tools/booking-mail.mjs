import { createHash, randomUUID } from "node:crypto";
import { inMailTransaction } from "../src/server/auth-mail.ts";
import { isAccountEmail } from "../src/server/account-email.ts";
const hash = (v) => createHash("sha256").update(v).digest("hex");
const titles = {
  confirmed: "Appointment confirmed",
  rescheduled: "Appointment rescheduled",
  cancelled: "Appointment cancelled",
  reminder: "Appointment reminder",
};
export function bookingBody(job, to) {
  if (!isAccountEmail(to) || !Object.hasOwn(titles, job.kind))
    throw Error("Invalid booking message");
  const title = titles[job.kind];
  const when = new Intl.DateTimeFormat("en-GB", {
    timeZone: job.timezone,
    dateStyle: "full",
    timeStyle: "short",
  }).format(job.starts_at);
  const audience = job.audience === "organizer" ? "Organizer" : "Customer";
  return {
    from: "Bookslot <bookings@mail.bookslot.me>",
    to: [to],
    subject: "[Bookslot staging] " + title,
    text: [
      title + " · " + audience,
      when + " (" + job.timezone + ")",
      "Reference " + job.appointment_id.slice(0, 8),
      "This is a private Bookslot scheduling test. No action is required.",
    ].join("\n\n"),
  };
}
async function claim(pool) {
  return inMailTransaction(pool, "worker", async (c) => {
    await c.query(
      "UPDATE booking_mail_jobs SET state='expired',lease=NULL WHERE state IN ('pending','sending') AND (expires_at<=now() OR (attempts>=5 AND due_at<=now()))",
    );
    // One short transaction reserves a daily budget slot. Auth traffic keeps priority.
    await c.query("SELECT pg_advisory_xact_lock(70429067)");
    const { rows } = await c.query(
      `WITH picked AS (SELECT id FROM booking_mail_jobs WHERE state IN ('pending','sending') AND due_at<=now() AND expires_at>now() AND attempts<5
 AND (attempts>0 OR (SELECT count(*) FROM booking_mail_jobs WHERE first_attempt_at>=now()-interval '24 hours')<8)
 ORDER BY due_at,id FOR UPDATE SKIP LOCKED LIMIT 1)
 UPDATE booking_mail_jobs j SET first_attempt_at=coalesce(first_attempt_at,now()),lease=$1,attempts=attempts+1,state='sending',due_at=now()+interval '60 seconds' FROM picked WHERE j.id=picked.id RETURNING j.*`,
      [randomUUID()],
    );
    if (!rows.length) return null;
    const job = rows[0];
    const address = await c.query("SELECT bookslot_booking_recipient($1,$2) AS email", [
      job.id,
      job.lease,
    ]);
    return { ...job, email: address.rows[0].email };
  });
}
export async function processBookingMail(pool, codec, key, allowed, transport = fetch) {
  if (!Array.isArray(allowed) || !allowed.length || allowed.some((a) => !isAccountEmail(a)))
    throw Error("Explicit staging recipients required");
  const job = await claim(pool);
  if (!job) return "idle";
  let state = "suppressed",
    reference = null,
    tag = null;
  if (job.email && allowed.includes(job.email)) {
    tag = codec.tag("recipient:" + job.email);
    const valid = await inMailTransaction(
      pool,
      "worker",
      async (c) =>
        (
          await c.query(
            `SELECT 1 WHERE bookslot_booking_recipient($1,$2)=$3 AND NOT EXISTS(SELECT FROM auth_mail_suppressions WHERE recipient_tag=$4)`,
            [job.id, job.lease, job.email, tag],
          )
        ).rowCount === 1,
    );
    if (valid && (!job.recipient_tag || tag === job.recipient_tag)) {
      state = job.attempts >= 5 ? "failed" : "pending";
      try {
        const res = await transport("https://api.resend.com/emails", {
          method: "POST",
          signal: AbortSignal.timeout(4500),
          redirect: "error",
          headers: {
            authorization: "Bearer " + key,
            "Content-Type": "application/json",
            "Idempotency-Key": "booking/" + job.id,
          },
          body: JSON.stringify(bookingBody(job, job.email)),
        });
        if (res.ok) {
          const { id } = await res.json();
          if (typeof id === "string" && /^[a-f0-9-]{36}$/i.test(id)) {
            reference = hash(id);
            state = "accepted";
          }
        } else if ([400, 422].includes(res.status)) state = "failed";
      } catch {
        /* Retry the same idempotency key after an uncertain response. */
      }
    }
  }
  return inMailTransaction(pool, "worker", async (c) => {
    const result = await c.query(
      `UPDATE booking_mail_jobs SET state=$3,reference_hash=$4,recipient_tag=$5,lease=NULL,due_at=now()+interval '30 seconds'*power(2,attempts-1)
 WHERE id=$1 AND lease=$2 AND state='sending'`,
      [job.id, job.lease, state, reference, tag],
    );
    return result.rowCount === 1 ? state : "superseded";
  });
}
export async function reconcileBookingMail(pool) {
  await inMailTransaction(pool, "worker", async (c) => {
    const { rows } = await c.query(
      `SELECT e.event_hash,e.outcome,j.id,j.recipient_tag FROM bookslot_mail_events e JOIN booking_mail_jobs j ON j.reference_hash=e.reference_hash WHERE e.processed_at IS NULL ORDER BY e.received_at,e.event_hash LIMIT 20 FOR UPDATE OF e,j SKIP LOCKED`,
    );
    for (const r of rows) {
      const suppress = ["bounce", "complaint"].includes(r.outcome);
      if (suppress)
        await c.query(
          "INSERT INTO auth_mail_suppressions(recipient_tag,reason,created_at) VALUES($1,$2,now()) ON CONFLICT DO NOTHING",
          [r.recipient_tag, r.outcome],
        );
      await c.query(
        "UPDATE booking_mail_jobs SET state=$2 WHERE id=$1 AND (state='accepted' OR ($2='bounced' AND state IN ('delivered','failed')))",
        [r.id, suppress ? "bounced" : r.outcome],
      );
      await c.query("UPDATE bookslot_mail_events SET processed_at=now() WHERE event_hash=$1", [
        r.event_hash,
      ]);
    }
  });
}
