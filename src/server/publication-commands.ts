import { createHash, randomUUID } from "node:crypto";
import { rows, BookingFailure } from "./booking-contract.ts";
import { CommandFailure } from "./command-errors.ts";
import { requireWorkspacePermission, type Identity, type Membership } from "./authorization.ts";
import { requireVerifiedIdentity } from "./identity-verification.ts";
import { inTenantTransaction, type TransactionPool } from "./transaction.ts";
import { isRecord, onlyKeys } from "./request-guard.ts";
import { validateWorkspaceSetup } from "./workspace.ts";
import { defaultPreferences } from "../lib/bookslot/seed.ts";
import { slotsFor, staffFor, workingWindow } from "../lib/bookslot/scheduling.ts";
import { shiftDate, zoned } from "../lib/bookslot/time.ts";
import type { Preferences, Service, Staff } from "../lib/bookslot/types.ts";
import type {
  PublicationCommand,
  PublicationResult,
} from "../lib/bookslot/publication-commands.ts";
import { appendTenantAudit } from "./tenant-audit.ts";
export type {
  PublicationCommand,
  PublicationResult,
} from "../lib/bookslot/publication-commands.ts";
const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
export function validatePublicationCommand(input: unknown): asserts input is PublicationCommand {
  if (
    !isRecord(input) ||
    !onlyKeys(input, [
      "kind",
      "operationId",
      "expectedVersion",
      "expectedEventCursor",
      "published",
    ]) ||
    input["kind"] !== "business.publication" ||
    !uuid(input["operationId"]) ||
    !uuid(input["expectedEventCursor"]) ||
    !Number.isInteger(input["expectedVersion"]) ||
    Number(input["expectedVersion"]) < 1 ||
    Number(input["expectedVersion"]) > 2147483646 ||
    typeof input["published"] !== "boolean"
  )
    throw new BookingFailure("INVALID");
}
/** Checks configuration capability, not whether existing bookings happen to fill every slot. */
export function requirePublicationReadiness(
  business: { name: string; slug: string; timezone: string; preferences: Preferences },
  services: Service[],
  staff: Staff[],
  now: number,
) {
  const prefs = { ...defaultPreferences, ...business.preferences, timezone: business.timezone };
  validateWorkspaceSetup({
    name: business.name,
    slug: business.slug,
    staffName: "Publication resource",
    timezone: business.timezone,
    preferences: prefs,
    service: { name: "Publication check", duration: 30, buffer: 0, price: 0 },
  });
  if (prefs.verification) throw new BookingFailure("INTEGRATION_REQUIRED");
  if (services.length > 500 || staff.length > 500) throw new BookingFailure("INTEGRATION_REQUIRED");
  const readyServices = services.filter((service) => service.enabled !== false);
  for (const service of readyServices) {
    if (service.capacity !== 1) throw new BookingFailure("INTEGRATION_REQUIRED");
    validateWorkspaceSetup({
      name: business.name,
      slug: business.slug,
      staffName: "Publication resource",
      timezone: business.timezone,
      preferences: prefs,
      service: {
        name: service.name,
        duration: service.duration,
        buffer: service.buffer,
        price: service.price,
      },
    });
  }
  const candidates = new Map<string, { member: Staff; service: Service }>();
  for (const service of readyServices) {
    for (const member of staffFor(service, staff)) {
      if (
        !candidates.has(member.name) ||
        candidates.get(member.name)!.service.duration > service.duration
      )
        candidates.set(member.name, { member, service });
    }
  }
  const clock = zoned(now, prefs.timezone),
    earliest = zoned(now + prefs.notice * 3600000, prefs.timezone).date;
  const emptyWindows = new Set<string>();
  for (let offset = 0; offset <= prefs.advance; offset++) {
    const date = shiftDate(clock.date, offset);
    if (date < earliest) continue;
    for (const { member, service } of candidates.values()) {
      const window = workingWindow(date, prefs, member);
      if (!window || window.end - window.start < service.duration) continue;
      const key = `${date}:${service.duration}`;
      if (emptyWindows.has(key)) continue;
      if (
        slotsFor({
          appointments: [],
          services: readyServices,
          service,
          staff: [member],
          prefs,
          date,
          staffName: member.name,
          now: clock,
        }).length
      )
        return;
      emptyWindows.add(key);
    }
  }
  throw new CommandFailure(
    "RULE_REJECTED",
    "Add an enabled single-capacity service, an assigned active specialist and bookable working hours before publishing.",
  );
}

/** One tenant lock, canonical permission/version, publication, audit, outbox and receipt transaction. */
export async function executePublicationCommand(
  pool: TransactionPool,
  organizationId: string,
  identity: Identity,
  input: unknown,
  now = Date.now(),
): Promise<PublicationResult> {
  validatePublicationCommand(input);
  const command = input;
  const hash = createHash("sha256")
    .update(
      JSON.stringify({
        kind: command.kind,
        operationId: command.operationId,
        expectedVersion: command.expectedVersion,
        expectedEventCursor: command.expectedEventCursor,
        published: command.published,
      }),
    )
    .digest("hex");
  return inTenantTransaction(
    pool,
    organizationId,
    async (connection) => {
      const [member] = await rows<Membership>(
        connection,
        'SELECT user_id AS "userId",organization_id::text AS "organizationId",role,active FROM memberships WHERE organization_id=$1 AND user_id=$2 FOR SHARE',
        [organizationId, identity.userId],
      );
      requireWorkspacePermission(identity, member ?? null, organizationId, "business:write", now);
      await requireVerifiedIdentity(connection, identity.userId);
      const [business] = await rows<{
        name: string;
        slug: string;
        timezone: string;
        preferences: Preferences;
        version: number;
        event_token: string;
        published: boolean;
      }>(
        connection,
        "SELECT name,slug,timezone,preferences,version,event_token,published FROM organizations WHERE id=$1 FOR UPDATE",
        [organizationId],
      );
      if (!business) throw new BookingFailure("NOT_FOUND");
      const [receipt] = await rows<{ request_hash: string; response: PublicationResult }>(
        connection,
        "SELECT request_hash,response FROM operation_receipts WHERE organization_id=$1 AND actor_user_id=$2 AND operation_id=$3",
        [organizationId, identity.userId, command.operationId],
      );
      if (receipt) {
        if (receipt.request_hash !== hash)
          throw new CommandFailure(
            "OPERATION_CONFLICT",
            "This operation was already used for different changes.",
          );
        return { ...receipt.response, replayed: true };
      }
      if (
        business.version !== command.expectedVersion ||
        business.event_token !== command.expectedEventCursor
      )
        throw new CommandFailure(
          "VERSION_CONFLICT",
          "The workspace changed after you reviewed it. Refresh before changing publication.",
          business.version,
        );
      if (command.published) {
        const storedServices = await rows<{
          name: string;
          duration: number;
          buffer: number;
          capacity: number;
          enabled: boolean;
          configuration: Service;
        }>(
          connection,
          "SELECT name,duration,buffer,capacity,enabled,configuration FROM services WHERE organization_id=$1 AND archived_at IS NULL AND enabled ORDER BY id LIMIT 501",
          [organizationId],
        );
        const storedStaff = await rows<{ name: string; active: boolean; configuration: Staff }>(
          connection,
          "SELECT name,active,configuration FROM staff WHERE organization_id=$1 AND archived_at IS NULL AND active ORDER BY id LIMIT 501",
          [organizationId],
        );
        requirePublicationReadiness(
          business,
          storedServices.map((service) => ({
            ...service.configuration,
            name: service.name,
            duration: service.duration,
            buffer: service.buffer,
            capacity: service.capacity,
            enabled: service.enabled,
          })),
          storedStaff.map((member) => ({
            ...member.configuration,
            name: member.name,
            active: member.active,
          })),
          now,
        );
      }
      const changed = business.published !== command.published,
        version = business.version + (changed ? 1 : 0);
      if (changed) {
        await connection.query("UPDATE organizations SET published=$2,version=$3 WHERE id=$1", [
          organizationId,
          command.published,
          version,
        ]);
        await connection.query(
          "INSERT INTO workspace_events (id,organization_id,actor_user_id,action) VALUES ($1,$2,$3,$4)",
          [
            randomUUID(),
            organizationId,
            identity.userId,
            command.published ? "business.published" : "business.unpublished",
          ],
        );
        await connection.query(
          "INSERT INTO outbox (id,organization_id,kind,aggregate_id,payload) VALUES ($1,$2,$3,$4,$5)",
          [
            randomUUID(),
            organizationId,
            `business.publication.v${version}`,
            organizationId,
            JSON.stringify({
              version,
              published: command.published,
              operationId: command.operationId,
            }),
          ],
        );
      }
      const result: PublicationResult = {
        id: organizationId,
        kind: command.kind,
        operationId: command.operationId,
        version,
        published: command.published,
        replayed: false,
      };
      await appendTenantAudit(connection, {
        organizationId,
        actorUserId: identity.userId,
        permission: "business:write",
        operationId: command.operationId,
        action: command.published
          ? "business.publication.publish"
          : "business.publication.unpublish",
        reason: "user-requested",
        outcome: "success",
        before: {
          id: organizationId,
          version: business.version,
          status: business.published ? "published" : "unpublished",
        },
        after: {
          id: organizationId,
          version,
          status: command.published ? "published" : "unpublished",
        },
      });
      await connection.query(
        "INSERT INTO operation_receipts (organization_id,actor_user_id,operation_id,kind,request_hash,response) VALUES ($1,$2,$3,$4,$5,$6)",
        [
          organizationId,
          identity.userId,
          command.operationId,
          command.kind,
          hash,
          JSON.stringify(result),
        ],
      );
      return result;
    },
    identity.userId,
  );
}
