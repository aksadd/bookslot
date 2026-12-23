import { randomUUID } from "node:crypto";
import { BookingFailure, rows } from "./booking.ts";
import { AccessDenied, requirePlatformPermission, type Identity } from "./authorization.ts";
import { CommandFailure } from "./command-errors.ts";
import { inTenantTransaction, type TransactionPool } from "./transaction.ts";

export type PlatformPermission =
  "platform.health.read" | "platform.jobs.read" | "platform.jobs.operate" | "platform.audit.read";
const ADMIN_AUDIENCE = "platform-admin";
const MFA_FRESH_MS = 30 * 60_000;
const REAUTH_FRESH_MS = 5 * 60_000;
const SESSION_MAX_MS = 30 * 60_000;
const uuid = (value: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

function validIdentity(identity: Identity, now: number) {
  return (
    typeof identity.userId === "string" &&
    !!identity.userId &&
    typeof identity.sessionId === "string" &&
    !!identity.sessionId &&
    !identity.revoked &&
    Number.isFinite(identity.expiresAt) &&
    identity.expiresAt > now
  );
}

function safeOperatorReason(value: string) {
  return (
    value.trim().length >= 8 &&
    value.trim().length <= 200 &&
    !/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(value) &&
    !/\+?\d[\d\s().-]{6,}\d/.test(value) &&
    !/[A-Za-z0-9_-]{32,}/.test(value)
  );
}

async function activePermissions(
  connection: Parameters<Parameters<typeof inTenantTransaction>[2]>[0],
  userId: string,
  now: number,
) {
  const grants = await rows<{ permission: PlatformPermission }>(
    connection,
    "SELECT permission FROM platform_admin_grants WHERE user_id=$1 AND revoked_at IS NULL AND expires_at>$2 ORDER BY permission",
    [userId, new Date(now)],
  );
  return grants.map((grant) => grant.permission);
}

async function requireVerifiedAdminFactor(
  connection: Parameters<Parameters<typeof inTenantTransaction>[2]>[0],
  userId: string,
) {
  const [factor] = await rows<{ enabled: boolean; verified: boolean | null }>(
    connection,
    `SELECT u."twoFactorEnabled" AS enabled,t.verified
     FROM "user" u LEFT JOIN "twoFactor" t ON t."userId"=u.id WHERE u.id=$1 FOR UPDATE OF u`,
    [userId],
  );
  if (!factor || factor.enabled !== true || factor.verified !== true)
    throw new CommandFailure(
      "RULE_REJECTED",
      "Platform administrator access requires a verified two-factor method.",
    );
}

export async function platformAdminMfaRequiredForUser(
  pool: TransactionPool,
  userId: string,
  now = Date.now(),
) {
  if (typeof userId !== "string" || !userId || !Number.isFinite(now)) return false;
  return inTenantTransaction(
    pool,
    ADMIN_AUDIENCE,
    async (connection) => (await activePermissions(connection, userId, now)).length > 0,
    userId,
  );
}

export async function platformAdminPrerequisites(
  pool: TransactionPool,
  userId: string,
  now = Date.now(),
) {
  if (typeof userId !== "string" || !userId || !Number.isFinite(now)) throw new AccessDenied();
  return inTenantTransaction(
    pool,
    ADMIN_AUDIENCE,
    async (connection) => {
      const permissions = await activePermissions(connection, userId, now);
      if (!permissions.length) throw new AccessDenied();
      await requireVerifiedAdminFactor(connection, userId);
      return { audience: ADMIN_AUDIENCE, permissions };
    },
    userId,
  );
}

export async function openPlatformAdminSession(
  pool: TransactionPool,
  identity: Identity,
  now = Date.now(),
) {
  if (!validIdentity(identity, now)) throw new AccessDenied();
  return inTenantTransaction(
    pool,
    ADMIN_AUDIENCE,
    async (connection) => {
      const permissions = await activePermissions(connection, identity.userId, now);
      if (!permissions.length) throw new AccessDenied();
      await requireVerifiedAdminFactor(connection, identity.userId);
      const [authSession] = await rows<{ expiresAt: Date }>(
        connection,
        'SELECT "expiresAt" FROM session WHERE id=$1 AND "userId"=$2 AND "expiresAt">$3 FOR UPDATE',
        [identity.sessionId, identity.userId, new Date(now)],
      );
      if (!authSession) throw new AccessDenied();
      const expiresAt = new Date(Math.min(authSession.expiresAt.getTime(), now + SESSION_MAX_MS));
      const [adminSession] = await rows<{
        audience: string;
        mfa_verified_at: Date;
        reauthenticated_at: Date;
        expires_at: Date;
      }>(
        connection,
        `INSERT INTO platform_admin_sessions(auth_session_id,user_id,audience,mfa_verified_at,reauthenticated_at,expires_at,created_at,revoked_at)
         VALUES($1,$2,'platform-admin',$3,$3,$4,$3,NULL)
         ON CONFLICT(auth_session_id) DO UPDATE SET mfa_verified_at=EXCLUDED.mfa_verified_at,
           reauthenticated_at=EXCLUDED.reauthenticated_at,expires_at=EXCLUDED.expires_at,revoked_at=NULL
         WHERE platform_admin_sessions.user_id=EXCLUDED.user_id
         RETURNING audience,mfa_verified_at,reauthenticated_at,expires_at`,
        [identity.sessionId, identity.userId, new Date(now), expiresAt],
      );
      if (!adminSession) throw new AccessDenied();
      return {
        audience: adminSession.audience,
        permissions,
        mfaVerifiedAt: adminSession.mfa_verified_at.toISOString(),
        reauthenticatedAt: adminSession.reauthenticated_at.toISOString(),
        expiresAt: adminSession.expires_at.toISOString(),
      };
    },
    identity.userId,
  );
}

async function currentAdminContext(
  connection: Parameters<Parameters<typeof inTenantTransaction>[2]>[0],
  identity: Identity,
  now: number,
) {
  const permissions = await activePermissions(connection, identity.userId, now);
  if (!permissions.length) throw new AccessDenied();
  const [session] = await rows<{
    audience: string;
    mfa_verified_at: Date;
    reauthenticated_at: Date;
    expires_at: Date;
    revoked_at: Date | null;
  }>(
    connection,
    "SELECT audience,mfa_verified_at,reauthenticated_at,expires_at,revoked_at FROM platform_admin_sessions WHERE user_id=$1 AND auth_session_id=$2 FOR UPDATE",
    [identity.userId, identity.sessionId],
  );
  if (
    !session ||
    session.audience !== ADMIN_AUDIENCE ||
    session.revoked_at ||
    session.expires_at.getTime() <= now ||
    session.mfa_verified_at.getTime() > now ||
    now - session.mfa_verified_at.getTime() > MFA_FRESH_MS
  )
    throw new AccessDenied();
  await requireVerifiedAdminFactor(connection, identity.userId);
  return { session, permissions };
}

export async function reauthenticatePlatformAdminSession(
  pool: TransactionPool,
  identity: Identity,
  now = Date.now(),
) {
  if (!validIdentity(identity, now)) throw new AccessDenied();
  return inTenantTransaction(
    pool,
    ADMIN_AUDIENCE,
    async (connection) => {
      const { session } = await currentAdminContext(connection, identity, now);
      const [updated] = await rows<{ reauthenticated_at: Date }>(
        connection,
        "UPDATE platform_admin_sessions SET reauthenticated_at=$3 WHERE user_id=$1 AND auth_session_id=$2 AND revoked_at IS NULL RETURNING reauthenticated_at",
        [identity.userId, identity.sessionId, new Date(now)],
      );
      if (!updated) throw new AccessDenied();
      return {
        audience: ADMIN_AUDIENCE,
        reauthenticatedAt: updated.reauthenticated_at.toISOString(),
        expiresAt: session.expires_at.toISOString(),
      };
    },
    identity.userId,
  );
}

export async function requirePlatformAdminPermission(
  pool: TransactionPool,
  identity: Identity,
  permission: PlatformPermission,
  now = Date.now(),
) {
  if (!validIdentity(identity, now)) throw new AccessDenied();
  return inTenantTransaction(
    pool,
    ADMIN_AUDIENCE,
    async (connection) => {
      const { session, permissions } = await currentAdminContext(connection, identity, now);
      if (!permissions.includes(permission)) throw new AccessDenied();
      const auth = requirePlatformPermission(
        identity,
        { userId: identity.userId, active: true },
        session.reauthenticated_at.getTime(),
        now,
      );
      return {
        userId: auth,
        audience: session.audience,
        permissions,
        expiresAt: session.expires_at.toISOString(),
      };
    },
    identity.userId,
  );
}

export async function readPlatformAdminSession(
  pool: TransactionPool,
  identity: Identity,
  now = Date.now(),
) {
  if (!validIdentity(identity, now)) throw new AccessDenied();
  return inTenantTransaction(
    pool,
    ADMIN_AUDIENCE,
    async (connection) => {
      const { session, permissions } = await currentAdminContext(connection, identity, now);
      if (now - session.reauthenticated_at.getTime() > REAUTH_FRESH_MS) throw new AccessDenied();
      requirePlatformPermission(
        identity,
        { userId: identity.userId, active: true },
        session.reauthenticated_at.getTime(),
        now,
      );
      return {
        audience: session.audience,
        permissions,
        mfaVerifiedAt: session.mfa_verified_at.toISOString(),
        reauthenticatedAt: session.reauthenticated_at.toISOString(),
        expiresAt: session.expires_at.toISOString(),
      };
    },
    identity.userId,
  );
}

/** Lets the operator UI distinguish a missing admin context from a reauth prompt.
 * No privileged operation is authorized by this projection; each API still checks the 5-minute gate.
 */
export async function inspectPlatformAdminSession(
  pool: TransactionPool,
  identity: Identity,
  now = Date.now(),
) {
  if (!validIdentity(identity, now)) throw new AccessDenied();
  return inTenantTransaction(
    pool,
    ADMIN_AUDIENCE,
    async (connection) => {
      const { session, permissions } = await currentAdminContext(connection, identity, now);
      return {
        audience: session.audience,
        permissions,
        expiresAt: session.expires_at.toISOString(),
        reauthenticatedAt: session.reauthenticated_at.toISOString(),
        reauthRequired: now - session.reauthenticated_at.getTime() > REAUTH_FRESH_MS,
      };
    },
    identity.userId,
  );
}

export async function closePlatformAdminSession(
  pool: TransactionPool,
  identity: Identity,
  now = Date.now(),
) {
  if (!identity.userId || !identity.sessionId || !Number.isFinite(now)) throw new AccessDenied();
  return inTenantTransaction(
    pool,
    ADMIN_AUDIENCE,
    async (connection) => {
      const [revoked] = await rows<{ auth_session_id: string }>(
        connection,
        "UPDATE platform_admin_sessions SET revoked_at=$3 WHERE user_id=$1 AND auth_session_id=$2 AND revoked_at IS NULL RETURNING auth_session_id",
        [identity.userId, identity.sessionId, new Date(now)],
      );
      return { closed: !!revoked };
    },
    identity.userId,
  );
}

export async function platformHealth(pool: TransactionPool, identity: Identity, now = Date.now()) {
  const access = await requirePlatformAdminPermission(pool, identity, "platform.health.read", now);
  return inTenantTransaction(
    pool,
    ADMIN_AUDIENCE,
    async (connection) => {
      const [result] = await rows<{
        checked_at: Date;
        database_bytes: string;
        connections: number;
        max_connections: number;
        queued_jobs: string;
        retrying_jobs: string;
        dead_jobs: string;
        oldest_pending_at: Date | null;
        latest_worker_seen_at: Date | null;
        latest_worker_state: string | null;
      }>(connection, "SELECT * FROM bookslot_platform_health_v1($1,$2)", [
        identity.userId,
        identity.sessionId,
      ]);
      if (!result) throw new BookingFailure("NOT_FOUND");
      return {
        audience: access.audience,
        database: "available",
        checkedAt: result.checked_at.toISOString(),
        databaseBytes: Number(result.database_bytes),
        connections: result.connections,
        maxConnections: result.max_connections,
        jobs: {
          queued: Number(result.queued_jobs),
          retrying: Number(result.retrying_jobs),
          dead: Number(result.dead_jobs),
          oldestPendingAt: result.oldest_pending_at?.toISOString() ?? null,
        },
        worker: {
          seenAt: result.latest_worker_seen_at?.toISOString() ?? null,
          state: result.latest_worker_state,
        },
        provider: { state: "not configured", errorCount: null },
        backups: { state: "not monitored", lastSuccessAt: null },
      };
    },
    identity.userId,
  );
}

export type PlatformJobAction =
  | "global.pause"
  | "global.resume"
  | "tenant.pause"
  | "tenant.resume"
  | "job.retry"
  | "job.cancel"
  | "job.quarantine";

export type PlatformJob = {
  organization_id: string;
  job_id: string;
  consumer: string;
  event_kind: string;
  aggregate_id: string;
  operation_id: string | null;
  state: string;
  due_at: Date;
  expires_at: Date;
  next_attempt_at: Date;
  event_created_at: Date;
  created_at: Date;
  attempts: number;
  attempt_generation: number;
  last_error_code: string | null;
  updated_at: Date;
  tenant_paused: boolean;
  worker_seen_at: Date | null;
  worker_state: string | null;
};

export type PlatformAuditEntry = {
  id: string;
  actor_user_id: string;
  permission: PlatformPermission;
  organization_id: string | null;
  job_id: string | null;
  request_id: string;
  action: string;
  reason: string;
  outcome: "applied" | "denied";
  before_state: Record<string, unknown> | null;
  after_state: Record<string, unknown> | null;
  created_at: Date;
};

export async function platformJobsPage(
  pool: TransactionPool,
  identity: Identity,
  input: { limit?: number; organizationId?: string; beforeAt?: string; beforeId?: string } = {},
) {
  if (!validIdentity(identity, Date.now())) throw new AccessDenied();
  const limit = input.limit ?? 50;
  const beforeAt = input.beforeAt ? new Date(input.beforeAt) : null;
  const beforeId = input.beforeId ?? null;
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !!beforeAt !== !!beforeId ||
    (beforeAt && !Number.isFinite(beforeAt.getTime())) ||
    (beforeId && !uuid(beforeId)) ||
    (input.organizationId !== undefined && !uuid(input.organizationId))
  )
    throw new BookingFailure("INVALID");
  try {
    return await inTenantTransaction(
      pool,
      ADMIN_AUDIENCE,
      async (connection) => {
        const [control] = await rows<{ globally_paused: boolean; updated_at: Date }>(
          connection,
          "SELECT * FROM bookslot_platform_jobs_control($1,$2)",
          [identity.userId, identity.sessionId],
        );
        if (!control) throw new BookingFailure("NOT_FOUND");
        const jobs = await rows<PlatformJob>(
          connection,
          "SELECT * FROM bookslot_platform_jobs_page_v3($1,$2,$3,$4,$5,$6)",
          [
            identity.userId,
            identity.sessionId,
            limit,
            input.organizationId ?? null,
            beforeAt,
            beforeId,
          ],
        );
        const last = jobs.at(-1);
        return {
          globallyPaused: control.globally_paused,
          updatedAt: control.updated_at.toISOString(),
          jobs,
          next:
            jobs.length === limit && last
              ? { beforeAt: last.updated_at.toISOString(), beforeId: last.job_id }
              : null,
        };
      },
      identity.userId,
    );
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "42501")
      throw new AccessDenied();
    throw error;
  }
}

export async function platformAuditPage(
  pool: TransactionPool,
  identity: Identity,
  input: { limit?: number; beforeAt?: string; beforeId?: string } = {},
) {
  if (!validIdentity(identity, Date.now())) throw new AccessDenied();
  const limit = input.limit ?? 50;
  const beforeAt = input.beforeAt ? new Date(input.beforeAt) : null;
  const beforeId = input.beforeId ?? null;
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !!beforeAt !== !!beforeId ||
    (beforeAt && !Number.isFinite(beforeAt.getTime())) ||
    (beforeId && !uuid(beforeId))
  )
    throw new BookingFailure("INVALID");
  try {
    return await inTenantTransaction(
      pool,
      ADMIN_AUDIENCE,
      async (connection) => {
        const events = await rows<PlatformAuditEntry>(
          connection,
          "SELECT * FROM bookslot_platform_audit_page_v2($1,$2,$3,$4,$5)",
          [identity.userId, identity.sessionId, limit, beforeAt, beforeId],
        );
        const last = events.at(-1);
        return {
          events,
          next:
            events.length === limit && last
              ? { beforeAt: last.created_at.toISOString(), beforeId: last.id }
              : null,
        };
      },
      identity.userId,
    );
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "42501")
      throw new AccessDenied();
    throw error;
  }
}

export async function operatePlatformJob(
  pool: TransactionPool,
  identity: Identity,
  input: {
    action: PlatformJobAction;
    organizationId?: string;
    jobId?: string;
    reason: string;
    requestId?: string;
  },
) {
  if (!validIdentity(identity, Date.now())) throw new AccessDenied();
  if (
    !input ||
    ![
      "global.pause",
      "global.resume",
      "tenant.pause",
      "tenant.resume",
      "job.retry",
      "job.cancel",
      "job.quarantine",
    ].includes(input.action) ||
    typeof input.reason !== "string" ||
    !safeOperatorReason(input.reason) ||
    (input.requestId !== undefined && !uuid(input.requestId)) ||
    (input.organizationId !== undefined &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        input.organizationId,
      )) ||
    (input.jobId !== undefined &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        input.jobId,
      )) ||
    (input.action.startsWith("global.") && (input.organizationId || input.jobId)) ||
    (input.action.startsWith("tenant.") && (!input.organizationId || input.jobId)) ||
    (input.action.startsWith("job.") && (!input.organizationId || !input.jobId))
  )
    throw new BookingFailure("INVALID");
  const requestId = input.requestId ?? randomUUID();
  try {
    return await inTenantTransaction(
      pool,
      ADMIN_AUDIENCE,
      async (connection) => {
        const [result] = await rows<{ bookslot_platform_job_action_v2: string }>(
          connection,
          "SELECT bookslot_platform_job_action_v2($1,$2,$3,$4,$5,$6,$7)",
          [
            identity.userId,
            identity.sessionId,
            input.action,
            input.organizationId ?? null,
            input.jobId ?? null,
            input.reason.trim(),
            requestId,
          ],
        );
        if (result?.bookslot_platform_job_action_v2 !== requestId)
          throw new BookingFailure("CONFLICT");
        return { applied: true, requestId };
      },
      identity.userId,
    );
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if (["42501", "22023", "23514", "P0002"].includes(String(code))) {
      try {
        await inTenantTransaction(
          pool,
          ADMIN_AUDIENCE,
          (connection) =>
            connection.query("SELECT bookslot_platform_job_denial_v1($1,$2,$3,$4,$5,$6,$7)", [
              identity.userId,
              identity.sessionId,
              input.action,
              input.organizationId ?? null,
              input.jobId ?? null,
              input.reason.trim(),
              requestId,
            ]),
          identity.userId,
        );
      } catch {
        /* Failed denial logging does not turn a rejected operator command into a success. */
      }
      if (code === "42501") throw new AccessDenied();
      if (code === "P0002") throw new BookingFailure("NOT_FOUND");
      throw new BookingFailure("CONFLICT");
    }
    throw error;
  }
}
