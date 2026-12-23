import {
  AuthMailCodec,
  AuthMailUnavailable,
  enqueueAuthMailInTransaction,
  inMailTransaction,
} from "./auth-mail.ts";
import { rows } from "./booking-contract.ts";
import type { TransactionPool } from "./transaction.ts";

type Event = { id: string; email: string; occurred_at: Date; attempts: number };
/** Account DB facts and encrypted jobs share one transaction; no provider is called here. */
export async function dispatchAuthSecurityEvents(
  pool: TransactionPool,
  codec: AuthMailCodec,
  options: { batchSize?: number; dailyLimit?: number; clock?: () => number; userId?: string } = {},
) {
  const batch = options.batchSize ?? 10,
    clock = options.clock ?? Date.now;
  if (
    !Number.isInteger(batch) ||
    batch < 1 ||
    batch > 10 ||
    (options.userId !== undefined && (!options.userId || options.userId.length > 200))
  )
    throw new AuthMailUnavailable();
  const counts = { queued: 0, deferred: 0, suppressed: 0, expired: 0, failed: 0 };
  for (let index = 0; index < batch; index++) {
    const now = clock();
    const result = await inMailTransaction(pool, "enqueue", async (connection) => {
      const [event] = await rows<Event>(
        connection,
        `SELECT e.id,e.occurred_at,e.attempts,u.email FROM auth_security_events e JOIN "user" u ON u.id=e.user_id
     WHERE e.state='pending' AND e.next_attempt_at<=$1 AND ($2::text IS NULL OR e.user_id=$2) ORDER BY e.next_attempt_at,e.id FOR UPDATE OF e SKIP LOCKED LIMIT 1`,
        [new Date(now), options.userId ?? null],
      );
      if (!event) return null;
      if (event.occurred_at.getTime() + 48 * 3600000 <= now) {
        await connection.query(
          "UPDATE auth_security_events SET state='expired',last_error_code=NULL WHERE id=$1",
          [event.id],
        );
        return "expired" as const;
      }
      await connection.query("SAVEPOINT auth_notice_enqueue");
      try {
        await enqueueAuthMailInTransaction(
          connection,
          codec,
          {
            kind: "password-changed",
            to: event.email,
            eventId: event.id,
            occurredAt: event.occurred_at.getTime(),
          },
          { now, dailyLimit: options.dailyLimit ?? 100 },
        );
        await connection.query(
          "UPDATE auth_security_events SET state='queued',queued_at=$2,attempts=attempts+1,last_error_code=NULL WHERE id=$1",
          [event.id, new Date(now)],
        );
        await connection.query("RELEASE SAVEPOINT auth_notice_enqueue");
        return "queued" as const;
      } catch (error) {
        await connection.query("ROLLBACK TO SAVEPOINT auth_notice_enqueue");
        const reason = error instanceof AuthMailUnavailable ? error.reason : "database",
          attempts = event.attempts + 1;
        const state =
          reason === "suppressed"
            ? "suppressed"
            : reason === "expired"
              ? "expired"
              : reason === "configuration" || attempts >= 5
                ? "failed"
                : "pending";
        const next = new Date(now);
        if (reason === "global-quota") {
          next.setUTCDate(next.getUTCDate() + 1);
          next.setUTCHours(0, 1, 0, 0);
        } else if (reason === "recipient-quota") {
          next.setUTCHours(next.getUTCHours() + 1, 1, 0, 0);
        } else next.setTime(now + 60000);
        await connection.query(
          "UPDATE auth_security_events SET state=$2,attempts=$3,next_attempt_at=$4,last_error_code=$5 WHERE id=$1",
          [event.id, state, attempts, next, reason === "expired" ? null : reason],
        );
        await connection.query("RELEASE SAVEPOINT auth_notice_enqueue");
        return state === "pending" ? ("deferred" as const) : state;
      }
    });
    if (!result) break;
    counts[result]++;
  }
  return counts;
}
