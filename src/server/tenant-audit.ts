import {
  inTenantTransaction,
  type TransactionConnection,
  type TransactionPool,
} from "./transaction.ts";
import type { Identity, Permission } from "./authorization.ts";

export type TenantAuditState = Partial<{
  id: string;
  version: number;
  status: string;
  date: string;
  time: string;
  staffId: string;
  serviceId: string;
  archived: boolean;
}>;

export type TenantAuditWrite = {
  organizationId: string;
  actorUserId: string;
  permission: Extract<
    Permission,
    "appointments:write" | "business:write" | "members:invite" | "members:write"
  >;
  operationId: string;
  action: string;
  reason: "user-requested" | "permission-denied" | "resource-scope-denied";
  outcome: "success" | "denied";
  before: TenantAuditState;
  after: TenantAuditState;
};

export async function appendTenantAudit(
  connection: TransactionConnection,
  entry: TenantAuditWrite,
) {
  await connection.query(
    "SELECT bookslot_tenant_audit_write_v1($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb)",
    [
      entry.organizationId,
      entry.actorUserId,
      entry.permission,
      entry.operationId,
      entry.action,
      entry.reason,
      entry.outcome,
      JSON.stringify(entry.before),
      JSON.stringify(entry.after),
    ],
  );
}

export async function recordTenantCommandDenial(
  pool: TransactionPool,
  organizationId: string,
  identity: Identity,
  operationId: string,
  action: string,
  permission: TenantAuditWrite["permission"],
  reason: TenantAuditWrite["reason"] = "permission-denied",
) {
  return inTenantTransaction(
    pool,
    organizationId,
    async (connection) =>
      appendTenantAudit(connection, {
        organizationId,
        actorUserId: identity.userId,
        permission,
        operationId,
        action,
        reason,
        outcome: "denied",
        before: {},
        after: {},
      }),
    identity.userId,
  );
}

export type TenantAuditRow = {
  id: string;
  actor_user_id: string;
  permission: string;
  operation_id: string;
  action: string;
  reason: string;
  outcome: "success" | "denied";
  before_state: TenantAuditState;
  after_state: TenantAuditState;
  occurred_at: Date;
};

export async function readTenantAuditPage(
  pool: TransactionPool,
  organizationId: string,
  identity: Identity,
  limit: number,
  cursor: { occurredAt: string; id: string } | null,
) {
  const boundedLimit = Number.isSafeInteger(limit) && limit >= 1 && limit <= 100 ? limit : 50;
  const result = await inTenantTransaction(
    pool,
    organizationId,
    async (connection) =>
      (await connection.query("SELECT * FROM bookslot_tenant_audit_page_v1($1,$2,$3,$4,$5)", [
        organizationId,
        identity.userId,
        boundedLimit + 1,
        cursor?.occurredAt ?? null,
        cursor?.id ?? null,
      ])) as { rows: TenantAuditRow[] },
    identity.userId,
  );
  const hasMore = result.rows.length > boundedLimit;
  const rows = result.rows.slice(0, boundedLimit);
  const last = rows.at(-1);
  return {
    events: rows.map((row) => ({
      id: row.id,
      actorUserId: row.actor_user_id,
      permission: row.permission,
      operationId: row.operation_id,
      action: row.action,
      reason: row.reason,
      outcome: row.outcome,
      before: row.before_state,
      after: row.after_state,
      occurredAt: row.occurred_at.toISOString(),
    })),
    nextCursor:
      hasMore && last
        ? Buffer.from(
            JSON.stringify({ occurredAt: last.occurred_at.toISOString(), id: last.id }),
          ).toString("base64url")
        : null,
  };
}

export async function exportTenantAudit(
  pool: TransactionPool,
  organizationId: string,
  identity: Identity,
  limit: number,
  cursor: { occurredAt: string; id: string } | null,
) {
  const boundedLimit = Number.isSafeInteger(limit) && limit >= 1 && limit <= 1000 ? limit : 1000;
  const events: Awaited<ReturnType<typeof readTenantAuditPage>>["events"] = [];
  let current = cursor;
  let nextCursor: string | null = null;
  while (events.length < boundedLimit) {
    const page = await readTenantAuditPage(
      pool,
      organizationId,
      identity,
      Math.min(100, boundedLimit - events.length),
      current,
    );
    events.push(...page.events);
    nextCursor = page.nextCursor;
    if (!nextCursor || page.events.length === 0)
      return { events, nextCursor: null, truncated: false };
    if (events.length >= boundedLimit) return { events, nextCursor, truncated: true };
    current = parseTenantAuditCursor(nextCursor);
    if (!current) throw new Error("Tenant audit cursor could not be decoded");
  }
  return { events, nextCursor, truncated: nextCursor !== null };
}

export function parseTenantAuditCursor(value: string | null) {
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
