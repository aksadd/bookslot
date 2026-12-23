import { createHash, randomUUID } from "node:crypto";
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
import { appendTenantAudit } from "./tenant-audit.ts";

const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const milliseconds = (value: unknown) =>
  Number.isSafeInteger(value) &&
  Number(value) > 0 &&
  Number.isFinite(new Date(Number(value)).getTime());

type WaitlistRow = {
  id: string;
  customer_name: string;
  service_name: string | null;
  staff_name: string | null;
  state: "active" | "offered" | "fulfilled" | "cancelled" | "expired";
  version: number;
  earliest_at: Date;
  latest_at: Date;
  created_at: Date;
  contact_consent_at: Date | null;
  contact_verified_at: Date | null;
};

async function membershipFor(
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
    throw new CommandFailure(
      "RULE_REJECTED",
      "Assign a staff resource before managing waitlist entries.",
    );
  return { actor, member };
}

function requestHash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function receipt(
  connection: TransactionConnection,
  organizationId: string,
  identity: Identity,
  operationId: string,
  kind: string,
  hash: string,
) {
  const [previous] = await rows<{ request_hash: string; response: Record<string, unknown> }>(
    connection,
    "SELECT request_hash,response FROM operation_receipts WHERE organization_id=$1 AND actor_user_id=$2 AND operation_id=$3",
    [organizationId, identity.userId, operationId],
  );
  if (!previous) return null;
  if (previous.request_hash !== hash)
    throw new CommandFailure("OPERATION_CONFLICT", "This operation was used for another change.");
  if (previous.response["kind"] !== kind)
    throw new CommandFailure("OPERATION_CONFLICT", "This operation was used for another change.");
  return { ...previous.response, replayed: true };
}

async function audit(
  connection: TransactionConnection,
  organizationId: string,
  identity: Identity,
  entryId: string,
  operationId: string,
  event: string,
  version: number,
) {
  await connection.query(
    "INSERT INTO workspace_events(id,organization_id,actor_user_id,action) VALUES($1,$2,$3,$4)",
    [randomUUID(), organizationId, identity.userId, event],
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

async function workspaceVersion(connection: TransactionConnection, organizationId: string) {
  const [workspace] = await rows<{ version: number }>(
    connection,
    "SELECT version FROM organizations WHERE id=$1 FOR UPDATE",
    [organizationId],
  );
  if (!workspace) throw new BookingFailure("NOT_FOUND");
  return workspace.version;
}

async function bumpWorkspaceVersion(connection: TransactionConnection, organizationId: string) {
  const [workspace] = await rows<{ version: number }>(
    connection,
    "UPDATE organizations SET version=version+1 WHERE id=$1 RETURNING version",
    [organizationId],
  );
  if (!workspace) throw new BookingFailure("NOT_FOUND");
  return workspace.version;
}

export async function listWorkspaceWaitlist(
  pool: TransactionPool,
  organizationId: string,
  identity: Identity,
  now = Date.now(),
) {
  if (!uuid(organizationId) || !Number.isFinite(now)) throw new BookingFailure("INVALID");
  return inTenantTransaction(
    pool,
    organizationId,
    async (connection) => {
      const { actor, member } = await membershipFor(connection, organizationId, identity, now);
      const entries = await rows<WaitlistRow>(
        connection,
        `SELECT w.id,c.name AS customer_name,s.name AS service_name,st.name AS staff_name,
          w.state,w.version,w.earliest_at,w.latest_at,w.created_at,w.contact_consent_at,w.contact_verified_at
         FROM waitlist_entries w
         JOIN customers c ON c.organization_id=w.organization_id AND c.id=w.customer_id
         LEFT JOIN services s ON s.organization_id=w.organization_id AND s.id=w.service_id
         LEFT JOIN staff st ON st.organization_id=w.organization_id AND st.id=w.staff_id
         WHERE w.organization_id=$1 AND ($2::uuid IS NULL OR w.staff_id=$2)
         ORDER BY w.created_at,w.id LIMIT 200`,
        [organizationId, actor.role === "staff" ? member!.staffId : null],
      );
      const [workspace] = await rows<{ version: number }>(
        connection,
        "SELECT version FROM organizations WHERE id=$1",
        [organizationId],
      );
      if (!workspace) throw new BookingFailure("NOT_FOUND");
      const offers = await rows<{
        id: string;
        entryId: string;
        customer: string;
        state: string;
        expiresAt: Date;
        originalId: string;
        date: string;
        time: string;
        service: string;
        staff: string;
        appointmentId: string | null;
      }>(
        connection,
        `SELECT o.id,o.waitlist_entry_id AS "entryId",c.name AS customer,o.state,o.expires_at AS "expiresAt",
          o.original_appointment_id AS "originalId",a.local_date::text AS date,to_char(a.local_time,'HH24:MI') AS time,
          v.name AS service,s.name AS staff,o.accepted_appointment_id AS "appointmentId"
         FROM waitlist_offers o JOIN waitlist_entries w ON w.organization_id=o.organization_id AND w.id=o.waitlist_entry_id
         JOIN customers c ON c.organization_id=w.organization_id AND c.id=w.customer_id
         JOIN appointments a ON a.organization_id=o.organization_id AND a.id=o.original_appointment_id
         JOIN services v ON v.organization_id=a.organization_id AND v.id=a.service_id
         JOIN staff s ON s.organization_id=a.organization_id AND s.id=a.staff_id
         WHERE o.organization_id=$1 AND ($2::uuid IS NULL OR w.staff_id=$2)
         ORDER BY o.created_at DESC,o.id DESC LIMIT 100`,
        [organizationId, actor.role === "staff" ? member!.staffId : null],
      );
      const releasedSlots = await rows<{
        id: string;
        version: number;
        date: string;
        time: string;
        startsAt: Date;
        duration: number;
        service: string;
        staff: string;
      }>(
        connection,
        `SELECT a.id,a.version,a.local_date::text AS date,to_char(a.local_time,'HH24:MI') AS time,a.starts_at AS "startsAt",
          extract(epoch FROM(a.ends_at-a.starts_at))::int/60 AS duration,v.name AS service,s.name AS staff
         FROM appointments a JOIN services v ON v.organization_id=a.organization_id AND v.id=a.service_id
         JOIN staff s ON s.organization_id=a.organization_id AND s.id=a.staff_id
         WHERE a.organization_id=$1 AND a.status='Cancelled' AND a.starts_at>$3 AND a.starts_at<=$3::timestamptz+interval '90 days'
           AND ($2::uuid IS NULL OR a.staff_id=$2)
           AND NOT EXISTS(SELECT 1 FROM waitlist_offers o WHERE o.organization_id=a.organization_id AND o.original_appointment_id=a.id AND o.state='issued' AND o.expires_at>$3)
           AND NOT EXISTS(SELECT 1 FROM appointments x WHERE x.organization_id=a.organization_id AND x.staff_id=a.staff_id
             AND x.id<>a.id AND x.status NOT IN ('Cancelled','No-show') AND tstzrange(x.starts_at,x.busy_until,'[)') && tstzrange(a.starts_at,a.busy_until,'[)'))
           AND NOT EXISTS(SELECT 1 FROM waitlist_slot_actions r WHERE r.organization_id=a.organization_id
             AND r.original_appointment_id=a.id AND r.action='return-public')
         ORDER BY a.starts_at,a.id LIMIT 50`,
        [organizationId, actor.role === "staff" ? member!.staffId : null, new Date(now)],
      );
      const skips = releasedSlots.length
        ? await rows<{ original_appointment_id: string; waitlist_entry_id: string }>(
            connection,
            "SELECT original_appointment_id,waitlist_entry_id FROM waitlist_slot_actions WHERE organization_id=$1 AND action='skip-candidate' AND original_appointment_id=ANY($2::uuid[])",
            [organizationId, releasedSlots.map((slot) => slot.id)],
          )
        : [];
      return {
        entries: entries.map((entry) => ({
          id: entry.id,
          name: entry.customer_name,
          service: entry.service_name ?? "",
          staff: entry.staff_name ?? "",
          state: entry.state,
          version: entry.version,
          earliestAt: entry.earliest_at.getTime(),
          latestAt: entry.latest_at.getTime(),
          joinedAt: entry.created_at.getTime(),
          contactConsent: entry.contact_consent_at !== null,
          contactVerified: entry.contact_verified_at !== null,
        })),
        offers: offers.map((offer) => ({
          id: offer.id,
          entryId: offer.entryId,
          customer: offer.customer,
          state: offer.state,
          expiresAt: offer.expiresAt.getTime(),
          originalId: offer.originalId,
          appointmentId: offer.appointmentId,
          date: offer.date,
          time: offer.time,
          service: offer.service,
          staff: offer.staff,
        })),
        releasedSlots: releasedSlots.map((slot) => ({
          id: slot.id,
          version: slot.version,
          date: slot.date,
          time: slot.time,
          startsAt: slot.startsAt.getTime(),
          duration: slot.duration,
          service: slot.service,
          staff: slot.staff,
          skippedEntryIds: skips
            .filter((skip) => skip.original_appointment_id === slot.id)
            .map((skip) => skip.waitlist_entry_id),
        })),
        version: workspace.version,
      };
    },
    identity.userId,
  );
}

type ReleasedSlotRecord = {
  id: string;
  status: string;
  version: number;
  starts_at: Date;
  busy_until: Date;
  service_id: string;
  staff_id: string;
};

async function lockReleasedSlot(
  connection: TransactionConnection,
  organizationId: string,
  slotId: string,
  expectedSlotVersion: number,
  staffId: string | null,
  now: number,
) {
  const [slot] = await rows<ReleasedSlotRecord>(
    connection,
    "SELECT id,status,version,starts_at,busy_until,service_id,staff_id FROM appointments WHERE organization_id=$1 AND id=$2 FOR UPDATE",
    [organizationId, slotId],
  );
  if (!slot || (staffId && slot.staff_id !== staffId)) throw new BookingFailure("NOT_FOUND");
  if (slot.version !== expectedSlotVersion)
    throw new CommandFailure(
      "VERSION_CONFLICT",
      "This released time changed. Refresh the waitlist.",
      slot.version,
    );
  if (slot.status !== "Cancelled" || slot.starts_at.getTime() <= now)
    throw new CommandFailure(
      "RULE_REJECTED",
      "Only an upcoming cancelled appointment can be returned to Slot Rescue.",
    );
  const [blocked] = await rows<{ occupied: boolean; held: boolean }>(
    connection,
    `SELECT
      EXISTS(SELECT 1 FROM appointments a WHERE a.organization_id=$1 AND a.id<>$2 AND a.staff_id=$3
        AND a.status NOT IN ('Cancelled','No-show')
        AND tstzrange(a.starts_at,a.busy_until,'[)') && tstzrange($4,$5,'[)')) AS occupied,
      EXISTS(SELECT 1 FROM waitlist_offers o WHERE o.organization_id=$1 AND o.original_appointment_id=$2
        AND o.state='issued') AS held`,
    [organizationId, slot.id, slot.staff_id, slot.starts_at, slot.busy_until],
  );
  if (blocked?.occupied || blocked?.held)
    throw new CommandFailure("RULE_REJECTED", "This time is booked or held by an existing offer.");
  return slot;
}

type SlotActionInput = {
  operationId: string;
  expectedWorkspaceVersion: number;
  expectedSlotVersion: number;
  entryId?: string;
};

function validateSlotActionInput(
  input: unknown,
  withEntry: boolean,
): asserts input is SlotActionInput {
  const keys = withEntry
    ? ["operationId", "expectedWorkspaceVersion", "expectedSlotVersion", "entryId"]
    : ["operationId", "expectedWorkspaceVersion", "expectedSlotVersion"];
  if (
    !isRecord(input) ||
    !onlyKeys(input, keys) ||
    !uuid(input["operationId"]) ||
    !Number.isSafeInteger(input["expectedWorkspaceVersion"]) ||
    Number(input["expectedWorkspaceVersion"]) < 1 ||
    Number(input["expectedWorkspaceVersion"]) >= 2147483647 ||
    !Number.isSafeInteger(input["expectedSlotVersion"]) ||
    Number(input["expectedSlotVersion"]) < 1 ||
    Number(input["expectedSlotVersion"]) >= 2147483647 ||
    (withEntry && !uuid(input["entryId"]))
  )
    throw new BookingFailure("INVALID");
}

async function saveSlotActionReceipt(
  connection: TransactionConnection,
  organizationId: string,
  identity: Identity,
  operationId: string,
  kind: string,
  hash: string,
  response: Record<string, unknown>,
) {
  await connection.query(
    "INSERT INTO operation_receipts(organization_id,actor_user_id,operation_id,kind,request_hash,response) VALUES($1,$2,$3,$4,$5,$6)",
    [organizationId, identity.userId, operationId, kind, hash, JSON.stringify(response)],
  );
}

/** Skip one eligible person for this cancelled appointment without changing the waitlist entry. */
export async function skipWaitlistCandidateForSlot(
  pool: TransactionPool,
  organizationId: string,
  slotId: unknown,
  identity: Identity,
  input: unknown,
  now = Date.now(),
) {
  if (!uuid(organizationId) || !uuid(slotId) || !Number.isFinite(now))
    throw new BookingFailure("INVALID");
  validateSlotActionInput(input, true);
  if (!input.entryId) throw new BookingFailure("INVALID");
  const operationId = input.operationId;
  const entryId = input.entryId;
  const hash = requestHash({
    slotId,
    entryId,
    expectedWorkspaceVersion: input.expectedWorkspaceVersion,
    expectedSlotVersion: input.expectedSlotVersion,
  });
  return inTenantTransaction(
    pool,
    organizationId,
    async (connection) => {
      const version = await workspaceVersion(connection, organizationId);
      const { actor, member } = await membershipFor(connection, organizationId, identity, now);
      const previous = await receipt(
        connection,
        organizationId,
        identity,
        operationId,
        "waitlist.slot-candidate-skipped",
        hash,
      );
      if (previous) return previous;
      if (version !== input.expectedWorkspaceVersion)
        throw new CommandFailure(
          "VERSION_CONFLICT",
          "Workspace waitlist changed. Refresh before saving.",
          version,
        );
      const slot = await lockReleasedSlot(
        connection,
        organizationId,
        slotId,
        input.expectedSlotVersion,
        actor.role === "staff" ? (member!.staffId ?? null) : null,
        now,
      );
      const [entry] = await rows<{
        id: string;
        state: string;
        service_id: string | null;
        staff_id: string | null;
        earliest_at: Date;
        latest_at: Date;
        contact_consent_at: Date | null;
        contact_verified_at: Date | null;
      }>(
        connection,
        "SELECT id,state,service_id,staff_id,earliest_at,latest_at,contact_consent_at,contact_verified_at FROM waitlist_entries WHERE organization_id=$1 AND id=$2 FOR UPDATE",
        [organizationId, entryId],
      );
      if (!entry || (actor.role === "staff" && entry.staff_id !== member?.staffId))
        throw new BookingFailure("NOT_FOUND");
      if (
        entry.state !== "active" ||
        !entry.contact_consent_at ||
        !entry.contact_verified_at ||
        (entry.service_id && entry.service_id !== slot.service_id) ||
        (entry.staff_id && entry.staff_id !== slot.staff_id) ||
        slot.starts_at < entry.earliest_at ||
        slot.starts_at > entry.latest_at
      )
        throw new CommandFailure(
          "RULE_REJECTED",
          "This customer is not an eligible candidate for this time.",
        );
      const [existing] = await rows<{ id: string }>(
        connection,
        "SELECT id FROM waitlist_slot_actions WHERE organization_id=$1 AND original_appointment_id=$2 AND waitlist_entry_id=$3 AND action='skip-candidate'",
        [organizationId, slotId, entryId],
      );
      if (existing) {
        const replay = {
          kind: "waitlist.slot-candidate-skipped",
          originalAppointmentId: slotId,
          entryId,
          workspaceVersion: version,
          alreadyApplied: true,
          replayed: true,
        };
        await saveSlotActionReceipt(
          connection,
          organizationId,
          identity,
          operationId,
          replay.kind,
          hash,
          replay,
        );
        return replay;
      }
      await connection.query(
        "INSERT INTO waitlist_slot_actions(organization_id,id,original_appointment_id,waitlist_entry_id,action,actor_user_id,operation_id,created_at) VALUES($1,$2,$3,$4,'skip-candidate',$5,$6,$7)",
        [
          organizationId,
          randomUUID(),
          slotId,
          entryId,
          identity.userId,
          operationId,
          new Date(now),
        ],
      );
      const nextVersion = await bumpWorkspaceVersion(connection, organizationId);
      await audit(
        connection,
        organizationId,
        identity,
        entryId,
        operationId,
        "waitlist.slot-candidate-skipped",
        1,
      );
      await appendTenantAudit(connection, {
        organizationId,
        actorUserId: identity.userId,
        permission: "appointments:write",
        operationId,
        action: "waitlist.slot-candidate-skipped",
        reason: "user-requested",
        outcome: "success",
        before: { id: slotId, version: slot.version, status: "Cancelled" },
        after: { id: slotId, version: slot.version, status: "Cancelled" },
      });
      const response = {
        kind: "waitlist.slot-candidate-skipped",
        originalAppointmentId: slotId,
        entryId,
        workspaceVersion: nextVersion,
        alreadyApplied: false,
        replayed: false,
      };
      await saveSlotActionReceipt(
        connection,
        organizationId,
        identity,
        operationId,
        response.kind,
        hash,
        response,
      );
      return response;
    },
    identity.userId,
    identity.sessionId,
  );
}

/** Stop Slot Rescue processing for one cancelled time; the cancelled appointment stays bookable publicly. */
export async function returnReleasedSlotToPublic(
  pool: TransactionPool,
  organizationId: string,
  slotId: unknown,
  identity: Identity,
  input: unknown,
  now = Date.now(),
) {
  if (!uuid(organizationId) || !uuid(slotId) || !Number.isFinite(now))
    throw new BookingFailure("INVALID");
  validateSlotActionInput(input, false);
  const operationId = input.operationId;
  const hash = requestHash({
    slotId,
    expectedWorkspaceVersion: input.expectedWorkspaceVersion,
    expectedSlotVersion: input.expectedSlotVersion,
  });
  return inTenantTransaction(
    pool,
    organizationId,
    async (connection) => {
      const version = await workspaceVersion(connection, organizationId);
      const { actor, member } = await membershipFor(connection, organizationId, identity, now);
      const previous = await receipt(
        connection,
        organizationId,
        identity,
        operationId,
        "waitlist.slot-returned-public",
        hash,
      );
      if (previous) return previous;
      if (version !== input.expectedWorkspaceVersion)
        throw new CommandFailure(
          "VERSION_CONFLICT",
          "Workspace waitlist changed. Refresh before saving.",
          version,
        );
      const slot = await lockReleasedSlot(
        connection,
        organizationId,
        slotId,
        input.expectedSlotVersion,
        actor.role === "staff" ? (member!.staffId ?? null) : null,
        now,
      );
      const [existing] = await rows<{ id: string }>(
        connection,
        "SELECT id FROM waitlist_slot_actions WHERE organization_id=$1 AND original_appointment_id=$2 AND action='return-public'",
        [organizationId, slotId],
      );
      if (existing) {
        const replay = {
          kind: "waitlist.slot-returned-public",
          originalAppointmentId: slotId,
          workspaceVersion: version,
          alreadyApplied: true,
          replayed: true,
        };
        await saveSlotActionReceipt(
          connection,
          organizationId,
          identity,
          operationId,
          replay.kind,
          hash,
          replay,
        );
        return replay;
      }
      await connection.query(
        "INSERT INTO waitlist_slot_actions(organization_id,id,original_appointment_id,waitlist_entry_id,action,actor_user_id,operation_id,created_at) VALUES($1,$2,$3,NULL,'return-public',$4,$5,$6)",
        [organizationId, randomUUID(), slotId, identity.userId, operationId, new Date(now)],
      );
      const nextVersion = await bumpWorkspaceVersion(connection, organizationId);
      await audit(
        connection,
        organizationId,
        identity,
        slotId,
        operationId,
        "waitlist.slot-returned-public",
        1,
      );
      await appendTenantAudit(connection, {
        organizationId,
        actorUserId: identity.userId,
        permission: "appointments:write",
        operationId,
        action: "waitlist.slot-returned-public",
        reason: "user-requested",
        outcome: "success",
        before: { id: slotId, version: slot.version, status: "Cancelled" },
        after: { id: slotId, version: slot.version, status: "Cancelled" },
      });
      const response = {
        kind: "waitlist.slot-returned-public",
        originalAppointmentId: slotId,
        workspaceVersion: nextVersion,
        alreadyApplied: false,
        replayed: false,
      };
      await saveSlotActionReceipt(
        connection,
        organizationId,
        identity,
        operationId,
        response.kind,
        hash,
        response,
      );
      return response;
    },
    identity.userId,
    identity.sessionId,
  );
}

export async function joinWorkspaceWaitlist(
  pool: TransactionPool,
  organizationId: string,
  identity: Identity,
  input: unknown,
  now = Date.now(),
) {
  if (
    !uuid(organizationId) ||
    !Number.isFinite(now) ||
    !isRecord(input) ||
    !onlyKeys(input, [
      "operationId",
      "expectedVersion",
      "name",
      "email",
      "contactConsent",
      "serviceId",
      "staffId",
      "earliestAt",
      "latestAt",
    ]) ||
    !uuid(input["operationId"]) ||
    !Number.isSafeInteger(input["expectedVersion"]) ||
    Number(input["expectedVersion"]) < 1 ||
    Number(input["expectedVersion"]) >= 2147483647 ||
    typeof input["name"] !== "string" ||
    !input["name"].trim() ||
    input["name"].length > 200 ||
    typeof input["email"] !== "string" ||
    input["email"].length > 320 ||
    !/^\S+@\S+\.\S+$/.test(input["email"].trim()) ||
    input["contactConsent"] !== true ||
    (input["serviceId"] !== null && input["serviceId"] !== "" && !uuid(input["serviceId"])) ||
    (input["staffId"] !== null && input["staffId"] !== "" && !uuid(input["staffId"])) ||
    !milliseconds(input["earliestAt"]) ||
    !milliseconds(input["latestAt"]) ||
    Number(input["earliestAt"]) < now - 86_400_000 ||
    Number(input["earliestAt"]) > now + 365 * 86_400_000 ||
    Number(input["latestAt"]) <= Number(input["earliestAt"]) ||
    Number(input["latestAt"]) > now + 366 * 86_400_000 ||
    Number(input["latestAt"]) - Number(input["earliestAt"]) > 366 * 86_400_000
  )
    throw new BookingFailure("INVALID");

  const hash = requestHash({
    name: input["name"].trim().normalize("NFC"),
    email: input["email"].trim().toLowerCase(),
    contactConsent: input["contactConsent"],
    serviceId: input["serviceId"] || null,
    staffId: input["staffId"] || null,
    earliestAt: Number(input["earliestAt"]),
    latestAt: Number(input["latestAt"]),
    expectedVersion: Number(input["expectedVersion"]),
  });
  try {
    return await inTenantTransaction(
      pool,
      organizationId,
      async (connection) => {
        const version = await workspaceVersion(connection, organizationId);
        const { actor, member } = await membershipFor(connection, organizationId, identity, now);
        const previous = await receipt(
          connection,
          organizationId,
          identity,
          input["operationId"] as string,
          "waitlist.join",
          hash,
        );
        if (previous) return previous;
        if (version !== input["expectedVersion"])
          throw new CommandFailure(
            "VERSION_CONFLICT",
            "Workspace waitlist changed. Refresh before saving.",
            version,
          );

        const serviceId = input["serviceId"] || null;
        let staffId = input["staffId"] || null;
        if (actor.role === "staff") {
          if (staffId && staffId !== member?.staffId) throw new BookingFailure("NOT_FOUND");
          staffId = member!.staffId!;
        }
        let serviceName = "";
        if (serviceId) {
          const [service] = await rows<{ name: string; capacity: number }>(
            connection,
            "SELECT name,capacity FROM services WHERE organization_id=$1 AND id=$2 AND enabled",
            [organizationId, serviceId],
          );
          if (!service) throw new BookingFailure("NOT_FOUND");
          if (service.capacity !== 1) throw new BookingFailure("INTEGRATION_REQUIRED");
          serviceName = service.name;
        }
        if (staffId) {
          const [staff] = await rows<{ name: string; active: boolean }>(
            connection,
            "SELECT name,active FROM staff WHERE organization_id=$1 AND id=$2",
            [organizationId, staffId],
          );
          if (!staff?.active) throw new BookingFailure("NOT_FOUND");
          if (serviceId) {
            const [service] = await rows<{ configuration: { staff?: string[] } }>(
              connection,
              "SELECT configuration FROM services WHERE organization_id=$1 AND id=$2",
              [organizationId, serviceId],
            );
            if (service?.configuration.staff && !service.configuration.staff.includes(staff.name))
              throw new BookingFailure("CONFLICT");
          }
        }
        const duplicate = await rows(
          connection,
          `SELECT w.id FROM waitlist_entries w JOIN customers c
             ON c.organization_id=w.organization_id AND c.id=w.customer_id
           WHERE w.organization_id=$1 AND c.email_normalized=$2
             AND w.service_id IS NOT DISTINCT FROM $3::uuid
             AND w.staff_id IS NOT DISTINCT FROM $4::uuid
             AND w.earliest_at=$5 AND w.latest_at=$6 AND w.state IN ('active','offered')
           LIMIT 1`,
          [
            organizationId,
            (input["email"] as string).trim().toLowerCase(),
            serviceId,
            staffId,
            new Date(Number(input["earliestAt"])),
            new Date(Number(input["latestAt"])),
          ],
        );
        if (duplicate.length) throw new BookingFailure("CONFLICT");
        const customer = await customerForBooking(
          connection,
          organizationId,
          { name: input["name"] as string, email: input["email"] as string },
          identity.userId,
          undefined,
          actor.role === "staff" ? member!.staffId! : undefined,
        );
        const entryId = randomUUID();
        await connection.query(
          `INSERT INTO waitlist_entries(organization_id,id,customer_id,service_id,staff_id,earliest_at,latest_at,created_by_user_id,contact_consent_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [
            organizationId,
            entryId,
            customer.id,
            serviceId,
            staffId,
            new Date(Number(input["earliestAt"])),
            new Date(Number(input["latestAt"])),
            identity.userId,
            new Date(now),
          ],
        );
        const nextVersion = await bumpWorkspaceVersion(connection, organizationId);
        await audit(
          connection,
          organizationId,
          identity,
          entryId,
          input["operationId"] as string,
          "waitlist.entry-created",
          1,
        );
        await appendTenantAudit(connection, {
          organizationId,
          actorUserId: identity.userId,
          permission: "appointments:write",
          operationId: input["operationId"] as string,
          action: "waitlist.entry-created",
          reason: "user-requested",
          outcome: "success",
          before: {},
          after: { id: entryId, version: 1, status: "active" },
        });
        const response = {
          kind: "waitlist.join",
          id: entryId,
          customerName: customer.name,
          service: serviceName,
          staff: staffId
            ? ((
                await rows<{ name: string }>(
                  connection,
                  "SELECT name FROM staff WHERE organization_id=$1 AND id=$2",
                  [organizationId, staffId],
                )
              )[0]?.name ?? "")
            : "",
          version: 1,
          workspaceVersion: nextVersion,
          replayed: false,
        };
        await connection.query(
          "INSERT INTO operation_receipts(organization_id,actor_user_id,operation_id,kind,request_hash,response) VALUES($1,$2,$3,'waitlist.join',$4,$5)",
          [organizationId, identity.userId, input["operationId"], hash, JSON.stringify(response)],
        );
        return response;
      },
      identity.userId,
    );
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "23505")
      throw new BookingFailure("CONFLICT");
    throw error;
  }
}

export async function cancelWorkspaceWaitlistEntry(
  pool: TransactionPool,
  organizationId: string,
  identity: Identity,
  entryId: unknown,
  input: unknown,
  now = Date.now(),
) {
  if (
    !uuid(organizationId) ||
    !uuid(entryId) ||
    !Number.isFinite(now) ||
    !isRecord(input) ||
    !onlyKeys(input, ["operationId", "expectedWorkspaceVersion", "expectedVersion"]) ||
    !uuid(input["operationId"]) ||
    !Number.isSafeInteger(input["expectedWorkspaceVersion"]) ||
    Number(input["expectedWorkspaceVersion"]) < 1 ||
    Number(input["expectedWorkspaceVersion"]) >= 2147483647 ||
    !Number.isSafeInteger(input["expectedVersion"]) ||
    Number(input["expectedVersion"]) < 1 ||
    Number(input["expectedVersion"]) >= 2147483647
  )
    throw new BookingFailure("INVALID");
  const hash = requestHash({
    entryId,
    expectedWorkspaceVersion: input["expectedWorkspaceVersion"],
    expectedVersion: input["expectedVersion"],
  });
  return inTenantTransaction(
    pool,
    organizationId,
    async (connection) => {
      const workspace = await workspaceVersion(connection, organizationId);
      const { actor, member } = await membershipFor(connection, organizationId, identity, now);
      const previous = await receipt(
        connection,
        organizationId,
        identity,
        input["operationId"] as string,
        "waitlist.cancel",
        hash,
      );
      if (previous) return previous;
      const [current] = await rows<{
        id: string;
        state: string;
        version: number;
        staff_id: string | null;
      }>(
        connection,
        "SELECT id,state,version,staff_id FROM waitlist_entries WHERE organization_id=$1 AND id=$2 FOR UPDATE",
        [organizationId, entryId],
      );
      if (!current || (actor.role === "staff" && current.staff_id !== member?.staffId))
        throw new BookingFailure("NOT_FOUND");
      if (workspace !== input["expectedWorkspaceVersion"])
        throw new CommandFailure(
          "VERSION_CONFLICT",
          "Workspace waitlist changed. Refresh before saving.",
          workspace,
        );
      if (current.version !== input["expectedVersion"])
        throw new CommandFailure(
          "VERSION_CONFLICT",
          "This waitlist entry changed. Refresh before saving.",
          current.version,
        );
      if (!(["active", "offered"] as string[]).includes(current.state))
        throw new BookingFailure("CONFLICT");
      if (current.state === "offered")
        await connection.query(
          "UPDATE waitlist_offers SET state='cancelled',version=version+1,resolved_at=$3 WHERE organization_id=$1 AND waitlist_entry_id=$2 AND state='issued'",
          [organizationId, entryId, new Date(now)],
        );
      const nextEntryVersion = current.version + 1;
      await connection.query(
        "UPDATE waitlist_entries SET state='cancelled',version=$3,updated_at=$4 WHERE organization_id=$1 AND id=$2",
        [organizationId, entryId, nextEntryVersion, new Date(now)],
      );
      const nextWorkspaceVersion = await bumpWorkspaceVersion(connection, organizationId);
      await audit(
        connection,
        organizationId,
        identity,
        entryId as string,
        input["operationId"] as string,
        "waitlist.entry-cancelled",
        nextEntryVersion,
      );
      await appendTenantAudit(connection, {
        organizationId,
        actorUserId: identity.userId,
        permission: "appointments:write",
        operationId: input["operationId"] as string,
        action: "waitlist.entry-cancelled",
        reason: "user-requested",
        outcome: "success",
        before: { id: entryId as string, version: current.version, status: current.state },
        after: { id: entryId as string, version: nextEntryVersion, status: "cancelled" },
      });
      const response = {
        kind: "waitlist.cancel",
        id: entryId,
        state: "cancelled",
        version: nextEntryVersion,
        workspaceVersion: nextWorkspaceVersion,
        replayed: false,
      };
      await connection.query(
        "INSERT INTO operation_receipts(organization_id,actor_user_id,operation_id,kind,request_hash,response) VALUES($1,$2,$3,'waitlist.cancel',$4,$5)",
        [organizationId, identity.userId, input["operationId"], hash, JSON.stringify(response)],
      );
      return response;
    },
    identity.userId,
  );
}
