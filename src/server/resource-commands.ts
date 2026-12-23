import { createHash, randomUUID } from "node:crypto";
import {
  duplicateService,
  saveService,
  saveStaff,
  setServiceEnabled,
  updatePreferences,
  updateBusiness,
} from "../lib/bookslot/actions.ts";
import { zoned } from "../lib/bookslot/time.ts";
import type { Service, Staff, Result } from "../lib/bookslot/types.ts";
import type { ResourceCommand, ResourceCommandResult } from "../lib/bookslot/workspace-commands.ts";
import { BookingFailure, rows } from "./booking.ts";
import { CommandFailure } from "./command-errors.ts";
import { requireWorkspacePermission, type Identity, type Membership } from "./authorization.ts";
import { inTenantTransaction, type TransactionPool } from "./transaction.ts";
import { loadDomainState } from "./domain-state.ts";
import { isRecord, onlyKeys } from "./request-guard.ts";
import { validateWorkspaceSetup } from "./workspace.ts";
import { isServiceReconfirmationPolicy } from "../lib/bookslot/lifecycle.ts";
import { appendTenantAudit } from "./tenant-audit.ts";

const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const text = (value: unknown, min: number, max: number): value is string =>
  typeof value === "string" && value.trim().length >= min && value.length <= max;
const integer = (value: unknown, min: number, max: number) =>
  Number.isInteger(value) && Number(value) >= min && Number(value) <= max;
const validDate = (value: unknown) => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
};
export function validateResourceCommand(value: unknown): asserts value is ResourceCommand {
  const invalid = () => {
    throw new BookingFailure("INVALID");
  };
  if (!isRecord(value) || !uuid(value["operationId"]) || typeof value["kind"] !== "string")
    return invalid();
  const common = ["kind", "operationId"];
  const version = () => integer(value["expectedVersion"], 1, 2147483646);
  switch (value["kind"]) {
    case "service.save": {
      if (
        !onlyKeys(value, [...common, "serviceId", "expectedVersion", "draft"]) ||
        (value["serviceId"] !== undefined
          ? !uuid(value["serviceId"]) || !version()
          : value["expectedVersion"] !== undefined)
      )
        return invalid();
      const d = value["draft"];
      if (!isRecord(d) || typeof d["location"] !== "string") return invalid();
      if (
        !isRecord(d) ||
        !onlyKeys(d, [
          "name",
          "duration",
          "buffer",
          "price",
          "description",
          "location",
          "capacity",
          "enabled",
          "staffIds",
          "reconfirmation",
        ]) ||
        !text(d["name"], 1, 200) ||
        !text(d["description"], 0, 2000) ||
        !integer(d["duration"], 5, 480) ||
        !integer(d["buffer"], 0, 120) ||
        typeof d["price"] !== "number" ||
        !Number.isFinite(d["price"]) ||
        d["price"] < 0 ||
        d["price"] > 1000000 ||
        d["capacity"] !== 1 ||
        !["In person", "Virtual"].includes(String(d["location"])) ||
        (d["enabled"] !== undefined && typeof d["enabled"] !== "boolean") ||
        (d["reconfirmation"] !== undefined && !isServiceReconfirmationPolicy(d["reconfirmation"]))
      )
        return invalid();
      if (
        d["staffIds"] !== undefined &&
        (!Array.isArray(d["staffIds"]) ||
          d["staffIds"].length < 1 ||
          d["staffIds"].length > 100 ||
          d["staffIds"].some((id) => !uuid(id)) ||
          new Set(d["staffIds"]).size !== d["staffIds"].length)
      )
        return invalid();
      break;
    }
    case "service.enabled":
    case "service.archive":
    case "service.duplicate":
      if (
        !onlyKeys(value, [
          ...common,
          "serviceId",
          "expectedVersion",
          ...(value["kind"] === "service.enabled" ? ["enabled"] : []),
        ]) ||
        !uuid(value["serviceId"]) ||
        !version() ||
        (value["kind"] === "service.enabled" && typeof value["enabled"] !== "boolean")
      )
        return invalid();
      break;
    case "staff.save": {
      if (
        !onlyKeys(value, [...common, "staffId", "expectedVersion", "draft"]) ||
        (value["staffId"] !== undefined
          ? !uuid(value["staffId"]) || !version()
          : value["expectedVersion"] !== undefined)
      )
        return invalid();
      const d = value["draft"];
      if (!isRecord(d) || typeof d["color"] !== "string") return invalid();
      if (
        !isRecord(d) ||
        !onlyKeys(d, ["name", "role", "color", "active", "daysOff", "timeOff"]) ||
        !text(d["name"], 1, 200) ||
        !text(d["role"], 0, 100) ||
        !["lavender", "peach", "mint"].includes(String(d["color"])) ||
        typeof d["active"] !== "boolean" ||
        !Array.isArray(d["daysOff"]) ||
        d["daysOff"].length > 7 ||
        d["daysOff"].some((day) => !integer(day, 0, 6)) ||
        new Set(d["daysOff"]).size !== d["daysOff"].length ||
        !Array.isArray(d["timeOff"]) ||
        d["timeOff"].length > 366 ||
        d["timeOff"].some((date) => !validDate(date))
      )
        return invalid();
      break;
    }
    case "staff.archive":
      if (
        !onlyKeys(value, [...common, "staffId", "expectedVersion"]) ||
        !uuid(value["staffId"]) ||
        !version()
      )
        return invalid();
      break;
    case "preferences.save":
      if (
        !onlyKeys(value, [...common, "expectedVersion", "preferences"]) ||
        !version() ||
        !isRecord(value["preferences"])
      )
        return invalid();
      break;
    case "business.save":
      if (
        !onlyKeys(value, [...common, "expectedVersion", "name", "industry"]) ||
        !version() ||
        !text(value["name"], 1, 200) ||
        !text(value["industry"], 0, 200)
      )
        return invalid();
      break;
    default:
      return invalid();
  }
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (isRecord(value))
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonical(item)]),
    );
  return value;
}

export async function executeResourceCommand(
  pool: TransactionPool,
  organizationId: string,
  identity: Identity,
  input: unknown,
  now = Date.now(),
): Promise<ResourceCommandResult> {
  validateResourceCommand(input);
  const command = input;
  const hash = createHash("sha256")
    .update(JSON.stringify(canonical(command)))
    .digest("hex");
  try {
    return await inTenantTransaction(
      pool,
      organizationId,
      async (connection) => {
        const [member] = await rows<Membership>(
          connection,
          `SELECT user_id AS "userId",organization_id::text AS "organizationId",role,active FROM memberships WHERE organization_id=$1 AND user_id=$2 FOR SHARE`,
          [organizationId, identity.userId],
        );
        requireWorkspacePermission(identity, member ?? null, organizationId, "business:write", now);
        const [organization] = await rows<{
          name: string;
          industry: string;
          slug: string;
          timezone: string;
          version: number;
        }>(
          connection,
          "SELECT name,industry,slug,timezone,version FROM organizations WHERE id=$1 FOR UPDATE",
          [organizationId],
        );
        if (!organization) throw new BookingFailure("NOT_FOUND");
        const [receipt] = await rows<{ request_hash: string; response: ResourceCommandResult }>(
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
        const context = await loadDomainState(
          connection,
          organizationId,
          zoned(now, organization.timezone).date,
        );
        const state = context.state;
        const serviceId = "serviceId" in command ? command.serviceId : undefined,
          staffId = "staffId" in command ? command.staffId : undefined;
        const service = serviceId
          ? context.services.find((s) => s.id === serviceId && !s.archived_at)
          : undefined;
        const staff = staffId
          ? context.staff.find((s) => s.id === staffId && !s.archived_at)
          : undefined;
        if ((serviceId && !service) || (staffId && !staff)) throw new BookingFailure("NOT_FOUND");
        const version = service?.version ?? staff?.version ?? organization.version;
        if (command.expectedVersion !== undefined && version !== command.expectedVersion)
          throw new CommandFailure(
            "VERSION_CONFLICT",
            "These settings changed in another session. Refresh before saving.",
            version,
          );
        let id = serviceId || staffId || organizationId,
          result: Result,
          warnings: string[] = [];
        let storedService: Service | undefined, storedStaff: Staff | undefined;
        if (command.kind === "service.save") {
          const members = command.draft.staffIds?.map((id) =>
            context.staff.find((m) => m.id === id && !m.archived_at),
          );
          if (members?.some((m) => !m)) throw new BookingFailure("NOT_FOUND");
          const { staffIds: _staffIds, ...draft } = command.draft;
          storedService = { ...draft, ...(members ? { staff: members.map((m) => m!.name) } : {}) };
          result = saveService(state, storedService, service?.name ?? null, now);
          id = service?.id || randomUUID();
        } else if (command.kind === "service.duplicate") {
          result = duplicateService(state, service!.name, now);
          storedService = result.state.services.at(-1);
          id = randomUUID();
          if (!storedService || storedService.name.length > 200)
            throw new BookingFailure("INVALID");
        } else if (command.kind === "service.enabled" || command.kind === "service.archive") {
          result = setServiceEnabled(
            state,
            service!.name,
            command.kind === "service.enabled" ? command.enabled : false,
            now,
          );
          storedService = result.state.services.find((s) => s.name === service!.name);
        } else if (command.kind === "staff.save" || command.kind === "staff.archive") {
          storedStaff =
            command.kind === "staff.save"
              ? command.draft
              : { ...staff!.configuration, name: staff!.name, active: false };
          result = saveStaff(state, storedStaff, staff?.name ?? null, now);
          id = staff?.id || randomUUID();
        } else if (command.kind === "preferences.save") {
          const preferences = command.preferences;
          validateWorkspaceSetup({
            name: organization.name,
            slug: organization.slug,
            staffName: "Validated resource",
            timezone: preferences.timezone,
            preferences,
            service: { name: "Validated service", duration: 30, buffer: 0, price: 0 },
          });
          if (preferences.holidays.some((date) => !validDate(date)))
            throw new BookingFailure("INVALID");
          if (preferences.verification) throw new BookingFailure("INTEGRATION_REQUIRED");
          result = updatePreferences(
            state,
            {
              ...preferences,
              allowed: preferences.allowed.map((email) => email.trim().toLowerCase()),
              restricted: preferences.restricted.map((email) => email.trim().toLowerCase()),
            },
            now,
          );
        } else if (command.kind === "business.save")
          result = updateBusiness(state, { business: command.name, industry: command.industry });
        else throw new BookingFailure("INVALID");
        if (result.error) throw new CommandFailure("RULE_REJECTED", result.error);
        const newVersion =
          command.kind === "service.duplicate" ||
          (command.kind === "service.save" && !service) ||
          (command.kind === "staff.save" && !staff)
            ? 1
            : version + 1;
        if (storedService) {
          if (service && command.kind !== "service.duplicate") {
            await connection.query(
              `UPDATE appointments SET service_snapshot=jsonb_set(service_snapshot,'{name}',to_jsonb($3::text)) WHERE organization_id=$1 AND service_id=$2 AND NOT(service_snapshot ? 'name')`,
              [organizationId, id, service.name],
            );
            await connection.query(
              `UPDATE services SET name=$3,duration=$4,buffer=$5,capacity=1,configuration=$6,enabled=$7,version=$8,archived_at=$9 WHERE organization_id=$1 AND id=$2`,
              [
                organizationId,
                id,
                storedService.name.trim(),
                storedService.duration,
                storedService.buffer,
                JSON.stringify(storedService),
                storedService.enabled !== false,
                newVersion,
                command.kind === "service.archive" ? new Date(now) : null,
              ],
            );
          } else
            await connection.query(
              "INSERT INTO services (organization_id,id,name,duration,buffer,capacity,configuration,enabled,version) VALUES ($1,$2,$3,$4,$5,1,$6,$7,1)",
              [
                organizationId,
                id,
                storedService.name.trim(),
                storedService.duration,
                storedService.buffer,
                JSON.stringify(storedService),
                storedService.enabled !== false,
              ],
            );
          if (service && service.name !== storedService.name)
            await connection.query("UPDATE organizations SET preferences=$2 WHERE id=$1", [
              organizationId,
              JSON.stringify(result.state.prefs),
            ]);
        }
        if (storedStaff) {
          if (staff)
            await connection.query(
              "UPDATE staff SET name=$3,configuration=$4,active=$5,version=$6,archived_at=$7 WHERE organization_id=$1 AND id=$2",
              [
                organizationId,
                id,
                storedStaff.name.trim(),
                JSON.stringify(storedStaff),
                storedStaff.active,
                newVersion,
                command.kind === "staff.archive" ? new Date(now) : null,
              ],
            );
          else
            await connection.query(
              "INSERT INTO staff (organization_id,id,name,configuration,active,version) VALUES ($1,$2,$3,$4,$5,1)",
              [
                organizationId,
                id,
                storedStaff.name.trim(),
                JSON.stringify(storedStaff),
                storedStaff.active,
              ],
            );
          if (staff && staff.name !== storedStaff.name)
            for (const changed of result.state.services.filter((s) => s.staff)) {
              const original = context.services.find((s) => s.name === changed.name)!;
              if (JSON.stringify(original.configuration.staff) !== JSON.stringify(changed.staff))
                await connection.query(
                  "UPDATE services SET configuration=$3,version=version+1 WHERE organization_id=$1 AND id=$2",
                  [organizationId, original.id, JSON.stringify(changed)],
                );
            }
        }
        if (command.kind === "preferences.save")
          await connection.query(
            "UPDATE organizations SET preferences=$2,timezone=$3 WHERE id=$1",
            [organizationId, JSON.stringify(result.state.prefs), result.state.prefs.timezone],
          );
        if (command.kind === "business.save")
          await connection.query("UPDATE organizations SET name=$2,industry=$3 WHERE id=$1", [
            organizationId,
            command.name.trim(),
            command.industry.trim(),
          ]);
        if (service || staff || command.kind === "preferences.save") {
          const [future] = await rows<{ n: number }>(
            connection,
            `SELECT count(*)::int AS n FROM appointments WHERE organization_id=$1 AND starts_at>$2 AND status NOT IN ('Cancelled','Completed','No-show') AND ($3::uuid IS NULL OR service_id=$3) AND ($4::uuid IS NULL OR staff_id=$4)`,
            [organizationId, new Date(now), service?.id ?? null, staff?.id ?? null],
          );
          if (future?.n)
            warnings = [
              `${future.n} existing future booking${future.n === 1 ? " is" : "s are"} retained. Review availability changes against those bookings.`,
            ];
        }
        await connection.query("UPDATE organizations SET version=version+1 WHERE id=$1", [
          organizationId,
        ]);
        const isCreate =
          command.kind === "service.duplicate" ||
          (command.kind === "service.save" && !service) ||
          (command.kind === "staff.save" && !staff);
        await appendTenantAudit(connection, {
          organizationId,
          actorUserId: identity.userId,
          permission: "business:write",
          operationId: command.operationId,
          action: command.kind,
          reason: "user-requested",
          outcome: "success",
          before: isCreate ? {} : { id, version },
          after: { id, version: newVersion },
        });
        await connection.query(
          "INSERT INTO workspace_events (id,organization_id,actor_user_id,action) VALUES ($1,$2,$3,$4)",
          [randomUUID(), organizationId, identity.userId, command.kind],
        );
        await connection.query(
          "INSERT INTO outbox (id,organization_id,kind,aggregate_id,payload) VALUES ($1,$2,$3,$4,$5)",
          [
            randomUUID(),
            organizationId,
            `${command.kind}.v${newVersion}`,
            id,
            JSON.stringify({ version: newVersion, operationId: command.operationId }),
          ],
        );
        const response: ResourceCommandResult = {
          id,
          kind: command.kind,
          version: newVersion,
          operationId: command.operationId,
          replayed: false,
          warnings,
        };
        await connection.query(
          "INSERT INTO operation_receipts (organization_id,actor_user_id,operation_id,kind,request_hash,response) VALUES ($1,$2,$3,$4,$5,$6)",
          [
            organizationId,
            identity.userId,
            command.operationId,
            command.kind,
            hash,
            JSON.stringify(response),
          ],
        );
        return response;
      },
      identity.userId,
    );
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "23505")
      throw new CommandFailure("RULE_REJECTED", "Another resource already uses this name.");
    throw error;
  }
}
