import { createHash, randomUUID } from "node:crypto";
import { BookingFailure, rows } from "./booking.ts";
import {
  AccessDenied,
  requireWorkspacePermission,
  type Identity,
  type Membership,
  type WorkspaceRole,
} from "./authorization.ts";
import { CommandFailure } from "./command-errors.ts";
import { requireVerifiedIdentity } from "./identity-verification.ts";
import {
  inTenantTransaction,
  type TransactionConnection,
  type TransactionPool,
} from "./transaction.ts";
import { appendTenantAudit } from "./tenant-audit.ts";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const roles = new Set<WorkspaceRole>(["owner", "manager", "staff", "viewer"]);
const transferRoles = new Set<WorkspaceRole>(["manager", "staff", "viewer"]);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const day = 24 * 60 * 60 * 1000;

type WorkspaceLock = { version: number; owner_mfa_required: boolean };
type MemberRow = {
  user_id: string;
  role: WorkspaceRole;
  active: boolean;
  staff_id: string | null;
};

async function lockWorkspace(connection: TransactionConnection, organizationId: string) {
  const [workspace] = await rows<WorkspaceLock>(
    connection,
    "SELECT version,owner_mfa_required FROM organizations WHERE id=$1 FOR UPDATE",
    [organizationId],
  );
  if (!workspace) throw new BookingFailure("NOT_FOUND");
  return workspace;
}

async function authorizeMemberManager(
  connection: TransactionConnection,
  organizationId: string,
  identity: Identity,
  now: number,
) {
  const [membership] = await rows<{
    user_id: string;
    organization_id: string;
    role: string;
    active: boolean;
    staff_id: string | null;
  }>(
    connection,
    "SELECT user_id,organization_id,role,active,staff_id FROM memberships WHERE organization_id=$1 AND user_id=$2 FOR UPDATE",
    [organizationId, identity.userId],
  );
  const actor = requireWorkspacePermission(
    identity,
    membership
      ? {
          userId: membership.user_id,
          organizationId: membership.organization_id,
          role: membership.role as Membership["role"],
          active: membership.active,
          staffId: membership.staff_id,
        }
      : null,
    organizationId,
    "members:invite",
    now,
  );
  return actor;
}

async function requireVersion(workspace: WorkspaceLock, expectedVersion: unknown) {
  if (!Number.isInteger(expectedVersion) || Number(expectedVersion) < 1)
    throw new BookingFailure("INVALID");
  if (workspace.version !== expectedVersion)
    throw new CommandFailure(
      "VERSION_CONFLICT",
      "Workspace membership changed. Refresh before saving.",
      workspace.version,
    );
}

async function recordMembershipChange(
  connection: TransactionConnection,
  organizationId: string,
  actorUserId: string,
  subjectUserId: string,
  action: string,
  detail: Record<string, unknown>,
  operationId: string = randomUUID(),
) {
  await connection.query(
    "INSERT INTO workspace_events(id,organization_id,actor_user_id,action) VALUES($1,$2,$3,$4)",
    [randomUUID(), organizationId, actorUserId, action],
  );
  await appendTenantAudit(connection, {
    organizationId,
    actorUserId,
    permission: "members:invite",
    operationId,
    action,
    reason: "user-requested",
    outcome: "success",
    before: { id: subjectUserId },
    after: { id: subjectUserId, status: action },
  });
  await connection.query(
    "INSERT INTO outbox(id,organization_id,kind,aggregate_id,payload) VALUES($1,$2,'workspace.membership-changed',$3,$4)",
    [
      randomUUID(),
      organizationId,
      randomUUID(),
      JSON.stringify({ workspaceId: organizationId, subjectUserId, ...detail }),
    ],
  );
}

export async function listWorkspaceMembers(
  pool: TransactionPool,
  organizationId: string,
  identity: Identity,
  now = Date.now(),
) {
  if (!uuid.test(organizationId) || !Number.isFinite(now)) throw new BookingFailure("INVALID");
  return inTenantTransaction(
    pool,
    organizationId,
    async (connection) => {
      await authorizeMemberManager(connection, organizationId, identity, now);
      await requireVerifiedIdentity(connection, identity.userId);
      const members = await rows<{
        user_id: string;
        name: string;
        email: string;
        role: WorkspaceRole;
        active: boolean;
        staff_id: string | null;
      }>(
        connection,
        `SELECT m.user_id,u.name,u.email,m.role,m.active,m.staff_id
         FROM memberships m JOIN "user" u ON u.id=m.user_id
         WHERE m.organization_id=$1 ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'manager' THEN 1 WHEN 'staff' THEN 2 ELSE 3 END,u.name,m.user_id LIMIT 200`,
        [organizationId],
      );
      const [workspace] = await rows<{ version: number }>(
        connection,
        "SELECT version FROM organizations WHERE id=$1",
        [organizationId],
      );
      const staffResources = await rows<{ id: string; name: string }>(
        connection,
        "SELECT id,name FROM staff WHERE organization_id=$1 AND active ORDER BY name,id LIMIT 200",
        [organizationId],
      );
      if (!workspace) throw new BookingFailure("NOT_FOUND");
      return {
        members: members.map((member) => ({
          userId: member.user_id,
          name: member.name,
          email: member.email,
          role: member.role,
          active: member.active,
          staffId: member.staff_id,
        })),
        staffResources,
        version: workspace.version,
      };
    },
    identity.userId,
  );
}

export async function readWorkspaceOwnerTransfer(
  pool: TransactionPool,
  organizationId: string,
  identity: Identity,
  now = Date.now(),
) {
  if (!uuid.test(organizationId) || !Number.isFinite(now)) throw new BookingFailure("INVALID");
  return inTenantTransaction(
    pool,
    organizationId,
    async (connection) => {
      await requireVerifiedIdentity(connection, identity.userId);
      const [membership] = await rows<{ active: boolean }>(
        connection,
        "SELECT active FROM memberships WHERE organization_id=$1 AND user_id=$2",
        [organizationId, identity.userId],
      );
      if (!membership?.active) throw new AccessDenied();
      const [transfer] = await rows<{
        id: string;
        from_user: string;
        to_user: string;
        state: string;
        expires_at: Date;
      }>(
        connection,
        "SELECT id,from_user,to_user,state,expires_at FROM workspace_owner_transfers WHERE organization_id=$1 AND state='pending' AND expires_at>$2 AND (from_user=$3 OR to_user=$3) ORDER BY created_at DESC,id DESC LIMIT 1",
        [organizationId, new Date(now), identity.userId],
      );
      return {
        transfer: transfer
          ? {
              id: transfer.id,
              fromUserId: transfer.from_user,
              toUserId: transfer.to_user,
              state: transfer.state,
              expiresAt: transfer.expires_at.toISOString(),
              isRecipient: transfer.to_user === identity.userId,
            }
          : null,
      };
    },
    identity.userId,
  );
}

export async function updateWorkspaceMember(
  pool: TransactionPool,
  organizationId: string,
  identity: Identity,
  targetUserId: unknown,
  input: { role?: unknown; active: unknown; staffId?: unknown; expectedVersion: unknown },
  now = Date.now(),
) {
  if (
    !uuid.test(organizationId) ||
    typeof targetUserId !== "string" ||
    !targetUserId ||
    targetUserId.length > 200 ||
    targetUserId === identity.userId ||
    typeof input.active !== "boolean" ||
    !Number.isFinite(now)
  )
    throw new BookingFailure("INVALID");
  const roleProvided = input.role !== undefined;
  if (roleProvided && (typeof input.role !== "string" || !roles.has(input.role as WorkspaceRole)))
    throw new BookingFailure("INVALID");
  return inTenantTransaction(
    pool,
    organizationId,
    async (connection) => {
      const workspace = await lockWorkspace(connection, organizationId);
      const actor = await authorizeMemberManager(connection, organizationId, identity, now);
      await requireVerifiedIdentity(connection, identity.userId);
      await requireVersion(workspace, input.expectedVersion);
      const [target] = await rows<MemberRow>(
        connection,
        "SELECT user_id,role,active,staff_id FROM memberships WHERE organization_id=$1 AND user_id=$2 FOR UPDATE",
        [organizationId, targetUserId],
      );
      if (!target || target.role === "owner") throw new AccessDenied();
      const role = roleProvided ? (input.role as WorkspaceRole) : target.role;
      if (role === "owner") throw new AccessDenied();
      if (actor.role === "manager" && (role === "manager" || target.role === "manager"))
        throw new AccessDenied();
      let staffId: string | null = target.staff_id;
      if (role === "staff") {
        if (input.staffId !== undefined && input.staffId !== null) {
          if (typeof input.staffId !== "string" || !uuid.test(input.staffId))
            throw new BookingFailure("INVALID");
          const [staff] = await rows<{ id: string }>(
            connection,
            "SELECT id FROM staff WHERE organization_id=$1 AND id=$2 AND active",
            [organizationId, input.staffId],
          );
          if (!staff) throw new BookingFailure("NOT_FOUND");
          staffId = staff.id;
        }
        if (!staffId) throw new BookingFailure("INVALID");
      } else staffId = null;
      if (target.role === role && target.active === input.active && target.staff_id === staffId)
        return { changed: false, version: workspace.version, sessionsRevoked: 0 };
      await connection.query(
        "UPDATE memberships SET role=$3,active=$4,staff_id=$5 WHERE organization_id=$1 AND user_id=$2",
        [organizationId, targetUserId, role, input.active, staffId],
      );
      const sessions = await rows<{ id: string }>(
        connection,
        'DELETE FROM "session" WHERE "userId"=$1 RETURNING id',
        [targetUserId],
      );
      const [updated] = await rows<{ version: number }>(
        connection,
        "UPDATE organizations SET version=version+1 WHERE id=$1 RETURNING version",
        [organizationId],
      );
      if (!updated) throw new BookingFailure("NOT_FOUND");
      await recordMembershipChange(
        connection,
        organizationId,
        identity.userId,
        targetUserId,
        input.active ? "workspace.member-role-changed" : "workspace.member-deactivated",
        { role, active: input.active },
      );
      return { changed: true, version: updated.version, sessionsRevoked: sessions.length };
    },
    identity.userId,
  );
}

export async function requestWorkspaceOwnerTransfer(
  pool: TransactionPool,
  organizationId: string,
  identity: Identity,
  input: { targetUserId: unknown; operationId: unknown; expectedVersion: unknown },
  now = Date.now(),
) {
  if (
    !uuid.test(organizationId) ||
    typeof input.targetUserId !== "string" ||
    !input.targetUserId ||
    input.targetUserId.length > 200 ||
    input.targetUserId === identity.userId ||
    typeof input.operationId !== "string" ||
    !uuid.test(input.operationId) ||
    !Number.isFinite(now)
  )
    throw new BookingFailure("INVALID");
  const requestHash = digest(JSON.stringify([input.targetUserId]));
  return inTenantTransaction(
    pool,
    organizationId,
    async (connection) => {
      const workspace = await lockWorkspace(connection, organizationId);
      const actor = await authorizeMemberManager(connection, organizationId, identity, now);
      if (actor.role !== "owner") throw new AccessDenied();
      await requireVerifiedIdentity(connection, identity.userId);
      const [previous] = await rows<{
        id: string;
        from_user: string;
        to_user: string;
        request_hash: string;
        state: string;
        expected_version: number;
      }>(
        connection,
        "SELECT id,to_user,request_hash,state,expected_version FROM workspace_owner_transfers WHERE organization_id=$1 AND operation_id=$2 FOR UPDATE",
        [organizationId, input.operationId],
      );
      if (previous) {
        if (previous.from_user !== identity.userId || previous.request_hash !== requestHash)
          throw new CommandFailure("OPERATION_CONFLICT", "Transfer operation was reused.");
        if (previous.state !== "pending") throw new BookingFailure("CONFLICT");
        return {
          transferId: previous.id,
          targetUserId: previous.to_user,
          version: previous.expected_version,
          replayed: true,
        };
      }
      await requireVersion(workspace, input.expectedVersion);
      const [target] = await rows<MemberRow>(
        connection,
        "SELECT user_id,role,active,staff_id FROM memberships WHERE organization_id=$1 AND user_id=$2 FOR UPDATE",
        [organizationId, input.targetUserId],
      );
      if (!target?.active || !transferRoles.has(target.role)) throw new BookingFailure("NOT_FOUND");
      await connection.query(
        "UPDATE workspace_owner_transfers SET state='expired',decided_at=$2 WHERE organization_id=$1 AND state='pending' AND expires_at<=$2",
        [organizationId, new Date(now)],
      );
      const transferId = randomUUID();
      const [updated] = await rows<{ version: number }>(
        connection,
        "UPDATE organizations SET version=version+1 WHERE id=$1 RETURNING version",
        [organizationId],
      );
      if (!updated) throw new BookingFailure("NOT_FOUND");
      await connection.query(
        "INSERT INTO workspace_owner_transfers(id,organization_id,from_user,to_user,operation_id,request_hash,expected_version,state,created_at,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9)",
        [
          transferId,
          organizationId,
          identity.userId,
          target.user_id,
          input.operationId,
          requestHash,
          updated.version,
          new Date(now),
          new Date(now + day),
        ],
      );
      await recordMembershipChange(
        connection,
        organizationId,
        identity.userId,
        target.user_id,
        "workspace.owner-transfer-requested",
        { transferId },
        input.operationId as string,
      );
      return {
        transferId,
        targetUserId: target.user_id,
        version: updated.version,
        replayed: false,
      };
    },
    identity.userId,
  );
}

export async function respondWorkspaceOwnerTransfer(
  pool: TransactionPool,
  organizationId: string,
  transferId: unknown,
  identity: Identity,
  consent: unknown,
  now = Date.now(),
) {
  if (!uuid.test(organizationId) || typeof transferId !== "string" || !uuid.test(transferId))
    throw new BookingFailure("INVALID");
  if (consent !== true) throw new AccessDenied();
  return inTenantTransaction(
    pool,
    organizationId,
    async (connection) => {
      const workspace = await lockWorkspace(connection, organizationId);
      await requireVerifiedIdentity(connection, identity.userId);
      const [transfer] = await rows<{
        id: string;
        from_user: string;
        to_user: string;
        state: string;
        expires_at: Date;
        expected_version: number;
      }>(
        connection,
        "SELECT id,from_user,to_user,state,expires_at,expected_version FROM workspace_owner_transfers WHERE organization_id=$1 AND id=$2 FOR UPDATE",
        [organizationId, transferId],
      );
      if (!transfer || transfer.to_user !== identity.userId || transfer.state !== "pending")
        throw new BookingFailure("NOT_FOUND");
      if (transfer.expires_at.getTime() <= now) {
        await connection.query(
          "UPDATE workspace_owner_transfers SET state='expired',decided_at=$3 WHERE organization_id=$1 AND id=$2 AND state='pending'",
          [organizationId, transferId, new Date(now)],
        );
        return {
          transferred: false,
          expired: true,
          version: workspace.version,
          sessionsRevoked: 0,
        };
      }
      if (workspace.version !== transfer.expected_version)
        throw new CommandFailure(
          "VERSION_CONFLICT",
          "Workspace changed after the ownership request. Ask the current owner to start again.",
          workspace.version,
        );
      const [from] = await rows<MemberRow>(
        connection,
        "SELECT user_id,role,active,staff_id FROM memberships WHERE organization_id=$1 AND user_id=$2 FOR UPDATE",
        [organizationId, transfer.from_user],
      );
      const [to] = await rows<MemberRow>(
        connection,
        "SELECT user_id,role,active,staff_id FROM memberships WHERE organization_id=$1 AND user_id=$2 FOR UPDATE",
        [organizationId, transfer.to_user],
      );
      if (!from?.active || from.role !== "owner" || !to?.active || !transferRoles.has(to.role))
        throw new AccessDenied();
      if (workspace.owner_mfa_required) {
        const [factor] = await rows<{ enabled: boolean; verified: boolean | null }>(
          connection,
          `SELECT u."twoFactorEnabled" AS enabled,t.verified
           FROM "user" u LEFT JOIN "twoFactor" t ON t."userId"=u.id WHERE u.id=$1 FOR UPDATE OF u`,
          [identity.userId],
        );
        if (!factor || !factor.enabled || factor.verified !== true)
          throw new CommandFailure(
            "RULE_REJECTED",
            "Enable two-factor authentication before accepting this owner transfer.",
          );
      }
      await connection.query(
        "UPDATE memberships SET role='owner',staff_id=NULL WHERE organization_id=$1 AND user_id=$2 AND active",
        [organizationId, transfer.to_user],
      );
      await connection.query(
        "UPDATE memberships SET role='manager',staff_id=NULL WHERE organization_id=$1 AND user_id=$2 AND role='owner' AND active",
        [organizationId, transfer.from_user],
      );
      await connection.query(
        "UPDATE workspace_owner_transfers SET state='accepted',accepted_by=$3,decided_at=$4 WHERE organization_id=$1 AND id=$2 AND state='pending'",
        [organizationId, transferId, identity.userId, new Date(now)],
      );
      const sessions = await rows<{ id: string }>(
        connection,
        'DELETE FROM "session" WHERE "userId"=ANY($1::text[]) RETURNING id',
        [[transfer.from_user, transfer.to_user]],
      );
      const [updated] = await rows<{ version: number }>(
        connection,
        "UPDATE organizations SET version=version+1 WHERE id=$1 RETURNING version",
        [organizationId],
      );
      if (!updated) throw new BookingFailure("NOT_FOUND");
      await recordMembershipChange(
        connection,
        organizationId,
        identity.userId,
        transfer.to_user,
        "workspace.owner-transfer-accepted",
        { transferId, previousOwnerUserId: transfer.from_user },
      );
      return { transferred: true, version: updated.version, sessionsRevoked: sessions.length };
    },
    identity.userId,
  );
}

export async function cancelWorkspaceOwnerTransfer(
  pool: TransactionPool,
  organizationId: string,
  transferId: unknown,
  identity: Identity,
  now = Date.now(),
) {
  if (!uuid.test(organizationId) || typeof transferId !== "string" || !uuid.test(transferId))
    throw new BookingFailure("INVALID");
  return inTenantTransaction(
    pool,
    organizationId,
    async (connection) => {
      const workspace = await lockWorkspace(connection, organizationId);
      const actor = await authorizeMemberManager(connection, organizationId, identity, now);
      if (actor.role !== "owner") throw new AccessDenied();
      await requireVerifiedIdentity(connection, identity.userId);
      const [transfer] = await rows<{
        id: string;
        from_user: string;
        to_user: string;
        state: string;
      }>(
        connection,
        "SELECT id,from_user,to_user,state FROM workspace_owner_transfers WHERE organization_id=$1 AND id=$2 FOR UPDATE",
        [organizationId, transferId],
      );
      if (!transfer || transfer.from_user !== identity.userId || transfer.state !== "pending")
        throw new BookingFailure("NOT_FOUND");
      await connection.query(
        "UPDATE workspace_owner_transfers SET state='revoked',decided_at=$3 WHERE organization_id=$1 AND id=$2 AND state='pending'",
        [organizationId, transferId, new Date(now)],
      );
      const [updated] = await rows<{ version: number }>(
        connection,
        "UPDATE organizations SET version=version+1 WHERE id=$1 RETURNING version",
        [organizationId],
      );
      if (!updated) throw new BookingFailure("NOT_FOUND");
      await recordMembershipChange(
        connection,
        organizationId,
        identity.userId,
        transfer.to_user,
        "workspace.owner-transfer-revoked",
        { transferId },
      );
      return { cancelled: true, version: updated.version };
    },
    identity.userId,
  );
}
