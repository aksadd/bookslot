import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { BookingFailure, rows } from "./booking-contract.ts";
import { CommandFailure } from "./command-errors.ts";
import { requireWorkspacePermission, type Identity, type Membership } from "./authorization.ts";
import {
  inTenantTransaction,
  type TransactionConnection,
  type TransactionPool,
} from "./transaction.ts";
import { customerForBooking } from "./customer-booking.ts";
import { isRecord, onlyKeys } from "./request-guard.ts";
import type { Preferences } from "../lib/bookslot/types.ts";
import { requireUnambiguousInstant } from "../lib/bookslot/instants.ts";

const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const token = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const matches = (a: string, b: string) => {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
};

type Workspace = {
  version: number;
  timezone: string;
  published: boolean;
  preferences: Preferences;
};
type SlotRecord = {
  id: string;
  staff_id: string;
  service_id: string;
  status: string;
  starts_at: Date;
  ends_at: Date;
  busy_until: Date;
  local_date: string;
  local_time: string;
  timezone: string;
  buffer_minutes: number;
  service_snapshot: Record<string, unknown>;
};

async function manager(
  connection: TransactionConnection,
  organizationId: string,
  identity: Identity,
  now: number,
) {
  const [membership] = await rows<Membership>(
    connection,
    `SELECT user_id AS "userId",organization_id::text AS "organizationId",role,active,staff_id::text AS "staffId"
     FROM memberships WHERE organization_id=$1 AND user_id=$2 FOR SHARE`,
    [organizationId, identity.userId],
  );
  const actor = requireWorkspacePermission(
    identity,
    membership ?? null,
    organizationId,
    "appointments:write",
    now,
  );
  if (actor.role === "staff" && !membership?.staffId)
    throw new CommandFailure("RULE_REJECTED", "Assign a staff resource first.");
  return { actor, membership };
}

async function lockWorkspace(connection: TransactionConnection, organizationId: string) {
  const [workspace] = await rows<Workspace>(
    connection,
    "SELECT version,timezone,published,preferences FROM organizations WHERE id=$1 FOR UPDATE",
    [organizationId],
  );
  if (!workspace) throw new BookingFailure("NOT_FOUND");
  return workspace;
}

async function bumpWorkspace(connection: TransactionConnection, organizationId: string) {
  const [result] = await rows<{ version: number }>(
    connection,
    "UPDATE organizations SET version=version+1 WHERE id=$1 RETURNING version",
    [organizationId],
  );
  if (!result) throw new BookingFailure("NOT_FOUND");
  return result.version;
}

async function logEvent(
  connection: TransactionConnection,
  organizationId: string,
  entryId: string,
  actorId: string | null,
  action: string,
  version: number,
) {
  const operationId = randomUUID();
  await connection.query(
    "INSERT INTO workspace_events(id,organization_id,actor_user_id,action) VALUES($1,$2,$3,$4)",
    [randomUUID(), organizationId, actorId, action],
  );
  await connection.query(
    "INSERT INTO outbox(id,organization_id,kind,aggregate_id,payload) VALUES($1,$2,$3,$4,$5)",
    [
      randomUUID(),
      organizationId,
      `${action}.v${version}`,
      entryId,
      JSON.stringify({ version, operationId }),
    ],
  );
}

function preferenceMinutes(preferences: Preferences) {
  const value = preferences.offerMinutes;
  return Number.isSafeInteger(value) && value >= 5 && value <= 1440 ? value : 15;
}

function validateIssue(
  input: unknown,
): asserts input is { entryId: string; originalAppointmentId: string; operationId: string } {
  if (
    !isRecord(input) ||
    !onlyKeys(input, ["entryId", "originalAppointmentId", "operationId"]) ||
    !uuid(input["entryId"]) ||
    !uuid(input["originalAppointmentId"]) ||
    !uuid(input["operationId"])
  )
    throw new BookingFailure("INVALID");
}

/** Issue a capacity-one hold for a cancelled slot and return its bearer capability once. */
export async function issueRecoveryOffer(
  pool: TransactionPool,
  organizationId: string,
  identity: Identity,
  input: unknown,
  origin: string,
  now = Date.now(),
) {
  if (!uuid(organizationId) || !Number.isFinite(now)) throw new BookingFailure("INVALID");
  validateIssue(input);
  const secret = randomBytes(32).toString("base64url");
  try {
    return await inTenantTransaction(
      pool,
      organizationId,
      async (connection) => {
        const workspace = await lockWorkspace(connection, organizationId);
        const { actor, membership } = await manager(connection, organizationId, identity, now);
        if (!workspace.published || workspace.preferences.waitlistRecovery !== true)
          throw new CommandFailure(
            "RULE_REJECTED",
            "Publish the workspace and enable Slot Rescue first.",
          );
        const [prior] = await rows<{
          id: string;
          waitlist_entry_id: string;
          original_appointment_id: string;
          state: string;
          expires_at: Date;
          version: number;
        }>(
          connection,
          "SELECT id,waitlist_entry_id,original_appointment_id,state,expires_at,version FROM waitlist_offers WHERE organization_id=$1 AND operation_id=$2 FOR UPDATE",
          [organizationId, input.operationId],
        );
        if (prior) {
          if (
            prior.waitlist_entry_id !== input.entryId ||
            prior.original_appointment_id !== input.originalAppointmentId
          )
            throw new CommandFailure(
              "OPERATION_CONFLICT",
              "This operation was used for another offer.",
            );
          const [priorEntry] = await rows<{
            state: string;
            staff_id: string | null;
            contact_consent_at: Date | null;
            contact_verified_at: Date | null;
          }>(
            connection,
            "SELECT state,staff_id,contact_consent_at,contact_verified_at FROM waitlist_entries WHERE organization_id=$1 AND id=$2 FOR UPDATE",
            [organizationId, prior.waitlist_entry_id],
          );
          const [priorSlot] = await rows<{ status: string; starts_at: Date; staff_id: string }>(
            connection,
            "SELECT status,starts_at,staff_id FROM appointments WHERE organization_id=$1 AND id=$2 FOR UPDATE",
            [organizationId, prior.original_appointment_id],
          );
          if (
            prior.state !== "issued" ||
            prior.expires_at.getTime() <= now ||
            priorEntry?.state !== "offered" ||
            !priorEntry.contact_consent_at ||
            !priorEntry.contact_verified_at ||
            (actor.role === "staff" &&
              (priorEntry.staff_id !== membership?.staffId ||
                priorSlot?.staff_id !== membership.staffId)) ||
            priorSlot?.status !== "Cancelled" ||
            priorSlot.starts_at.getTime() <= now
          )
            throw new CommandFailure(
              "RULE_REJECTED",
              "This offer operation has expired or was already resolved.",
            );
          const nextVersion = prior.version + 1;
          await connection.query(
            "UPDATE waitlist_offers SET token_hash=$3,version=$4 WHERE organization_id=$1 AND id=$2",
            [organizationId, prior.id, hash(secret), nextVersion],
          );
          const version = await bumpWorkspace(connection, organizationId);
          await logEvent(
            connection,
            organizationId,
            prior.waitlist_entry_id,
            identity.userId,
            "waitlist.offer-capability-rotated",
            nextVersion,
          );
          const link = new URL("/waitlist/offer", origin);
          link.hash = new URLSearchParams({
            workspace: organizationId,
            offer: prior.id,
            token: secret,
          }).toString();
          return {
            id: prior.id,
            url: link.toString(),
            expiresAt: prior.expires_at.getTime(),
            version: nextVersion,
            workspaceVersion: version,
            replayed: true,
          };
        }
        const [entry] = await rows<{
          id: string;
          state: string;
          version: number;
          service_id: string | null;
          staff_id: string | null;
          earliest_at: Date;
          latest_at: Date;
          contact_consent_at: Date | null;
          contact_verified_at: Date | null;
        }>(
          connection,
          `SELECT id,state,version,service_id,staff_id,earliest_at,latest_at,contact_consent_at,contact_verified_at
         FROM waitlist_entries WHERE organization_id=$1 AND id=$2 FOR UPDATE`,
          [organizationId, input.entryId],
        );
        if (!entry || (actor.role === "staff" && entry.staff_id !== membership?.staffId))
          throw new BookingFailure("NOT_FOUND");
        if (entry.state !== "active" || !entry.contact_consent_at || !entry.contact_verified_at)
          throw new CommandFailure(
            "RULE_REJECTED",
            "This active entry needs recorded consent and verified contact.",
          );
        const [slot] = await rows<SlotRecord>(
          connection,
          `SELECT id,staff_id,service_id,status,starts_at,ends_at,busy_until,local_date::text AS local_date,
          to_char(local_time,'HH24:MI') AS local_time,timezone,buffer_minutes,service_snapshot
         FROM appointments WHERE organization_id=$1 AND id=$2 FOR UPDATE`,
          [organizationId, input.originalAppointmentId],
        );
        if (!slot || slot.status !== "Cancelled" || slot.starts_at.getTime() <= now)
          throw new CommandFailure(
            "RULE_REJECTED",
            "Only an upcoming cancelled appointment can be offered.",
          );
        if (
          (entry.service_id && entry.service_id !== slot.service_id) ||
          (entry.staff_id && entry.staff_id !== slot.staff_id) ||
          slot.starts_at < entry.earliest_at ||
          slot.starts_at > entry.latest_at
        )
          throw new CommandFailure(
            "RULE_REJECTED",
            "The released time does not match this customer's request.",
          );
        const [slotAction] = await rows<{ skipped: boolean; returned: boolean }>(
          connection,
          `SELECT
            EXISTS(SELECT 1 FROM waitlist_slot_actions x WHERE x.organization_id=$1
              AND x.original_appointment_id=$2 AND x.waitlist_entry_id=$3 AND x.action='skip-candidate') AS skipped,
            EXISTS(SELECT 1 FROM waitlist_slot_actions x WHERE x.organization_id=$1
              AND x.original_appointment_id=$2 AND x.action='return-public') AS returned`,
          [organizationId, slot.id, entry.id],
        );
        if (slotAction?.returned)
          throw new CommandFailure(
            "RULE_REJECTED",
            "This time was returned to public availability and is no longer offered through Slot Rescue.",
          );
        if (slotAction?.skipped)
          throw new CommandFailure(
            "RULE_REJECTED",
            "This customer was skipped for this released time.",
          );
        if (actor.role === "staff" && slot.staff_id !== membership?.staffId)
          throw new BookingFailure("NOT_FOUND");
        const [occupied] = await rows<{ present: boolean }>(
          connection,
          `SELECT EXISTS(SELECT 1 FROM appointments WHERE organization_id=$1 AND staff_id=$2
          AND id<>$3 AND status NOT IN ('Cancelled','No-show') AND tstzrange(starts_at,busy_until,'[)') && tstzrange($4,$5,'[)')) AS present`,
          [organizationId, slot.staff_id, slot.id, slot.starts_at, slot.busy_until],
        );
        if (occupied?.present)
          throw new CommandFailure("RULE_REJECTED", "This time is already booked.");
        const expiry = new Date(
          Math.min(
            now + preferenceMinutes(workspace.preferences) * 60_000,
            slot.starts_at.getTime(),
          ),
        );
        if (expiry.getTime() <= now)
          throw new CommandFailure("RULE_REJECTED", "This time is too close to offer safely.");
        const offerId = randomUUID();
        await connection.query(
          `INSERT INTO waitlist_offers(organization_id,id,waitlist_entry_id,original_appointment_id,token_hash,expires_at,created_by_user_id,operation_id,created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [
            organizationId,
            offerId,
            entry.id,
            slot.id,
            hash(secret),
            expiry,
            identity.userId,
            input.operationId,
            new Date(now),
          ],
        );
        await connection.query(
          "INSERT INTO outbox(id,organization_id,kind,aggregate_id,payload) VALUES($1,$2,'slot-rescue.expire',$3,$4)",
          [
            randomUUID(),
            organizationId,
            offerId,
            JSON.stringify({ version: 1, operationId: input.operationId }),
          ],
        );
        const entryVersion = entry.version + 1;
        await connection.query(
          "UPDATE waitlist_entries SET state='offered',version=$3,updated_at=$4 WHERE organization_id=$1 AND id=$2",
          [organizationId, entry.id, entryVersion, new Date(now)],
        );
        const version = await bumpWorkspace(connection, organizationId);
        await logEvent(
          connection,
          organizationId,
          entry.id,
          identity.userId,
          "waitlist.offer-issued",
          entryVersion,
        );
        const link = new URL("/waitlist/offer", origin);
        link.hash = new URLSearchParams({
          workspace: organizationId,
          offer: offerId,
          token: secret,
        }).toString();
        return {
          id: offerId,
          url: link.toString(),
          expiresAt: expiry.getTime(),
          version,
          workspaceVersion: version,
        };
      },
      identity.userId,
    );
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "23505")
      throw new CommandFailure(
        "RULE_REJECTED",
        "An active offer already holds this slot or waitlist entry.",
      );
    throw error;
  }
}

type PublicOfferInput = {
  workspaceId: string;
  offerId: string;
  token: string;
  action: "read" | "accept" | "decline";
};
function validatePublicInput(input: unknown): asserts input is PublicOfferInput {
  if (
    !isRecord(input) ||
    !onlyKeys(input, ["workspaceId", "offerId", "token", "action"]) ||
    !uuid(input["workspaceId"]) ||
    !uuid(input["offerId"]) ||
    !token(input["token"]) ||
    !["read", "accept", "decline"].includes(String(input["action"]))
  )
    throw new BookingFailure("NOT_FOUND");
}

/** A public link can read its own offer, accept it once, or decline it. */
export async function respondToRecoveryOffer(
  pool: TransactionPool,
  input: unknown,
  now = Date.now(),
) {
  validatePublicInput(input);
  return inTenantTransaction(pool, input.workspaceId, async (connection) => {
    const workspace = await lockWorkspace(connection, input.workspaceId);
    const [offer] = await rows<{
      id: string;
      state: string;
      token_hash: string;
      expires_at: Date;
      original_appointment_id: string;
      waitlist_entry_id: string;
      accepted_appointment_id: string | null;
    }>(
      connection,
      "SELECT id,state,token_hash,expires_at,original_appointment_id,waitlist_entry_id,accepted_appointment_id FROM waitlist_offers WHERE organization_id=$1 AND id=$2 FOR UPDATE",
      [input.workspaceId, input.offerId],
    );
    if (!offer || !matches(offer.token_hash, hash(input.token)))
      throw new BookingFailure("NOT_FOUND");
    if (offer.state === "accepted")
      return { state: "accepted", appointmentId: offer.accepted_appointment_id, replayed: true };
    if (offer.state !== "issued") return { state: offer.state, replayed: true };
    if (offer.expires_at.getTime() <= now) {
      await expireOffer(connection, input.workspaceId, offer, now);
      return { state: "expired", replayed: false };
    }
    const [entry] = await rows<{
      state: string;
      version: number;
      customer_id: string;
      service_id: string | null;
      staff_id: string | null;
      earliest_at: Date;
      latest_at: Date;
      contact_consent_at: Date | null;
      contact_verified_at: Date | null;
      name: string;
      email: string;
      phone: string;
    }>(
      connection,
      `SELECT w.state,w.version,w.customer_id,w.service_id,w.staff_id,w.earliest_at,w.latest_at,w.contact_consent_at,w.contact_verified_at,
         c.name,c.email_normalized AS email,c.phone
       FROM waitlist_entries w JOIN customers c ON c.organization_id=w.organization_id AND c.id=w.customer_id
       WHERE w.organization_id=$1 AND w.id=$2 FOR UPDATE OF w`,
      [input.workspaceId, offer.waitlist_entry_id],
    );
    if (
      !entry ||
      entry.state !== "offered" ||
      !entry.contact_consent_at ||
      !entry.contact_verified_at
    )
      throw new BookingFailure("NOT_FOUND");
    const [slot] = await rows<SlotRecord>(
      connection,
      `SELECT id,staff_id,service_id,status,starts_at,ends_at,busy_until,local_date::text AS local_date,
        to_char(local_time,'HH24:MI') AS local_time,timezone,buffer_minutes,service_snapshot
       FROM appointments WHERE organization_id=$1 AND id=$2 FOR UPDATE`,
      [input.workspaceId, offer.original_appointment_id],
    );
    if (
      !slot ||
      slot.status !== "Cancelled" ||
      slot.starts_at.getTime() <= now ||
      (entry.service_id && entry.service_id !== slot.service_id) ||
      (entry.staff_id && entry.staff_id !== slot.staff_id) ||
      slot.starts_at < entry.earliest_at ||
      slot.starts_at > entry.latest_at ||
      !workspace.published ||
      workspace.preferences.waitlistRecovery !== true
    )
      throw new CommandFailure("RULE_REJECTED", "This offer is no longer available.");
    if (input.action === "read")
      return {
        state: "issued",
        expiresAt: offer.expires_at.getTime(),
        date: slot.local_date,
        time: slot.local_time,
        timezone: slot.timezone,
        duration: Math.round((slot.ends_at.getTime() - slot.starts_at.getTime()) / 60_000),
        service:
          typeof slot.service_snapshot?.["name"] === "string"
            ? slot.service_snapshot["name"]
            : "Appointment",
      };
    if (input.action === "decline") {
      await connection.query(
        "UPDATE waitlist_offers SET state='declined',version=version+1,resolved_at=$3 WHERE organization_id=$1 AND id=$2",
        [input.workspaceId, offer.id, new Date(now)],
      );
      await connection.query(
        "UPDATE waitlist_entries SET state='active',version=version+1,updated_at=$3 WHERE organization_id=$1 AND id=$2",
        [input.workspaceId, offer.waitlist_entry_id, new Date(now)],
      );
      await bumpWorkspace(connection, input.workspaceId);
      await logEvent(
        connection,
        input.workspaceId,
        offer.waitlist_entry_id,
        null,
        "waitlist.offer-declined",
        entry.version + 1,
      );
      await connection.query(
        "INSERT INTO outbox(id,organization_id,kind,aggregate_id,payload) VALUES($1,$2,$3,$4,$5)",
        [
          randomUUID(),
          input.workspaceId,
          `slot-rescue.advance.${offer.id}`,
          offer.original_appointment_id,
          JSON.stringify({ version: entry.version + 1, operationId: randomUUID() }),
        ],
      );
      return { state: "declined", replayed: false };
    }
    const service = await rows<{
      duration: number;
      buffer: number;
      capacity: number;
      configuration: { name?: string };
    }>(
      connection,
      "SELECT duration,buffer,capacity,configuration FROM services WHERE organization_id=$1 AND id=$2 AND enabled",
      [input.workspaceId, slot.service_id],
    );
    const chosen = service[0];
    if (!chosen || chosen.capacity !== 1) throw new BookingFailure("INTEGRATION_REQUIRED");
    const start = requireUnambiguousInstant(slot.local_date, slot.local_time, slot.timezone);
    if (start !== slot.starts_at.getTime()) throw new BookingFailure("CONFLICT");
    const customer = await customerForBooking(connection, input.workspaceId, {
      name: entry.name,
      email: entry.email,
      phone: entry.phone,
    });
    const appointmentId = randomUUID();
    const idempotencyKey = randomUUID();
    const requestHash = hash(`${offer.id}:${input.token}`);
    await connection.query(
      `INSERT INTO appointments(organization_id,id,staff_id,service_id,customer_name,customer_email,starts_at,ends_at,busy_until,local_date,local_time,timezone,status,idempotency_key,request_hash,customer_phone,notes,buffer_minutes,service_snapshot,customer_id,original_id)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'Confirmed',$13,$14,$15,'',$16,$17,$18,$19)`,
      [
        input.workspaceId,
        appointmentId,
        slot.staff_id,
        slot.service_id,
        customer.name,
        customer.email,
        slot.starts_at,
        slot.ends_at,
        slot.busy_until,
        slot.local_date,
        slot.local_time,
        slot.timezone,
        idempotencyKey,
        requestHash,
        customer.phone || "",
        slot.buffer_minutes,
        JSON.stringify(slot.service_snapshot),
        customer.id,
        slot.id,
      ],
    );
    await connection.query(
      "INSERT INTO appointment_history(id,organization_id,appointment_id,actor,action,metadata) VALUES($1,$2,$3,'customer','slot-rescue-accepted',$4)",
      [randomUUID(), input.workspaceId, appointmentId, JSON.stringify({ originalId: slot.id })],
    );
    await connection.query(
      "INSERT INTO outbox(id,organization_id,kind,aggregate_id,payload) VALUES($1,$2,'appointment.created',$3,$4)",
      [
        randomUUID(),
        input.workspaceId,
        appointmentId,
        JSON.stringify({ source: "slot-rescue", originalId: slot.id }),
      ],
    );
    await connection.query(
      "INSERT INTO workspace_events(id,organization_id,actor_user_id,action) VALUES($1,$2,NULL,'appointment.created')",
      [randomUUID(), input.workspaceId],
    );
    await connection.query(
      "UPDATE waitlist_offers SET state='accepted',version=version+1,accepted_appointment_id=$3,resolved_at=$4 WHERE organization_id=$1 AND id=$2",
      [input.workspaceId, offer.id, appointmentId, new Date(now)],
    );
    await connection.query(
      "UPDATE waitlist_entries SET state='fulfilled',version=version+1,updated_at=$3 WHERE organization_id=$1 AND id=$2",
      [input.workspaceId, offer.waitlist_entry_id, new Date(now)],
    );
    await bumpWorkspace(connection, input.workspaceId);
    await logEvent(
      connection,
      input.workspaceId,
      offer.waitlist_entry_id,
      null,
      "waitlist.offer-accepted",
      entry.version + 1,
    );
    return { state: "accepted", appointmentId, replayed: false };
  });
}

async function expireOffer(
  connection: TransactionConnection,
  organizationId: string,
  offer: { id: string; waitlist_entry_id: string; original_appointment_id: string },
  now: number,
) {
  await connection.query(
    "UPDATE waitlist_offers SET state='expired',version=version+1,resolved_at=$3 WHERE organization_id=$1 AND id=$2 AND state='issued'",
    [organizationId, offer.id, new Date(now)],
  );
  const [entry] = await rows<{ version: number }>(
    connection,
    "UPDATE waitlist_entries SET state='active',version=version+1,updated_at=$3 WHERE organization_id=$1 AND id=$2 AND state='offered' RETURNING version",
    [organizationId, offer.waitlist_entry_id, new Date(now)],
  );
  await bumpWorkspace(connection, organizationId);
  await logEvent(
    connection,
    organizationId,
    offer.waitlist_entry_id,
    null,
    "waitlist.offer-expired",
    entry?.version ?? 1,
  );
  if (entry)
    await connection.query(
      "INSERT INTO outbox(id,organization_id,kind,aggregate_id,payload) VALUES($1,$2,$3,$4,$5)",
      [
        randomUUID(),
        organizationId,
        `slot-rescue.advance.${offer.id}`,
        offer.original_appointment_id,
        JSON.stringify({ version: entry.version, operationId: randomUUID() }),
      ],
    );
}

/** Opportunistic expiry keeps waitlist state accurate when the scheduled worker is unavailable. */
export async function expireDueRecoveryOffers(
  pool: TransactionPool,
  organizationId: string,
  now = Date.now(),
) {
  if (!uuid(organizationId) || !Number.isFinite(now)) throw new BookingFailure("INVALID");
  return inTenantTransaction(pool, organizationId, async (connection) => {
    await lockWorkspace(connection, organizationId);
    const due = await rows<{
      id: string;
      waitlist_entry_id: string;
      original_appointment_id: string;
    }>(
      connection,
      "SELECT id,waitlist_entry_id,original_appointment_id FROM waitlist_offers WHERE organization_id=$1 AND state='issued' AND expires_at<=$2 ORDER BY expires_at,id FOR UPDATE SKIP LOCKED LIMIT 100",
      [organizationId, new Date(now)],
    );
    for (const offer of due) await expireOffer(connection, organizationId, offer, now);
    return { expired: due.length };
  });
}
