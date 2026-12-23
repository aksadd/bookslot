import { createHash } from "node:crypto";
import { Webhook } from "standardwebhooks";
import { inMailTransaction } from "../src/server/auth-mail.ts";
const hash = (s) => createHash("sha256").update(s).digest("hex");
const subjects = {
  verification: "Verify your Bookslot email",
  recovery: "Reset your Bookslot password",
  invitation: "Join a Bookslot workspace",
  "password-changed": "Your Bookslot password changed",
};
export function createResendProvider(key, transport = fetch) {
  if (!/^re_[A-Za-z0-9_-]{10,}$/.test(key)) throw Error("Invalid sending configuration");
  return {
    ready: true,
    supportsIdempotency: true,
    replayWithinDay: true,
    async reconcile() {
      return { status: "unknown" };
    },
    async send(message, { signal, idempotencyKey }) {
      const subject = subjects[message.kind];
      if (
        !Object.hasOwn(subjects, message.kind) ||
        !subject ||
        (!message.url && message.kind !== "password-changed")
      )
        throw Error("Invalid message");
      const body = {
        from: "Bookslot <auth@mail.bookslot.me>",
        to: [message.to],
        subject,
        text:
          message.kind === "password-changed"
            ? "Your Bookslot password was changed. If this was unexpected, reset your password and review your active sessions."
            : subject +
              " using this private link:\n\n" +
              message.url +
              "\n\nIf you did not expect this email, ignore it. Do not share the link.",
      };
      try {
        const response = await transport("https://api.resend.com/emails", {
          method: "POST",
          signal,
          redirect: "error",
          headers: {
            Authorization: "Bearer " + key,
            "Content-Type": "application/json",
            "Idempotency-Key": idempotencyKey,
          },
          body: JSON.stringify(body),
        });
        if (response.ok) {
          const { id } = await response.json();
          return typeof id === "string" && /^[a-f0-9-]{36}$/i.test(id)
            ? { status: "accepted", reference: id }
            : { status: "unknown" };
        }
        if ([401, 403, 429].includes(response.status)) return { status: "retryable" };
        if ([400, 422].includes(response.status)) return { status: "permanent" };
      } catch {
        /* ambiguous transport outcome */
      }
      return { status: "unknown" };
    },
  };
}
export function parseEvent(secret, raw, headers) {
  const id = headers["svix-id"];
  if (!id || id.length > 200 || raw.length > 65536) throw Error("Invalid event");
  const event = new Webhook(secret).verify(raw, {
    "webhook-id": id,
    "webhook-timestamp": headers["svix-timestamp"],
    "webhook-signature": headers["svix-signature"],
  });
  const outcomes = {
    "email.delivered": "delivered",
    "email.bounced": "bounce",
    "email.complained": "complaint",
    "email.failed": "failed",
    "email.suppressed": "failed",
  };
  if (!Object.hasOwn(outcomes, event.type)) return null;
  const ref = event.data?.email_id;
  if (typeof ref !== "string" || !/^[a-f0-9-]{36}$/i.test(ref)) throw Error("Invalid reference");
  return [
    hash(id),
    hash(ref),
    event.type === "email.bounced" && event.data.bounce?.type !== "Permanent"
      ? "failed"
      : outcomes[event.type],
  ];
}
export async function saveEvent(pool, event) {
  if (event)
    await inMailTransaction(pool, "worker", (c) =>
      c.query(
        "INSERT INTO bookslot_mail_events(event_hash,reference_hash,outcome) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
        event,
      ),
    );
}
export async function reconcileEvents(pool) {
  return inMailTransaction(pool, "worker", async (c) => {
    const { rows } = await c.query(
      `SELECT e.event_hash,e.outcome,j.id,j.recipient_tag FROM bookslot_mail_events e JOIN auth_mail_jobs j ON j.provider_reference_hash=e.reference_hash WHERE e.processed_at IS NULL ORDER BY e.received_at,e.event_hash LIMIT 50 FOR UPDATE OF e,j SKIP LOCKED`,
    );
    for (const row of rows) {
      const suppress = ["bounce", "complaint"].includes(row.outcome);
      if (suppress)
        await c.query(
          "INSERT INTO auth_mail_suppressions(recipient_tag,reason,created_at) VALUES($1,$2,now()) ON CONFLICT DO NOTHING",
          [row.recipient_tag, row.outcome],
        );
      await c.query(
        "UPDATE auth_mail_jobs SET state=$2,updated_at=now() WHERE id=$1 AND (state='accepted' OR ($2='bounced' AND state IN ('delivered','failed')))",
        [row.id, suppress ? "bounced" : row.outcome],
      );
      await c.query("UPDATE bookslot_mail_events SET processed_at=now() WHERE event_hash=$1", [
        row.event_hash,
      ]);
    }
    await c.query("DELETE FROM bookslot_mail_events WHERE received_at<now()-interval '30 days'");
    return rows.length;
  });
}
