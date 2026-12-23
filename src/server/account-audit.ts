import { inTenantTransaction, type TransactionPool } from "./transaction.ts";

export type AccountAuditEvent = {
  id: string;
  action: string;
  summary: Record<string, unknown>;
  occurred_at: Date;
};

export function parseAccountAuditCursor(value: string | null) {
  if (!value || value.length > 512) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as {
      occurredAt?: unknown;
      id?: unknown;
    };
    if (
      typeof parsed.occurredAt !== "string" ||
      !Number.isFinite(Date.parse(parsed.occurredAt)) ||
      typeof parsed.id !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(parsed.id)
    )
      return null;
    return { occurredAt: new Date(parsed.occurredAt).toISOString(), id: parsed.id };
  } catch {
    return null;
  }
}

export async function readAccountAuditPage(
  pool: TransactionPool,
  userId: string,
  sessionId: string,
  limit: number,
  cursor: { occurredAt: string; id: string } | null,
) {
  if (!userId || userId.length > 200) throw new Error("Invalid account");
  const boundedLimit = Number.isSafeInteger(limit) && limit >= 1 && limit <= 100 ? limit : 50;
  const result = await inTenantTransaction(
    pool,
    "account-audit",
    (connection) =>
      connection.query("SELECT * FROM bookslot_account_audit_page_v1($1,$2,$3,$4,$5)", [
        userId,
        sessionId,
        boundedLimit + 1,
        cursor?.occurredAt ?? null,
        cursor?.id ?? null,
      ]) as Promise<{ rows: AccountAuditEvent[] }>,
    userId,
    sessionId,
  );
  const hasMore = result.rows.length > boundedLimit;
  const events = result.rows.slice(0, boundedLimit).map((row) => ({
    id: row.id,
    action: row.action,
    summary: row.summary,
    occurredAt: row.occurred_at.toISOString(),
  }));
  const last = result.rows[boundedLimit - 1];
  return {
    events,
    nextCursor:
      hasMore && last
        ? Buffer.from(
            JSON.stringify({ occurredAt: last.occurred_at.toISOString(), id: last.id }),
          ).toString("base64url")
        : null,
  };
}
