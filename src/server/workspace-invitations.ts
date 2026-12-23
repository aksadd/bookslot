import { createHash, randomBytes, randomUUID } from "node:crypto";
import { BookingFailure, rows } from "./booking.ts";
import {
  AccessDenied,
  requireWorkspacePermission,
  type Identity,
  type Membership,
} from "./authorization.ts";
import {
  inTenantTransaction,
  type TransactionConnection,
  type TransactionPool,
} from "./transaction.ts";
import { requireVerifiedIdentity } from "./identity-verification.ts";
import { isAccountEmail } from "./account-email.ts";
import { CommandFailure } from "./command-errors.ts";
import { appendTenantAudit } from "./tenant-audit.ts";

export type InvitationRole = "manager" | "staff" | "viewer";
export type WorkspaceInvitation = {
  id: string;
  email: string;
  role: InvitationRole;
  state: "pending" | "accepted" | "revoked" | "expired";
  expiresAt: string;
  replayed: boolean;
};
type InvitationRow = {
  id: string;
  intended_email: string;
  role: InvitationRole;
  state: WorkspaceInvitation["state"];
  expires_at: Date;
  request_hash: string;
  accepted_by?: string | null;
};
type CreatedInvitation = WorkspaceInvitation & { token?: string; created: boolean };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const day = 24 * 60 * 60 * 1000;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const tokenDigest = (token: string) => hash(token);
const newToken = () => randomBytes(32).toString("base64url");
const roleValue = (value: unknown): value is InvitationRole =>
  value === "manager" || value === "staff" || value === "viewer";

function validateActor(
  identity: Identity,
  membership: { user_id: string; organization_id: string; role: string; active: boolean } | null,
  organizationId: string,
  now: number,
) {
  const member: Membership | null = membership
    ? {
        userId: membership.user_id,
        organizationId: membership.organization_id,
        role: membership.role as Membership["role"],
        active: membership.active,
      }
    : null;
  return requireWorkspacePermission(identity, member, organizationId, "members:invite", now);
}

async function lockWorkspaceAndAuthorize(
  connection: TransactionConnection,
  identity: Identity,
  organizationId: string,
  now: number,
) {
  const workspace = await rows(connection, "SELECT id FROM organizations WHERE id=$1 FOR UPDATE", [
    organizationId,
  ]);
  if (!workspace.length) throw new BookingFailure("NOT_FOUND");
  const [membership] = await rows<{
    user_id: string;
    organization_id: string;
    role: string;
    active: boolean;
  }>(
    connection,
    "SELECT user_id,organization_id,role,active FROM memberships WHERE organization_id=$1 AND user_id=$2 FOR SHARE",
    [organizationId, identity.userId],
  );
  return validateActor(identity, membership || null, organizationId, now);
}

const publicInvitation = (row: InvitationRow, replayed = false): WorkspaceInvitation => ({
  id: row.id,
  email: row.intended_email,
  role: row.role,
  state: row.state,
  expiresAt: row.expires_at.toISOString(),
  replayed,
});

export async function createWorkspaceInvitation(
  pool: TransactionPool,
  organizationId: string,
  identity: Identity,
  input: { email: unknown; role: unknown; operationId: unknown },
  now = Date.now(),
): Promise<CreatedInvitation> {
  if (
    !uuid.test(organizationId) ||
    typeof input.email !== "string" ||
    input.email.length > 320 ||
    !isAccountEmail(input.email.trim()) ||
    !roleValue(input.role) ||
    typeof input.operationId !== "string" ||
    !uuid.test(input.operationId) ||
    !Number.isFinite(now)
  )
    throw new BookingFailure("INVALID");
  const email = input.email.trim().toLowerCase();
  const requestHash = hash(JSON.stringify([email, input.role]));
  const token = newToken();
  const candidate: InvitationRow = {
    id: randomUUID(),
    intended_email: email,
    role: input.role,
    state: "pending",
    expires_at: new Date(now + 7 * day),
    request_hash: requestHash,
  };
  return inTenantTransaction(
    pool,
    organizationId,
    async (connection) => {
      const actor = await lockWorkspaceAndAuthorize(connection, identity, organizationId, now);
      await requireVerifiedIdentity(connection, identity.userId);
      const [invitor] = await rows<{ email: string }>(
        connection,
        'SELECT email FROM "user" WHERE id=$1',
        [identity.userId],
      );
      if (!invitor || invitor.email.trim().toLowerCase() === email) throw new AccessDenied();
      if (actor.role === "manager" && input.role === "manager") throw new AccessDenied();
      await connection.query(
        "UPDATE workspace_invitations SET state='expired',updated_at=$2 WHERE organization_id=$1 AND state='pending' AND expires_at<=$2",
        [organizationId, new Date(now)],
      );
      const [operation] = await rows<InvitationRow>(
        connection,
        "SELECT id,intended_email,role,state,expires_at,request_hash FROM workspace_invitations WHERE organization_id=$1 AND operation_id=$2 FOR UPDATE",
        [organizationId, input.operationId],
      );
      if (operation) {
        if (operation.request_hash !== requestHash)
          throw new CommandFailure(
            "OPERATION_CONFLICT",
            "Invitation operation was reused for different details.",
          );
        if (operation.state !== "pending") throw new BookingFailure("CONFLICT");
        return { ...publicInvitation(operation, true), created: false };
      }
      const [existing] = await rows<InvitationRow>(
        connection,
        "SELECT id,intended_email,role,state,expires_at,request_hash FROM workspace_invitations WHERE organization_id=$1 AND intended_email=$2 AND state='pending' FOR UPDATE",
        [organizationId, email],
      );
      if (existing) {
        if (existing.role !== input.role) throw new BookingFailure("CONFLICT");
        return { ...publicInvitation(existing, true), created: false };
      }
      await connection.query(
        "INSERT INTO workspace_invitations(id,organization_id,intended_email,role,token_hash,state,expires_at,created_by,created_at,updated_at,operation_id,request_hash) VALUES($1,$2,$3,$4,$5,'pending',$6,$7,$8,$8,$9,$10)",
        [
          candidate.id,
          organizationId,
          email,
          input.role,
          tokenDigest(token),
          candidate.expires_at,
          identity.userId,
          new Date(now),
          input.operationId,
          requestHash,
        ],
      );
      await connection.query(
        "INSERT INTO workspace_events(id,organization_id,actor_user_id,action) VALUES($1,$2,$3,'workspace.invitation-created')",
        [randomUUID(), organizationId, identity.userId],
      );
      await appendTenantAudit(connection, {
        organizationId,
        actorUserId: identity.userId,
        permission: "members:invite",
        operationId: input.operationId as string,
        action: "workspace.invitation-created",
        reason: "user-requested",
        outcome: "success",
        before: {},
        after: { id: candidate.id, status: "pending" },
      });
      await connection.query(
        "INSERT INTO outbox(id,organization_id,kind,aggregate_id,payload) VALUES($1,$2,'workspace.invitation-created',$3,$4)",
        [
          randomUUID(),
          organizationId,
          candidate.id,
          JSON.stringify({ invitationId: candidate.id }),
        ],
      );
      return { ...publicInvitation(candidate), token, created: true };
    },
    identity.userId,
  );
}

export async function listWorkspaceInvitations(
  pool: TransactionPool,
  organizationId: string,
  identity: Identity,
  now = Date.now(),
) {
  return inTenantTransaction(
    pool,
    organizationId,
    async (connection) => {
      await lockWorkspaceAndAuthorize(connection, identity, organizationId, now);
      await requireVerifiedIdentity(connection, identity.userId);
      const entries = await rows<InvitationRow>(
        connection,
        "SELECT id,intended_email,role,CASE WHEN state='pending' AND expires_at<=$2 THEN 'expired' ELSE state END AS state,expires_at,''::text AS request_hash FROM workspace_invitations WHERE organization_id=$1 ORDER BY created_at DESC,id DESC LIMIT 100",
        [organizationId, new Date(now)],
      );
      const [workspace] = await rows<{ owner_mfa_required: boolean; version: number }>(
        connection,
        "SELECT owner_mfa_required,version FROM organizations WHERE id=$1",
        [organizationId],
      );
      if (!workspace) throw new BookingFailure("NOT_FOUND");
      return {
        invitations: entries.map((entry) => publicInvitation(entry)),
        ownerMfaRequired: workspace.owner_mfa_required,
        version: workspace.version,
      };
    },
    identity.userId,
  );
}

export async function resendWorkspaceInvitation(
  pool: TransactionPool,
  organizationId: string,
  invitationId: string,
  identity: Identity,
  now = Date.now(),
): Promise<CreatedInvitation> {
  if (!uuid.test(organizationId) || !uuid.test(invitationId) || !Number.isFinite(now))
    throw new BookingFailure("INVALID");
  const token = newToken();
  return inTenantTransaction(
    pool,
    organizationId,
    async (connection) => {
      const actor = await lockWorkspaceAndAuthorize(connection, identity, organizationId, now);
      await requireVerifiedIdentity(connection, identity.userId);
      const [invite] = await rows<InvitationRow>(
        connection,
        "SELECT id,intended_email,role,state,expires_at,request_hash FROM workspace_invitations WHERE organization_id=$1 AND id=$2 FOR UPDATE",
        [organizationId, invitationId],
      );
      if (!invite || invite.state !== "pending" || invite.expires_at.getTime() <= now)
        throw new BookingFailure("NOT_FOUND");
      if (actor.role === "manager" && invite.role === "manager") throw new AccessDenied();
      const expiry = new Date(now + 7 * day);
      await connection.query(
        "UPDATE workspace_invitations SET token_hash=$3,expires_at=$4,updated_at=$5 WHERE organization_id=$1 AND id=$2 AND state='pending'",
        [organizationId, invitationId, tokenDigest(token), expiry, new Date(now)],
      );
      await connection.query(
        "INSERT INTO workspace_events(id,organization_id,actor_user_id,action) VALUES($1,$2,$3,'workspace.invitation-resent')",
        [randomUUID(), organizationId, identity.userId],
      );
      await appendTenantAudit(connection, {
        organizationId,
        actorUserId: identity.userId,
        permission: "members:invite",
        operationId: randomUUID(),
        action: "workspace.invitation-resent",
        reason: "user-requested",
        outcome: "success",
        before: { id: invite.id, status: invite.state },
        after: { id: invite.id, status: "pending" },
      });
      const refreshed = { ...invite, expires_at: expiry };
      return { ...publicInvitation(refreshed), token, created: true };
    },
    identity.userId,
  );
}

export async function revokeWorkspaceInvitation(
  pool: TransactionPool,
  organizationId: string,
  invitationId: string,
  identity: Identity,
  now = Date.now(),
) {
  if (!uuid.test(organizationId) || !uuid.test(invitationId) || !Number.isFinite(now))
    throw new BookingFailure("INVALID");
  return inTenantTransaction(
    pool,
    organizationId,
    async (connection) => {
      const actor = await lockWorkspaceAndAuthorize(connection, identity, organizationId, now);
      await requireVerifiedIdentity(connection, identity.userId);
      const [invite] = await rows<InvitationRow>(
        connection,
        "SELECT id,intended_email,role,state,expires_at,request_hash FROM workspace_invitations WHERE organization_id=$1 AND id=$2 FOR UPDATE",
        [organizationId, invitationId],
      );
      if (!invite) throw new BookingFailure("NOT_FOUND");
      if (actor.role === "manager" && invite.role === "manager") throw new AccessDenied();
      if (invite.state === "pending") {
        const expired = invite.expires_at.getTime() <= now;
        await connection.query(
          "UPDATE workspace_invitations SET state=$3,updated_at=$4 WHERE organization_id=$1 AND id=$2 AND state='pending'",
          [organizationId, invitationId, expired ? "expired" : "revoked", new Date(now)],
        );
        if (!expired)
          await connection.query(
            "INSERT INTO workspace_events(id,organization_id,actor_user_id,action) VALUES($1,$2,$3,'workspace.invitation-revoked')",
            [randomUUID(), organizationId, identity.userId],
          );
        await appendTenantAudit(connection, {
          organizationId,
          actorUserId: identity.userId,
          permission: "members:invite",
          operationId: randomUUID(),
          action: expired ? "workspace.invitation-expired" : "workspace.invitation-revoked",
          reason: "user-requested",
          outcome: "success",
          before: { id: invite.id, status: "pending" },
          after: { id: invite.id, status: expired ? "expired" : "revoked" },
        });
        invite.state = expired ? "expired" : "revoked";
      }
      return publicInvitation(invite);
    },
    identity.userId,
  );
}

export async function acceptWorkspaceInvitation(
  pool: TransactionPool,
  organizationId: string,
  identity: Identity,
  emailInput: string,
  token: string,
  now = Date.now(),
) {
  if (
    !uuid.test(organizationId) ||
    typeof emailInput !== "string" ||
    !isAccountEmail(emailInput) ||
    typeof token !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(token) ||
    !Number.isFinite(now)
  )
    throw new BookingFailure("NOT_FOUND");
  const email = emailInput.trim().toLowerCase();
  return inTenantTransaction(
    pool,
    organizationId,
    async (connection) => {
      await requireVerifiedIdentity(connection, identity.userId);
      const [user] = await rows<{ email: string }>(
        connection,
        'SELECT email FROM "user" WHERE id=$1',
        [identity.userId],
      );
      if (!user || user.email.trim().toLowerCase() !== email) throw new AccessDenied();
      const workspace = await rows(
        connection,
        "SELECT id FROM organizations WHERE id=$1 FOR UPDATE",
        [organizationId],
      );
      if (!workspace.length) throw new BookingFailure("NOT_FOUND");
      const [invite] = await rows<InvitationRow>(
        connection,
        "SELECT id,intended_email,role,state,expires_at,request_hash,accepted_by FROM workspace_invitations WHERE organization_id=$1 AND token_hash=$2 FOR UPDATE",
        [organizationId, tokenDigest(token)],
      );
      if (!invite) throw new BookingFailure("NOT_FOUND");
      if (invite.state === "accepted" && invite.accepted_by === identity.userId)
        return { workspaceId: organizationId, role: invite.role, replayed: true };
      if (
        invite.state !== "pending" ||
        invite.expires_at.getTime() <= now ||
        invite.intended_email !== email
      )
        throw new BookingFailure("NOT_FOUND");
      const existing = await rows(
        connection,
        "SELECT user_id FROM memberships WHERE organization_id=$1 AND user_id=$2 FOR UPDATE",
        [organizationId, identity.userId],
      );
      if (existing.length) throw new BookingFailure("CONFLICT");
      await connection.query(
        "INSERT INTO memberships(organization_id,user_id,role,active) VALUES($1,$2,$3,true)",
        [organizationId, identity.userId, invite.role],
      );
      await connection.query(
        "UPDATE workspace_invitations SET state='accepted',accepted_by=$3,accepted_at=$4,updated_at=$4 WHERE organization_id=$1 AND id=$2 AND state='pending'",
        [organizationId, invite.id, identity.userId, new Date(now)],
      );
      await connection.query(
        "INSERT INTO workspace_events(id,organization_id,actor_user_id,action) VALUES($1,$2,$3,'workspace.invitation-accepted')",
        [randomUUID(), organizationId, identity.userId],
      );
      await appendTenantAudit(connection, {
        organizationId,
        actorUserId: identity.userId,
        permission: "members:invite",
        operationId: randomUUID(),
        action: "workspace.invitation-accepted",
        reason: "user-requested",
        outcome: "success",
        before: { id: invite.id, status: "pending" },
        after: { id: invite.id, status: "accepted" },
      });
      await connection.query(
        "INSERT INTO outbox(id,organization_id,kind,aggregate_id,payload) VALUES($1,$2,'workspace.invitation-accepted',$3,$4)",
        [randomUUID(), organizationId, invite.id, JSON.stringify({ invitationId: invite.id })],
      );
      return { workspaceId: organizationId, role: invite.role, replayed: false };
    },
    identity.userId,
  );
}
