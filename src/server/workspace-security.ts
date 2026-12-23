import { randomUUID } from "node:crypto";
import { BookingFailure, rows } from "./booking.ts";
import {
  AccessDenied,
  requireWorkspacePermission,
  type Identity,
  type Membership,
} from "./authorization.ts";
import { CommandFailure } from "./command-errors.ts";
import { requireVerifiedIdentity } from "./identity-verification.ts";
import { inTenantTransaction, type TransactionPool } from "./transaction.ts";
import { appendTenantAudit } from "./tenant-audit.ts";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function workspaceOwnerMfaPolicy(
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
      const [workspace] = await rows<{ owner_mfa_required: boolean; version: number }>(
        connection,
        "SELECT owner_mfa_required,version FROM organizations WHERE id=$1",
        [organizationId],
      );
      if (!workspace) throw new BookingFailure("NOT_FOUND");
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
      const actor = requireWorkspacePermission(
        identity,
        membership
          ? {
              userId: membership.user_id,
              organizationId: membership.organization_id,
              role: membership.role as Membership["role"],
              active: membership.active,
            }
          : null,
        organizationId,
        "business:write",
        now,
      );
      if (actor.role !== "owner") throw new AccessDenied();
      await requireVerifiedIdentity(connection, identity.userId);
      return {
        ownerMfaRequired: workspace.owner_mfa_required,
        version: workspace.version,
      };
    },
    identity.userId,
  );
}

export async function setWorkspaceOwnerMfaPolicy(
  pool: TransactionPool,
  organizationId: string,
  identity: Identity,
  input: { required: unknown; expectedVersion: unknown },
  now = Date.now(),
) {
  if (
    !uuid.test(organizationId) ||
    typeof input.required !== "boolean" ||
    !Number.isInteger(input.expectedVersion) ||
    Number(input.expectedVersion) < 1 ||
    !Number.isFinite(now)
  )
    throw new BookingFailure("INVALID");
  return inTenantTransaction(
    pool,
    organizationId,
    async (connection) => {
      const [workspace] = await rows<{
        owner_mfa_required: boolean;
        version: number;
      }>(
        connection,
        "SELECT owner_mfa_required,version FROM organizations WHERE id=$1 FOR UPDATE",
        [organizationId],
      );
      if (!workspace) throw new BookingFailure("NOT_FOUND");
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
      const actor = requireWorkspacePermission(
        identity,
        membership
          ? {
              userId: membership.user_id,
              organizationId: membership.organization_id,
              role: membership.role as Membership["role"],
              active: membership.active,
            }
          : null,
        organizationId,
        "business:write",
        now,
      );
      if (actor.role !== "owner") throw new AccessDenied();
      await requireVerifiedIdentity(connection, identity.userId);
      if (workspace.version !== input.expectedVersion)
        throw new CommandFailure(
          "VERSION_CONFLICT",
          "Workspace security settings changed. Refresh before saving.",
          workspace.version,
        );
      if (workspace.owner_mfa_required === input.required)
        return {
          ownerMfaRequired: workspace.owner_mfa_required,
          version: workspace.version,
          sessionsRevoked: 0,
          changed: false,
        };

      let sessionsRevoked = 0;
      if (input.required) {
        const owners = await rows<{
          user_id: string;
          enabled: boolean;
          verified: boolean | null;
        }>(
          connection,
          `SELECT m.user_id,u."twoFactorEnabled" AS enabled,t.verified
           FROM memberships m JOIN "user" u ON u.id=m.user_id
           LEFT JOIN "twoFactor" t ON t."userId"=u.id
           WHERE m.organization_id=$1 AND m.active AND m.role='owner'
           ORDER BY m.user_id FOR UPDATE OF m,u`,
          [organizationId],
        );
        if (
          !owners.length ||
          owners.some((owner) => owner.enabled !== true || owner.verified !== true)
        )
          throw new CommandFailure(
            "RULE_REJECTED",
            "Every active workspace owner must finish two-factor setup before this policy can be enabled.",
          );
        const ownerIds = owners.map((owner) => owner.user_id);
        sessionsRevoked = (
          await rows<{ id: string }>(
            connection,
            'DELETE FROM "session" WHERE "userId"=ANY($1::text[]) RETURNING id',
            [ownerIds],
          )
        ).length;
      }
      const [updated] = await rows<{ version: number }>(
        connection,
        "UPDATE organizations SET owner_mfa_required=$2,version=version+1 WHERE id=$1 RETURNING version",
        [organizationId, input.required],
      );
      if (!updated) throw new BookingFailure("NOT_FOUND");
      await connection.query(
        "INSERT INTO workspace_events(id,organization_id,actor_user_id,action) VALUES($1,$2,$3,$4)",
        [
          randomUUID(),
          organizationId,
          identity.userId,
          input.required ? "workspace.owner-mfa-required" : "workspace.owner-mfa-optional",
        ],
      );
      await connection.query(
        "INSERT INTO outbox(id,organization_id,kind,aggregate_id,payload) VALUES($1,$2,'workspace.security-changed',$3,$4)",
        [
          randomUUID(),
          organizationId,
          randomUUID(),
          JSON.stringify({
            workspaceId: organizationId,
            ownerMfaRequired: input.required,
            version: updated.version,
          }),
        ],
      );
      await appendTenantAudit(connection, {
        organizationId,
        actorUserId: identity.userId,
        permission: "business:write",
        operationId: randomUUID(),
        action: input.required ? "workspace.owner-mfa-required" : "workspace.owner-mfa-optional",
        reason: "user-requested",
        outcome: "success",
        before: {
          id: organizationId,
          version: workspace.version,
          status: workspace.owner_mfa_required ? "required" : "optional",
        },
        after: {
          id: organizationId,
          version: updated.version,
          status: input.required ? "required" : "optional",
        },
      });
      return {
        ownerMfaRequired: input.required,
        version: updated.version,
        sessionsRevoked,
        changed: true,
      };
    },
    identity.userId,
  );
}

export async function ownerMfaPolicyRequiredForUser(pool: TransactionPool, userId: string) {
  if (typeof userId !== "string" || !userId) return false;
  return inTenantTransaction(
    pool,
    "user-list",
    async (connection) => {
      const [result] = await rows<{ required: boolean }>(
        connection,
        `SELECT EXISTS (
         SELECT 1 FROM memberships m
         JOIN organizations o ON o.id=m.organization_id
         WHERE m.user_id=$1 AND m.active AND m.role='owner' AND o.owner_mfa_required
       ) AS required`,
        [userId],
      );
      return result?.required === true;
    },
    userId,
  );
}
