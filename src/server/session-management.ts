import { rows, BookingFailure } from "./booking-contract.ts";
import { inTenantTransaction, type TransactionPool } from "./transaction.ts";
import { decodeCursor, encodeCursor } from "./cursors.ts";
import { isRecord, onlyKeys } from "./request-guard.ts";
import { SESSION_ABSOLUTE_SECONDS, SESSION_IDLE_SECONDS } from "./session-policy.ts";

const identifier = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(value);
const hour = (value: number) => new Date(Math.floor(value / 3600000) * 3600000).toISOString();
/** User agent is untrusted descriptive metadata, never an authentication signal. */
export function sessionDevice(agent: string | null) {
  const value = (agent || "").slice(0, 1024);
  const device = /Android/i.test(value)
    ? "Android"
    : /iPhone|iPad/i.test(value)
      ? "iOS"
      : /Windows/i.test(value)
        ? "Windows"
        : /Macintosh|Mac OS/i.test(value)
          ? "macOS"
          : /Linux/i.test(value)
            ? "Linux"
            : "Unknown device";
  const browser = /Edg\//i.test(value)
    ? "Edge"
    : /Firefox\//i.test(value)
      ? "Firefox"
      : /Chrome\//i.test(value)
        ? "Chrome"
        : /Safari\//i.test(value)
          ? "Safari"
          : "Unknown browser";
  return `${device} · ${browser}`;
}
export async function accountSessionPage(
  pool: TransactionPool,
  userId: string,
  currentId: string,
  input: unknown,
  now = Date.now(),
) {
  if (
    !isRecord(input) ||
    !onlyKeys(input, ["cursor", "limit"]) ||
    (input["cursor"] !== undefined &&
      (typeof input["cursor"] !== "string" || input["cursor"].length > 4096)) ||
    (input["limit"] !== undefined &&
      (!Number.isInteger(input["limit"]) ||
        Number(input["limit"]) < 1 ||
        Number(input["limit"]) > 50))
  )
    throw new BookingFailure("INVALID");
  const scope = { type: "account-sessions", user: userId, session: currentId },
    limit = Number(input["limit"] ?? 20);
  const cursor = decodeCursor(input["cursor"] as string | undefined, scope);
  if (
    cursor &&
    (!onlyKeys(cursor, ["at", "id"]) ||
      !identifier(cursor["id"]) ||
      !/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{6}Z$/.test(cursor["at"] || "") ||
      !Number.isFinite(Date.parse(cursor["at"]!)))
  )
    throw new BookingFailure("INVALID");
  return inTenantTransaction(
    pool,
    "account-sessions",
    async (connection) => {
      const records = await rows<{
        id: string;
        userAgent: string | null;
        created: number;
        seen: number;
        expires: number;
        cursorAt: string;
      }>(
        connection,
        `SELECT s.id,s."userAgent",(extract(epoch FROM s."createdAt")*1000)::float8 AS created,(extract(epoch FROM coalesce(a.last_seen_at,s."createdAt"))*1000)::float8 AS seen,
       (extract(epoch FROM least(s."expiresAt",s."createdAt"+$6*interval '1 second',coalesce(a.last_seen_at,s."createdAt")+$7*interval '1 second'))*1000)::float8 AS expires,to_char(s."createdAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt"
       FROM session s LEFT JOIN auth_session_activity a ON a.session_id=s.id AND a.user_id=s."userId"
       WHERE s."userId"=$1 AND s."expiresAt">$2 AND s."createdAt">$2::timestamptz-$6*interval '1 second' AND coalesce(a.last_seen_at,s."createdAt")>$2::timestamptz-$7*interval '1 second'
       AND ($3::timestamptz IS NULL OR (s."createdAt",s.id)<($3::timestamptz,$4))
       ORDER BY s."createdAt" DESC,s.id DESC LIMIT $5`,
        [
          userId,
          new Date(now),
          cursor?.["at"] || null,
          cursor?.["id"] || null,
          limit + 1,
          SESSION_ABSOLUTE_SECONDS,
          SESSION_IDLE_SECONDS,
        ],
      );
      const selected = records.slice(0, limit),
        last = selected.at(-1);
      return {
        sessions: selected.map((record) => ({
          id: record.id,
          current: record.id === currentId,
          device: sessionDevice(record.userAgent),
          createdAt: hour(record.created),
          lastActiveAt: hour(record.seen),
          expiresAt: hour(record.expires),
        })),
        nextCursor:
          records.length > limit && last
            ? encodeCursor(scope, { at: last.cursorAt, id: last.id })
            : null,
      };
    },
    userId,
  );
}
export function validateSessionRevocation(input: unknown): {
  mode: "one" | "others" | "all";
  sessionId?: string;
  password: string;
} {
  if (
    !isRecord(input) ||
    !onlyKeys(input, ["mode", "sessionId", "password"]) ||
    !["one", "others", "all"].includes(String(input["mode"])) ||
    typeof input["password"] !== "string" ||
    input["password"].length < 12 ||
    input["password"].length > 128 ||
    !input["password"].trim() ||
    (input["mode"] === "one" ? !identifier(input["sessionId"]) : input["sessionId"] !== undefined)
  )
    throw new BookingFailure("INVALID");
  return {
    mode: input["mode"] as "one" | "others" | "all",
    password: input["password"],
    ...(input["mode"] === "one" ? { sessionId: input["sessionId"] as string } : {}),
  };
}
/** Bearer credential stays on the server and is resolved only within the authenticated account. */
export async function ownedSessionToken(pool: TransactionPool, userId: string, sessionId: string) {
  return inTenantTransaction(
    pool,
    "account-sessions",
    async (connection) => {
      const [record] = await rows<{ token: string }>(
        connection,
        'SELECT token FROM session WHERE "userId"=$1 AND id=$2',
        [userId, sessionId],
      );
      return record?.token || null;
    },
    userId,
  );
}
