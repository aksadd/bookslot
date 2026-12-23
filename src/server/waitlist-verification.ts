import { createHash, randomBytes, timingSafeEqual, randomUUID } from "node:crypto";
import { BookingFailure, rows } from "./booking-contract.ts";
import { CommandFailure } from "./command-errors.ts";
import { requireWorkspacePermission, type Identity, type Membership } from "./authorization.ts";
import {
  inTenantTransaction,
  type TransactionConnection,
  type TransactionPool,
} from "./transaction.ts";

const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const token = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const constantTimeHex = (a: string, b: string) => {
  const left = Buffer.from(a, "hex"),
    right = Buffer.from(b, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
};

async function authorizeEntry(
  connection: TransactionConnection,
  organizationId: string,
  identity: Identity,
  now: number,
) {
  const [member] = await rows<Membership>(
    connection,
    `SELECT user_id AS "userId",organization_id::text AS "organizationId",role,active,staff_id::text AS "staffId"
     FROM memberships WHERE organization_id=$1 AND user_id=$2 FOR SHARE`,
    [organizationId, identity.userId],
  );
  const actor = requireWorkspacePermission(
    identity,
    member ?? null,
    organizationId,
    "appointments:write",
    now,
  );
  if (actor.role === "staff" && !member?.staffId)
    throw new CommandFailure("RULE_REJECTED", "Assign a staff resource first.");
  return { actor, member };
}

async function audit(
  connection: TransactionConnection,
  organizationId: string,
  actorUserId: string | null,
  entryId: string,
  event: string,
  version: number,
) {
  const operationId = randomUUID();
  await connection.query(
    "INSERT INTO workspace_events(id,organization_id,actor_user_id,action) VALUES($1,$2,$3,$4)",
    [randomUUID(), organizationId, actorUserId, event],
  );
  await connection.query(
    "INSERT INTO outbox(id,organization_id,kind,aggregate_id,payload) VALUES($1,$2,$3,$4,$5)",
    [
      randomUUID(),
      organizationId,
      `${event}.v${version}`,
      entryId,
      JSON.stringify({ version, operationId }),
    ],
  );
}

async function lockWorkspace(connection: TransactionConnection, organizationId: string) {
  const [workspace] = await rows<{ version: number }>(
    connection,
    "SELECT version FROM organizations WHERE id=$1 FOR UPDATE",
    [organizationId],
  );
  if (!workspace) throw new BookingFailure("NOT_FOUND");
  return workspace.version;
}

async function bumpWorkspace(connection: TransactionConnection, organizationId: string) {
  const [workspace] = await rows<{ version: number }>(
    connection,
    "UPDATE organizations SET version=version+1 WHERE id=$1 RETURNING version",
    [organizationId],
  );
  if (!workspace) throw new BookingFailure("NOT_FOUND");
  return workspace.version;
}

/** The capability is returned once to an authorized workspace member; only its digest is stored. */
export async function issueWaitlistVerificationLink(
  pool: TransactionPool,
  organizationId: string,
  entryId: string,
  identity: Identity,
  origin: string,
  now = Date.now(),
) {
  if (!uuid(organizationId) || !uuid(entryId) || !Number.isFinite(now))
    throw new BookingFailure("INVALID");
  const secret = randomBytes(32).toString("base64url");
  return inTenantTransaction(
    pool,
    organizationId,
    async (connection) => {
      await lockWorkspace(connection, organizationId);
      const { actor, member } = await authorizeEntry(connection, organizationId, identity, now);
      const [entry] = await rows<{
        state: string;
        version: number;
        staff_id: string | null;
        contact_consent_at: Date | null;
        contact_verified_at: Date | null;
      }>(
        connection,
        "SELECT state,version,staff_id,contact_consent_at,contact_verified_at FROM waitlist_entries WHERE organization_id=$1 AND id=$2 FOR UPDATE",
        [organizationId, entryId],
      );
      if (!entry || (actor.role === "staff" && entry.staff_id !== member?.staffId))
        throw new BookingFailure("NOT_FOUND");
      if (entry.state !== "active" || !entry.contact_consent_at)
        throw new CommandFailure(
          "RULE_REJECTED",
          "A current consented waitlist entry is required.",
        );
      if (entry.contact_verified_at) return { verified: true, alreadyVerified: true };
      const expiry = new Date(now + 60 * 60_000);
      const version = entry.version + 1;
      await connection.query(
        `UPDATE waitlist_entries SET contact_verification_hash=$3,contact_verification_expires_at=$4,
          version=$5,updated_at=$6 WHERE organization_id=$1 AND id=$2`,
        [organizationId, entryId, digest(secret), expiry, version, new Date(now)],
      );
      await bumpWorkspace(connection, organizationId);
      await audit(
        connection,
        organizationId,
        identity.userId,
        entryId,
        "waitlist.contact-verification-issued",
        version,
      );
      const link = new URL("/waitlist/verify", origin);
      link.hash = new URLSearchParams({
        workspace: organizationId,
        entry: entryId,
        token: secret,
      }).toString();
      return {
        verified: false,
        verificationUrl: link.toString(),
        expiresAt: expiry.getTime(),
        version,
      };
    },
    identity.userId,
  );
}

/** A fragment token proves possession of the privately shared contact-verification link. */
export async function verifyWaitlistContact(
  pool: TransactionPool,
  organizationId: string,
  entryId: string,
  suppliedToken: string,
  now = Date.now(),
) {
  if (!uuid(organizationId) || !uuid(entryId) || !token(suppliedToken) || !Number.isFinite(now))
    throw new BookingFailure("NOT_FOUND");
  const suppliedDigest = digest(suppliedToken);
  return inTenantTransaction(pool, organizationId, async (connection) => {
    const workspaceVersion = await lockWorkspace(connection, organizationId);
    const [entry] = await rows<{
      state: string;
      version: number;
      contact_consent_at: Date | null;
      contact_verified_at: Date | null;
      contact_verification_hash: string | null;
      contact_verification_expires_at: Date | null;
    }>(
      connection,
      `SELECT state,version,contact_consent_at,contact_verified_at,contact_verification_hash,contact_verification_expires_at
       FROM waitlist_entries WHERE organization_id=$1 AND id=$2 FOR UPDATE`,
      [organizationId, entryId],
    );
    if (
      !entry ||
      !entry.contact_consent_at ||
      !entry.contact_verification_hash ||
      !constantTimeHex(entry.contact_verification_hash, suppliedDigest)
    )
      throw new BookingFailure("NOT_FOUND");
    if (entry.contact_verified_at) return { verified: true, replayed: true };
    if (entry.state !== "active") throw new BookingFailure("NOT_FOUND");
    if (
      !entry.contact_verification_expires_at ||
      entry.contact_verification_expires_at.getTime() <= now
    )
      return { verified: false, expired: true };
    const [verification] = await rows<{ verified: boolean }>(
      connection,
      "SELECT bookslot_verify_waitlist_contact($1,$2,$3,$4) AS verified",
      [organizationId, entryId, suppliedDigest, new Date(now)],
    );
    if (!verification?.verified) throw new BookingFailure("NOT_FOUND");
    const version = entry.version + 1;
    await connection.query("UPDATE organizations SET version=version+1 WHERE id=$1", [
      organizationId,
    ]);
    await audit(connection, organizationId, null, entryId, "waitlist.contact-verified", version);
    return { verified: true, replayed: false, workspaceVersion: workspaceVersion + 1 };
  });
}
