import { rows } from "./booking-contract.ts";
import { inTenantTransaction, type TransactionPool } from "./transaction.ts";

export const SESSION_ABSOLUTE_SECONDS = 8 * 3600;
export const SESSION_IDLE_SECONDS = 30 * 60;

/** Called after authoritative library authentication. Does not mint, parse or validate bearer tokens. */
export async function recordSessionAccess(
  pool: TransactionPool,
  userId: string,
  sessionId: string,
  now = Date.now(),
) {
  if (!Number.isFinite(now)) throw new Error("Invalid session policy clock");
  return inTenantTransaction(
    pool,
    "account-sessions",
    async (connection) => {
      // Serialize with concurrent access and library revocation. Never update a library session row.
      const [session] = await rows<{ created: number; expires: number }>(
        connection,
        'SELECT (extract(epoch FROM "createdAt")*1000)::float8 AS created,(extract(epoch FROM "expiresAt")*1000)::float8 AS expires FROM session WHERE id=$1 AND "userId"=$2 FOR UPDATE',
        [sessionId, userId],
      );
      if (!session) return false;
      const [activity] = await rows<{ seen: number }>(
        connection,
        "SELECT (extract(epoch FROM last_seen_at)*1000)::float8 AS seen FROM auth_session_activity WHERE session_id=$1 AND user_id=$2 FOR UPDATE",
        [sessionId, userId],
      );
      const lastSeen = activity?.seen ?? session.created;
      if (
        session.created > now + 60000 ||
        lastSeen > now + 60000 ||
        now >= session.expires ||
        now >= session.created + SESSION_ABSOLUTE_SECONDS * 1000 ||
        now >= lastSeen + SESSION_IDLE_SECONDS * 1000
      )
        return false;
      await connection.query(
        `INSERT INTO auth_session_activity(session_id,user_id,last_seen_at) VALUES($1,$2,$3)
      ON CONFLICT(session_id) DO UPDATE SET last_seen_at=greatest(auth_session_activity.last_seen_at,excluded.last_seen_at)`,
        [sessionId, userId, new Date(Math.max(now, lastSeen))],
      );
      return true;
    },
    userId,
  );
}
