export type WorkspaceRole = "owner" | "manager" | "staff" | "viewer";
export type Permission =
  | "appointments:read"
  | "appointments:write"
  | "business:write"
  | "members:invite"
  | "members:write"
  | "audit:read";
export type Identity = { userId: string; sessionId: string; expiresAt: number; revoked: boolean };
export type Membership = {
  userId: string;
  organizationId: string;
  role: WorkspaceRole;
  active: boolean;
  staffId?: string | null;
};

const permissions: Record<WorkspaceRole, readonly Permission[]> = {
  owner: [
    "appointments:read",
    "appointments:write",
    "business:write",
    "members:invite",
    "members:write",
    "audit:read",
  ],
  manager: ["appointments:read", "appointments:write", "business:write", "members:invite"],
  staff: ["appointments:read", "appointments:write"],
  viewer: ["appointments:read"],
};

export class AccessDenied extends Error {
  constructor() {
    super("Access denied");
    this.name = "AccessDenied";
  }
}

/** Inputs must come from the server session adapter and database, never client claims. */
export function requireWorkspacePermission(
  identity: Identity | null,
  membership: Membership | null,
  organizationId: string,
  permission: Permission,
  now = Date.now(),
): { userId: string; organizationId: string; role: WorkspaceRole } {
  if (
    !identity ||
    !identity.userId ||
    !identity.sessionId ||
    identity.revoked ||
    !Number.isFinite(identity.expiresAt) ||
    identity.expiresAt <= now ||
    !membership?.active ||
    membership.userId !== identity.userId ||
    membership.organizationId !== organizationId ||
    !organizationId ||
    !Object.hasOwn(permissions, membership.role) ||
    !permissions[membership.role]?.includes(permission)
  )
    throw new AccessDenied();
  return { userId: identity.userId, organizationId, role: membership.role };
}

/** Platform grants are deliberately independent of workspace ownership. */
export function requirePlatformPermission(
  identity: Identity | null,
  grant: { userId: string; active: boolean } | null,
  reauthenticatedAt: number,
  now = Date.now(),
) {
  if (
    !identity ||
    identity.revoked ||
    !identity.userId ||
    !identity.sessionId ||
    !Number.isFinite(identity.expiresAt) ||
    identity.expiresAt <= now ||
    !grant?.active ||
    grant.userId !== identity.userId ||
    !Number.isFinite(reauthenticatedAt) ||
    reauthenticatedAt > now ||
    now - reauthenticatedAt > 5 * 60_000
  )
    throw new AccessDenied();
  return identity.userId;
}
