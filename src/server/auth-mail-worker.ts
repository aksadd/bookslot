import { isAccountEmail } from "./account-email.ts";
import { createHash, randomUUID } from "node:crypto";
import type { AuthMail } from "./auth.ts";
import {
  AuthMailCodec,
  AuthMailUnavailable,
  inMailTransaction,
  type MailEnvelope,
} from "./auth-mail.ts";
import { rows } from "./booking-contract.ts";
import type { TransactionPool } from "./transaction.ts";
import { isRecord, onlyKeys } from "./request-guard.ts";

export type MailProviderResult = {
  status: "accepted" | "delivered" | "absent" | "retryable" | "permanent" | "unknown";
  reference?: string;
  reason?: "bounce" | "complaint";
};
/** An adapter is usable only after its provider's idempotency and reconciliation contract is verified. */
export type AuthMailProvider = {
  ready: true;
  supportsIdempotency: true;
  replayWithinDay?: boolean;
  send: (
    message: AuthMail,
    input: { idempotencyKey: string; signal: AbortSignal },
  ) => Promise<MailProviderResult>;
  reconcile: (input: {
    idempotencyKey: string;
    signal: AbortSignal;
  }) => Promise<MailProviderResult>;
};
type Job = MailEnvelope & {
  recipient_tag: string;
  attempts: number;
  lease_token: string;
  expires_at: Date;
};
/** Retention-only maintenance; never contacts a provider or decrypts expired content. */
export async function expireAuthMailContent(pool: TransactionPool, now = Date.now(), limit = 100) {
  if (!Number.isFinite(now) || !Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new AuthMailUnavailable();
  return inMailTransaction(pool, "worker", async (connection) => {
    const records = await rows(
      connection,
      `WITH expired AS (SELECT id FROM auth_mail_jobs WHERE ciphertext IS NOT NULL AND expires_at<=$1 ORDER BY expires_at,id FOR UPDATE SKIP LOCKED LIMIT $2)
   UPDATE auth_mail_jobs SET state=CASE WHEN state IN ('accepted','delivered','bounced','failed','superseded') THEN state ELSE 'expired' END,updated_at=$1,
   nonce=NULL,auth_tag=NULL,ciphertext=NULL,lease_token=NULL,leased_until=NULL WHERE id IN(SELECT id FROM expired) RETURNING id`,
      [new Date(now), limit],
    );
    return { cleared: records.length };
  });
}
async function boundedProvider(
  work: (signal: AbortSignal) => Promise<MailProviderResult>,
  timeoutMs: number,
): Promise<MailProviderResult> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      work(controller.signal),
      new Promise<MailProviderResult>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve({ status: "unknown" });
        }, timeoutMs);
      }),
    ]);
    if (
      !isRecord(result) ||
      !onlyKeys(result, ["status", "reference", "reason"]) ||
      !["accepted", "delivered", "absent", "retryable", "permanent", "unknown"].includes(
        String(result["status"]),
      ) ||
      (result["reference"] !== undefined &&
        (typeof result["reference"] !== "string" || result["reference"].length > 200)) ||
      (result["reason"] !== undefined &&
        !["bounce", "complaint"].includes(String(result["reason"])))
    )
      return { status: "unknown" };
    return result as MailProviderResult;
  } catch {
    return { status: "unknown" };
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort();
  }
}
/** Provider calls run after a short claim transaction. A stale worker cannot acknowledge a newer lease. */
export async function processAuthMailBatch(
  pool: TransactionPool,
  codec: AuthMailCodec,
  provider: AuthMailProvider,
  options: {
    approvedRecipients: readonly string[] | "production";
    batchSize?: number;
    timeoutMs?: number;
    clock?: () => number;
  },
) {
  const batch = options.batchSize ?? 10,
    timeout = options.timeoutMs ?? 20000,
    clock = options.clock ?? Date.now;
  const production = options.approvedRecipients === "production";
  const approved = new Set(
    options.approvedRecipients === "production" ? [] : options.approvedRecipients,
  );
  if (
    provider.ready !== true ||
    provider.supportsIdempotency !== true ||
    (!production && !approved.size) ||
    approved.size > 100 ||
    [...approved].some(
      (email) =>
        email !== email.trim().toLowerCase() || email.length > 320 || !isAccountEmail(email),
    ) ||
    !Number.isInteger(batch) ||
    batch < 1 ||
    batch > 10 ||
    !Number.isInteger(timeout) ||
    timeout < 1 ||
    timeout > 20000
  )
    throw new AuthMailUnavailable();
  const now = new Date(clock()),
    lease = randomUUID();
  const recipientTags = [...approved].map((email) => codec.tag("recipient:" + email));
  const claimed = await inMailTransaction(pool, "worker", async (connection) => {
    const cleaned = await rows(
      connection,
      `WITH expired AS (SELECT id FROM auth_mail_jobs WHERE expires_at<=$1 AND ($2::text[] IS NULL OR recipient_tag=ANY($2::text[])) AND state IN ('queued','retry','unknown','sending') ORDER BY expires_at,id FOR UPDATE SKIP LOCKED LIMIT 100)
    UPDATE auth_mail_jobs SET state='expired',updated_at=$1,nonce=NULL,auth_tag=NULL,ciphertext=NULL,lease_token=NULL,leased_until=NULL WHERE id IN(SELECT id FROM expired) RETURNING id`,
      [now, production ? null : recipientTags],
    );
    const jobs = await rows<Job>(
      connection,
      `WITH pending AS (SELECT id FROM auth_mail_jobs WHERE expires_at>$1 AND attempts<5 AND ($4::text[] IS NULL OR recipient_tag=ANY($4::text[])) AND
    ((state IN ('queued','retry','unknown') AND next_attempt_at<=$1) OR (state='sending' AND leased_until<=$1))
    ORDER BY next_attempt_at,id FOR UPDATE SKIP LOCKED LIMIT $2)
    UPDATE auth_mail_jobs j SET state='sending',attempts=j.attempts+1,updated_at=$1,lease_token=$3,leased_until=$1::timestamptz+interval '120 seconds'
    FROM pending WHERE j.id=pending.id RETURNING j.*`,
      [now, batch, lease, production ? null : recipientTags],
    );
    return { jobs, expired: cleaned.length };
  });
  const jobs = claimed.jobs;
  const counts = {
    claimed: jobs.length,
    accepted: 0,
    delivered: 0,
    retry: 0,
    unknown: 0,
    failed: 0,
    bounced: 0,
    expired: claimed.expired,
    stale: 0,
  };
  const results = await Promise.allSettled(
    jobs.map(async (job) => {
      let outcome: MailProviderResult = { status: "unknown" },
        code: string | null = null,
        expired = false;
      let message: AuthMail | undefined;
      try {
        message = codec.open(job);
        if (codec.tag("recipient:" + message.to) !== job.recipient_tag)
          throw new AuthMailUnavailable();
      } catch {
        outcome = { status: "permanent" };
        code = "decrypt-failed";
        message = undefined;
      }
      if (message && !production && !approved.has(message.to)) {
        outcome = { status: "permanent" };
        code = "recipient-not-approved";
        message = undefined;
      }
      if (message) {
        const suppressed = await inMailTransaction(pool, "worker", (connection) =>
          rows(
            connection,
            "SELECT recipient_tag FROM auth_mail_suppressions WHERE recipient_tag=$1",
            [job.recipient_tag],
          ),
        );
        if (suppressed.length) {
          outcome = { status: "permanent", reason: "bounce" };
          code = "suppressed";
          message = undefined;
        }
      }
      if (message) {
        expired = job.expires_at.getTime() <= clock();
        if (!expired) {
          if (job.attempts > 1 && provider.replayWithinDay) {
            const created = (job as Job & { created_at: Date }).created_at;
            outcome =
              created instanceof Date && clock() - created.getTime() < 23 * 3600000
                ? { status: "absent" }
                : { status: "permanent" };
          } else if (job.attempts > 1)
            outcome = await boundedProvider(
              (signal) => provider.reconcile({ idempotencyKey: job.id, signal }),
              timeout,
            );
          else outcome = { status: "absent" };
          expired = job.expires_at.getTime() <= clock();
          if (!expired && outcome.status === "absent") {
            const current = await inMailTransaction(pool, "worker", (connection) =>
              rows(
                connection,
                "SELECT id FROM auth_mail_jobs WHERE id=$1 AND lease_token=$2 AND state='sending'",
                [job.id, job.lease_token],
              ),
            );
            if (!current.length) {
              counts.stale++;
              return;
            }
            outcome = await boundedProvider(
              (signal) => provider.send(message!, { idempotencyKey: job.id, signal }),
              timeout,
            );
          }
        }
      }
      let state: "accepted" | "delivered" | "retry" | "unknown" | "failed" | "bounced" | "expired";
      if (expired) state = "expired";
      else if (outcome.status === "accepted" || outcome.status === "delivered")
        state = outcome.status;
      else if (outcome.status === "permanent")
        state =
          outcome.reason === "bounce" || outcome.reason === "complaint" ? "bounced" : "failed";
      else if (outcome.status === "retryable") state = job.attempts >= 5 ? "failed" : "retry";
      else state = "unknown";
      const terminal = ["accepted", "delivered", "failed", "bounced", "expired"].includes(state);
      const next = new Date(
        clock() +
          Math.min(3600000, (30 * 2 ** (job.attempts - 1) + Math.floor(Math.random() * 10)) * 1000),
      );
      const reference =
        typeof outcome.reference === "string" && outcome.reference.length <= 200
          ? createHash("sha256").update(outcome.reference).digest("hex")
          : null;
      code =
        code ??
        (state === "unknown"
          ? "timeout"
          : state === "retry"
            ? "transient"
            : state === "failed" || state === "bounced"
              ? "permanent"
              : null);
      const updated = await inMailTransaction(pool, "worker", async (connection) => {
        const result = await rows(
          connection,
          `UPDATE auth_mail_jobs SET state=$3,updated_at=$4,next_attempt_at=$5,last_error_code=$6,provider_reference_hash=$7,
    nonce=CASE WHEN $8 THEN NULL ELSE nonce END,auth_tag=CASE WHEN $8 THEN NULL ELSE auth_tag END,ciphertext=CASE WHEN $8 THEN NULL ELSE ciphertext END,
    lease_token=NULL,leased_until=NULL WHERE id=$1 AND lease_token=$2 AND state='sending' RETURNING id`,
          [job.id, job.lease_token, state, new Date(clock()), next, code, reference, terminal],
        );
        if (result.length && state === "bounced")
          await connection.query(
            "INSERT INTO auth_mail_suppressions (recipient_tag,reason,created_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
            [
              job.recipient_tag,
              outcome.reason === "complaint" ? "complaint" : "bounce",
              new Date(clock()),
            ],
          );
        return result.length > 0;
      });
      if (updated) counts[state]++;
      else counts.stale++;
    }),
  );
  if (results.some((result) => result.status === "rejected")) throw new AuthMailUnavailable();
  return counts;
}
