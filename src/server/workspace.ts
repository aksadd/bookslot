import { randomUUID, createHash } from "node:crypto";
import {
  inTenantTransaction,
  type TransactionConnection,
  type TransactionPool,
} from "./transaction.ts";
import { BookingFailure } from "./booking.ts";
import { isRecord, onlyKeys } from "./request-guard.ts";
import { requireVerifiedIdentity } from "./identity-verification.ts";
import type { Preferences } from "../lib/bookslot/types.ts";
import { isServiceReconfirmationPolicy } from "../lib/bookslot/lifecycle.ts";
import { rows } from "./booking-contract.ts";
import { AccessDenied } from "./authorization.ts";
import { CommandFailure } from "./command-errors.ts";
import type { WorkspaceSetup, WorkspaceCreationResult } from "../lib/bookslot/workspace-setup.ts";
export type { WorkspaceSetup } from "../lib/bookslot/workspace-setup.ts";

export type WorkspaceCreationGuard = {
  beforeCreate(connection: TransactionConnection, input: WorkspaceSetup): Promise<void>;
  afterCreate(connection: TransactionConnection, result: WorkspaceCreationResult): Promise<void>;
};

const operationUUID = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const stable = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(stable)
    : isRecord(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, stable(value[key])]),
        )
      : value;
const text = (value: unknown, min: number, max: number): value is string =>
  typeof value === "string" && value.trim().length >= min && value.length <= max;
const integer = (value: unknown, min: number, max: number) =>
  Number.isInteger(value) && Number(value) >= min && Number(value) <= max;
export function validateWorkspaceSetup(input: WorkspaceSetup) {
  const invalid = () => {
    throw new BookingFailure("INVALID");
  };
  if (
    !isRecord(input) ||
    !onlyKeys(input, ["name", "slug", "staffName", "timezone", "service", "preferences"]) ||
    !text(input.name, 1, 200) ||
    !text(input.staffName, 1, 200) ||
    !text(input.slug, 3, 63) ||
    !/^[a-z0-9][a-z0-9-]{2,62}$/.test(input.slug) ||
    !text(input.timezone, 1, 100)
  )
    return invalid();
  try {
    new Intl.DateTimeFormat("en", { timeZone: input.timezone });
  } catch {
    return invalid();
  }
  const prefs = input.preferences;
  const service = input.service;
  if (
    !isRecord(service) ||
    !onlyKeys(service, [
      "name",
      "duration",
      "buffer",
      "price",
      "location",
      "description",
      "reconfirmation",
    ]) ||
    !text(service.name, 1, 200) ||
    !integer(service.duration, 5, 1440) ||
    !integer(service.buffer, 0, 1440) ||
    !Number.isFinite(service.price) ||
    service.price < 0 ||
    service.price > 1000000 ||
    (service.reconfirmation !== undefined &&
      !isServiceReconfirmationPolicy(service.reconfirmation)) ||
    !isRecord(prefs) ||
    typeof prefs.verification !== "boolean" ||
    typeof prefs.duplicateDetection !== "boolean" ||
    !integer(prefs.advance, 1, 365) ||
    !integer(prefs.notice, 0, 720) ||
    !integer(prefs.slotStep, 5, 120) ||
    !integer(prefs.maxBookings, 1, 100)
  )
    return invalid();
  if (
    (service.location !== undefined &&
      !["In person", "Virtual"].includes(String(service.location))) ||
    (service.description !== undefined && !text(service.description, 0, 1000))
  )
    return invalid();
  const allowedKeys = [
    "timezone",
    "address",
    "contact",
    "phone",
    "accent",
    "welcome",
    "appearance",
    "presentation",
    "showPrices",
    "notice",
    "advance",
    "cancellation",
    "slotStep",
    "reminder",
    "deadline",
    "grace",
    "autoRelease",
    "manualReview",
    "waitlistRecovery",
    "recoveryMode",
    "offerMinutes",
    "verification",
    "duplicateDetection",
    "maxBookings",
    "channels",
    "weekly",
    "holidays",
    "restricted",
    "allowed",
    "serviceOrder",
  ];
  if (!onlyKeys(prefs, allowedKeys)) return invalid();
  // Legacy minimal setups are accepted; all provided optional fields still have bounds.
  for (const [key, max] of Object.entries({
    address: 500,
    contact: 320,
    phone: 50,
    welcome: 1000,
    timezone: 100,
  })) {
    const value = prefs[key as keyof Preferences];
    if (value !== undefined && !text(value, 0, max)) return invalid();
  }
  if (
    prefs.contact !== undefined &&
    prefs.contact.trim() !== "" &&
    !/^\S+@\S+\.\S+$/.test(prefs.contact.trim())
  )
    return invalid();
  if (prefs.accent !== undefined && !/^#[0-9a-f]{6}$/i.test(prefs.accent)) return invalid();
  if (prefs.appearance !== undefined && !["Light", "Dark", "System"].includes(prefs.appearance))
    return invalid();
  if (prefs.presentation !== undefined && !["cards", "list"].includes(prefs.presentation))
    return invalid();
  if (prefs.recoveryMode !== undefined && !["manual", "auto"].includes(prefs.recoveryMode))
    return invalid();
  for (const key of ["showPrices", "autoRelease", "manualReview", "waitlistRecovery"] as const)
    if (prefs[key] !== undefined && typeof prefs[key] !== "boolean") return invalid();
  for (const [key, max] of Object.entries({
    cancellation: 720,
    reminder: 720,
    deadline: 720,
    grace: 1440,
    offerMinutes: 1440,
  })) {
    const value = prefs[key as keyof Preferences];
    if (value !== undefined && !integer(value, 0, max)) return invalid();
  }
  for (const list of [prefs.allowed, prefs.restricted, prefs.holidays]) {
    if (!Array.isArray(list) || list.length > 500 || list.some((value) => !text(value, 1, 320)))
      return invalid();
  }
  if (prefs.allowed.concat(prefs.restricted).some((value) => !/^\S+@\S+\.\S+$/.test(value.trim())))
    return invalid();
  if (prefs.holidays.some((value) => !/^\d{4}-\d{2}-\d{2}$/.test(value))) return invalid();
  if (
    prefs.channels !== undefined &&
    (!Array.isArray(prefs.channels) ||
      prefs.channels.length > 3 ||
      new Set(prefs.channels).size !== prefs.channels.length ||
      prefs.channels.some((value) => !["Email", "SMS", "WhatsApp"].includes(value)))
  )
    return invalid();
  if (prefs.reminder !== undefined && prefs.reminder < 1) return invalid();
  if (prefs.deadline !== undefined && prefs.deadline < 1) return invalid();
  if (
    prefs.reminder !== undefined &&
    prefs.deadline !== undefined &&
    prefs.deadline >= prefs.reminder
  )
    return invalid();
  if (
    prefs.autoRelease === true &&
    prefs.manualReview === false &&
    (prefs.reminder === 0 ||
      !prefs.channels?.length ||
      (prefs.grace ?? 0) >= (prefs.deadline ?? 0) * 60)
  )
    return invalid();
  if (
    prefs.serviceOrder !== undefined &&
    (!Array.isArray(prefs.serviceOrder) ||
      prefs.serviceOrder.length > 100 ||
      prefs.serviceOrder.some((value) => !text(value, 1, 200)))
  )
    return invalid();
  if (!isRecord(prefs.weekly) || !onlyKeys(prefs.weekly, ["0", "1", "2", "3", "4", "5", "6"]))
    return invalid();
  for (let day = 0; day < 7; day++) {
    const hours = prefs.weekly[String(day)];
    if (
      !isRecord(hours) ||
      !onlyKeys(hours, ["enabled", "start", "end"]) ||
      typeof hours.enabled !== "boolean" ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(hours.start) ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(hours.end) ||
      (hours.enabled && hours.start >= hours.end)
    )
      return invalid();
  }
}

/** Authenticated user ID comes exclusively from Better Auth's server session. No automatic demo data. */
export async function createWorkspace(
  pool: TransactionPool,
  userId: string,
  input: WorkspaceSetup,
  operationId?: string,
  guard?: WorkspaceCreationGuard,
): Promise<WorkspaceCreationResult> {
  validateWorkspaceSetup(input);
  if (operationId !== undefined && !operationUUID(operationId)) throw new BookingFailure("INVALID");
  const hash = operationId
    ? createHash("sha256")
        .update(
          JSON.stringify(
            stable({
              ...input,
              name: input.name.trim(),
              staffName: input.staffName.trim(),
              service: { ...input.service, name: input.service.name.trim() },
              preferences: {
                ...input.preferences,
                timezone: input.timezone,
                allowed: input.preferences.allowed.map((email) => email.trim().toLowerCase()),
                restricted: input.preferences.restricted.map((email) => email.trim().toLowerCase()),
              },
            }),
          ),
        )
        .digest("hex")
    : null;
  const id = randomUUID();
  const staffId = randomUUID();
  const serviceId = randomUUID();
  return inTenantTransaction(
    pool,
    id,
    async (connection) => {
      if (operationId)
        await connection.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [userId]);
      await requireVerifiedIdentity(connection, userId);
      if (guard) await guard.beforeCreate(connection, input);
      if (operationId) {
        const [receipt] = await rows<{
          request_hash: string;
          workspace_id: string | null;
          response: WorkspaceCreationResult;
        }>(
          connection,
          "SELECT request_hash,workspace_id,response FROM workspace_creation_receipts WHERE user_id=$1 AND operation_id=$2",
          [userId, operationId],
        );
        if (receipt) {
          if (receipt.request_hash !== hash)
            throw new CommandFailure(
              "OPERATION_CONFLICT",
              "This creation operation was already used for different settings.",
            );
          if (!receipt.workspace_id) throw new BookingFailure("NOT_FOUND");
          await connection.query("SELECT set_config('bookslot.organization_id',$1,true)", [
            receipt.workspace_id,
          ]);
          const [member] = await rows<{ role: string; active: boolean }>(
            connection,
            "SELECT role,active FROM memberships WHERE organization_id=$1 AND user_id=$2 FOR SHARE",
            [receipt.workspace_id, userId],
          );
          if (!member?.active || member.role !== "owner") throw new AccessDenied();
          const result = { ...receipt.response, replayed: true };
          if (guard) await guard.afterCreate(connection, result);
          return result;
        }
      }
      await connection.query(
        "INSERT INTO organizations (id,slug,name,timezone,preferences) VALUES ($1,$2,$3,$4,$5)",
        [
          id,
          input.slug,
          input.name.trim(),
          input.timezone,
          JSON.stringify({
            ...input.preferences,
            allowed: input.preferences.allowed.map((email) => email.trim().toLowerCase()),
            restricted: input.preferences.restricted.map((email) => email.trim().toLowerCase()),
            timezone: input.timezone,
          }),
        ],
      );
      await connection.query(
        "INSERT INTO memberships (organization_id,user_id,role) VALUES ($1,$2,'owner')",
        [id, userId],
      );
      await connection.query(
        "INSERT INTO staff (organization_id,id,name,configuration) VALUES ($1,$2,$3,$4)",
        [
          id,
          staffId,
          input.staffName.trim(),
          JSON.stringify({ role: "Owner", color: "lavender", daysOff: [], timeOff: [] }),
        ],
      );
      await connection.query(
        "INSERT INTO services (organization_id,id,name,duration,buffer,configuration) VALUES ($1,$2,$3,$4,$5,$6)",
        [
          id,
          serviceId,
          input.service.name.trim(),
          input.service.duration,
          input.service.buffer,
          JSON.stringify({
            price: input.service.price,
            description: input.service.description?.trim() ?? "",
            location: input.service.location ?? "In person",
            staff: [input.staffName.trim()],
            ...(input.service.reconfirmation
              ? { reconfirmation: input.service.reconfirmation }
              : {}),
          }),
        ],
      );
      const result: WorkspaceCreationResult = {
        id,
        staffId,
        serviceId,
        published: false,
        ...(operationId ? { replayed: false } : {}),
      };
      if (operationId) {
        await connection.query(
          "INSERT INTO workspace_events(id,organization_id,actor_user_id,action) VALUES($1,$2,$3,'workspace.created')",
          [randomUUID(), id, userId],
        );
        await connection.query(
          "INSERT INTO outbox(id,organization_id,kind,aggregate_id,payload) VALUES($1,$2,'workspace.created',$2,$3)",
          [randomUUID(), id, JSON.stringify({ operationId })],
        );
        await connection.query(
          "INSERT INTO workspace_creation_receipts(user_id,operation_id,workspace_id,request_hash,response) VALUES($1,$2,$3,$4,$5)",
          [userId, operationId, id, hash, JSON.stringify(result)],
        );
      }
      if (guard) await guard.afterCreate(connection, result);
      return result;
    },
    userId,
  );
}

export async function workspaceCreationStatus(
  pool: TransactionPool,
  userId: string,
  operationId: unknown,
) {
  if (!operationUUID(operationId)) throw new BookingFailure("INVALID");
  return inTenantTransaction(
    pool,
    "user-list",
    async (connection) => {
      await connection.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [userId]);
      await requireVerifiedIdentity(connection, userId);
      const [receipt] = await rows<{
        workspace_id: string | null;
        response: WorkspaceCreationResult;
      }>(
        connection,
        "SELECT workspace_id,response FROM workspace_creation_receipts WHERE user_id=$1 AND operation_id=$2",
        [userId, operationId],
      );
      if (!receipt) return { found: false as const };
      if (!receipt.workspace_id) return { found: true as const, unavailable: true as const };
      await connection.query("SELECT set_config('bookslot.organization_id',$1,true)", [
        receipt.workspace_id,
      ]);
      const [member] = await rows<{ role: string; active: boolean }>(
        connection,
        "SELECT role,active FROM memberships WHERE organization_id=$1 AND user_id=$2 FOR SHARE",
        [receipt.workspace_id, userId],
      );
      if (!member?.active || member.role !== "owner") throw new AccessDenied();
      return { found: true as const, result: { ...receipt.response, replayed: true } };
    },
    userId,
  );
}
