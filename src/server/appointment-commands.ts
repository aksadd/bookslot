import { createHash, randomUUID } from "node:crypto";
import {
  bookAppointment,
  correctAttendance,
  reconfirmAppointment,
  rescheduleAppointment,
  saveNotes,
  transitionAppointment,
  verifyAppointment,
} from "../lib/bookslot/actions.ts";
import type { AppointmentCommand, AppointmentCommandResult } from "../lib/bookslot/commands.ts";
import type { Appointment, Result } from "../lib/bookslot/types.ts";
import { requireUnambiguousInstant } from "../lib/bookslot/instants.ts";
import { BookingFailure, rows, validatePublicBooking } from "./booking.ts";
import { isRecord, onlyKeys } from "./request-guard.ts";
import {
  requireWorkspacePermission,
  AccessDenied,
  type Identity,
  type Membership,
} from "./authorization.ts";
import { inTenantTransaction, type TransactionPool } from "./transaction.ts";
import { scheduleReconfirmationReminder } from "./reconfirmation-scheduling.ts";
import { loadDomainState } from "./domain-state.ts";
import type { WorkspaceCommandResult } from "../lib/bookslot/workspace-commands.ts";
import { appendTenantAudit } from "./tenant-audit.ts";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isUUID = (value: unknown): value is string => typeof value === "string" && uuid.test(value);
const text = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length <= max;
import { CommandFailure } from "./command-errors.ts";
export { CommandFailure } from "./command-errors.ts";
import { customerForBooking } from "./customer-booking.ts";
export function validateAppointmentCommand(value: unknown): asserts value is AppointmentCommand {
  if (!isRecord(value) || !isUUID(value["operationId"]) || typeof value["kind"] !== "string")
    throw new BookingFailure("INVALID");
  if (value["kind"] === "appointment.create") {
    if (
      !onlyKeys(value, [
        "kind",
        "operationId",
        "serviceId",
        "staffId",
        "date",
        "time",
        "name",
        "email",
        "phone",
        "notes",
        "customerId",
      ])
    )
      throw new BookingFailure("INVALID");
    if (value["customerId"] !== undefined && !isUUID(value["customerId"]))
      throw new BookingFailure("INVALID");
    validatePublicBooking({
      serviceId: value["serviceId"],
      staffId: value["staffId"],
      date: value["date"],
      time: value["time"],
      name: value["name"],
      email: value["email"],
      phone: value["phone"],
      notes: value["notes"],
      idempotencyKey: value["operationId"],
    } as Parameters<typeof validatePublicBooking>[0]);
    return;
  }
  if (
    !isUUID(value["appointmentId"]) ||
    !Number.isSafeInteger(value["expectedVersion"]) ||
    Number(value["expectedVersion"]) < 1 ||
    Number(value["expectedVersion"]) >= 2147483647
  )
    throw new BookingFailure("INVALID");
  const common = ["kind", "operationId", "appointmentId", "expectedVersion"];
  switch (value["kind"]) {
    case "appointment.status":
      if (
        !onlyKeys(value, [...common, "status", "reason"]) ||
        typeof value["status"] !== "string" ||
        !["Cancelled", "In progress", "Completed", "No-show"].includes(value["status"]) ||
        (value["reason"] !== undefined && !text(value["reason"], 500))
      )
        throw new BookingFailure("INVALID");
      break;
    case "appointment.attendance":
      if (
        !onlyKeys(value, [...common, "status"]) ||
        typeof value["status"] !== "string" ||
        !["Completed", "No-show"].includes(value["status"])
      )
        throw new BookingFailure("INVALID");
      break;
    case "appointment.notes":
      if (!onlyKeys(value, [...common, "notes"]) || !text(value["notes"], 4000))
        throw new BookingFailure("INVALID");
      break;
    case "appointment.reschedule": {
      if (
        !onlyKeys(value, [...common, "date", "time"]) ||
        typeof value["date"] !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(value["date"]) ||
        typeof value["time"] !== "string" ||
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(value["time"])
      )
        throw new BookingFailure("INVALID");
      const date = new Date(`${value["date"]}T00:00:00Z`);
      if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value["date"])
        throw new BookingFailure("INVALID");
      break;
    }
    case "appointment.reconfirm":
    case "appointment.verify":
      if (!onlyKeys(value, common)) throw new BookingFailure("INVALID");
      break;
    default:
      throw new BookingFailure("INVALID");
  }
}
function canonicalHash(command: AppointmentCommand) {
  // Flat, strictly validated command. Sorting removes object-key order from replay semantics.
  return createHash("sha256")
    .update(
      JSON.stringify(
        Object.fromEntries(Object.entries(command).sort(([a], [b]) => a.localeCompare(b))),
      ),
    )
    .digest("hex");
}

/** Session identity is supplied by the server only. No provider/network work within this transaction. */
export async function executeAppointmentCommand(
  pool: TransactionPool,
  organizationId: string,
  identity: Identity,
  input: unknown,
  now = Date.now(),
): Promise<AppointmentCommandResult> {
  validateAppointmentCommand(input);
  const command = input;
  const hash = canonicalHash(command);
  try {
    return await inTenantTransaction(
      pool,
      organizationId,
      async (connection) => {
        const [member] = await rows<Membership>(
          connection,
          `SELECT user_id AS "userId",organization_id::text AS "organizationId",role,active,staff_id::text AS "staffId" FROM memberships WHERE organization_id=$1 AND user_id=$2 FOR SHARE`,
          [organizationId, identity.userId],
        );
        const actor = requireWorkspacePermission(
          identity,
          member ?? null,
          organizationId,
          "appointments:write",
          now,
        );
        // Same lock as public booking, so state checks + writes serialize across every writer.
        if (
          !(
            await rows(connection, "SELECT id FROM organizations WHERE id=$1 FOR UPDATE", [
              organizationId,
            ])
          ).length
        )
          throw new BookingFailure("NOT_FOUND");
        const [previous] = await rows<{ request_hash: string; response: AppointmentCommandResult }>(
          connection,
          "SELECT request_hash,response FROM operation_receipts WHERE organization_id=$1 AND actor_user_id=$2 AND operation_id=$3",
          [organizationId, identity.userId, command.operationId],
        );
        if (previous) {
          if (previous.request_hash !== hash)
            throw new CommandFailure(
              "OPERATION_CONFLICT",
              "This operation was already used for different changes.",
            );
          // Re-check resource permission even on replay after staff assignment changes.
          const [target] = await rows<{ staff_id: string }>(
            connection,
            "SELECT staff_id FROM appointments WHERE organization_id=$1 AND id=$2",
            [organizationId, previous.response.id],
          );
          if (!target || (actor.role === "staff" && member?.staffId !== target.staff_id))
            throw new AccessDenied();
          return { ...previous.response, replayed: true };
        }
        const existing =
          command.kind === "appointment.create"
            ? undefined
            : (
                await rows<{ id: string; version: number; date: string; staff_id: string }>(
                  connection,
                  "SELECT id,version,local_date::text AS date,staff_id FROM appointments WHERE organization_id=$1 AND id=$2 FOR UPDATE",
                  [organizationId, command.appointmentId],
                )
              )[0];
        if (command.kind !== "appointment.create" && !existing)
          throw new BookingFailure("NOT_FOUND");
        const resourceId =
          command.kind === "appointment.create" ? command.staffId : existing!.staff_id;
        if (actor.role === "staff" && (!member?.staffId || member.staffId !== resourceId))
          throw new AccessDenied();
        if (
          existing &&
          command.kind !== "appointment.create" &&
          command.expectedVersion !== existing.version
        )
          throw new CommandFailure(
            "VERSION_CONFLICT",
            "This appointment changed in another session. Refresh before making changes.",
            existing.version,
          );
        const date =
          command.kind === "appointment.create" || command.kind === "appointment.reschedule"
            ? command.date
            : existing!.date;
        const context = await loadDomainState(connection, organizationId, date, existing?.id);
        const state = context.state;
        const current = existing
          ? state.appointments.find((a) => a.serverId === existing.id)
          : undefined;
        const serviceId =
          command.kind === "appointment.create"
            ? command.serviceId
            : context.stored.find((a) => a.id === existing?.id)?.service_id;
        const selectedService = context.services.find((s) => s.id === serviceId);
        const selectedStaff = context.staff.find((s) => s.id === resourceId);
        let result: Result;
        if (command.kind === "appointment.create") {
          if (
            !selectedService ||
            !selectedStaff ||
            !selectedService.enabled ||
            !selectedStaff.active
          )
            throw new BookingFailure("NOT_FOUND");
          if (selectedService.capacity !== 1) throw new BookingFailure("INTEGRATION_REQUIRED");
          result = bookAppointment(
            state,
            {
              name: command.name,
              email: command.email,
              phone: command.phone || "",
              notes: command.notes || "",
              date,
              time: command.time,
              service: selectedService.name,
              staff: selectedStaff.name,
              source: "business",
              verified: true,
            },
            now,
          );
        } else {
          if (!current) throw new BookingFailure("NOT_FOUND");
          switch (command.kind) {
            case "appointment.status":
              result = transitionAppointment(
                state,
                current.id,
                command.status,
                "business",
                now,
                command.reason,
              );
              break;
            case "appointment.notes":
              result = saveNotes(state, current.id, command.notes, now);
              break;
            case "appointment.attendance":
              result = correctAttendance(state, current.id, command.status, now);
              break;
            case "appointment.reconfirm":
              result = reconfirmAppointment(state, current.id, "business", now);
              break;
            case "appointment.verify":
              result = verifyAppointment(state, current.id, "business", now);
              break;
            case "appointment.reschedule":
              if (!selectedService?.enabled || !selectedStaff?.active)
                throw new CommandFailure(
                  "RULE_REJECTED",
                  "This service or specialist is no longer available for rescheduling.",
                );
              // The booked label, duration and buffer remain historical even after defaults change.
              state.services = state.services.map((s) =>
                s.name === selectedService.name
                  ? {
                      ...s,
                      name: current.service,
                      duration: current.duration,
                      buffer: current.buffer ?? s.buffer,
                    }
                  : s,
              );
              result = rescheduleAppointment(
                state,
                current.id,
                date,
                command.time,
                "business",
                now,
              );
              break;
          }
        }
        if (result.error) throw new CommandFailure("RULE_REJECTED", result.error);
        const changed = result.state.appointments.find((a) => a.id === result.id)!;
        const id = existing?.id || randomUUID();
        const version = existing ? existing.version + 1 : 1;
        const start =
          command.kind === "appointment.create" || command.kind === "appointment.reschedule"
            ? requireUnambiguousInstant(changed.date, changed.time, state.prefs.timezone)
            : 0;
        const buffer = current?.buffer ?? selectedService?.buffer ?? 0;
        if (!existing) {
          const customer = await customerForBooking(
            connection,
            organizationId,
            { name: changed.name, email: changed.email, phone: changed.phone || "" },
            identity.userId,
            command.kind === "appointment.create" ? command.customerId : undefined,
            actor.role === "staff" ? member!.staffId! : undefined,
          );
          await connection.query(
            `INSERT INTO appointments (organization_id,id,staff_id,service_id,customer_name,customer_email,customer_phone,notes,starts_at,ends_at,busy_until,local_date,local_time,timezone,status,idempotency_key,request_hash,version,buffer_minutes,service_snapshot,customer_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,1,$18,$19,$20)`,
            [
              organizationId,
              id,
              resourceId,
              serviceId,
              customer.name,
              customer.email,
              customer.phone,
              changed.notes,
              new Date(start),
              new Date(start + changed.duration * 60000),
              new Date(start + (changed.duration + buffer) * 60000),
              changed.date,
              changed.time,
              state.prefs.timezone,
              changed.status,
              command.operationId,
              hash,
              buffer,
              JSON.stringify({
                name: selectedService!.name,
                price: selectedService!.configuration.price ?? null,
                duration: changed.duration,
                buffer,
              }),
              customer.id,
            ],
          );
        } else {
          // Only a reschedule changes instants/timezone; notes/status do not reinterpret old wall times.
          if (command.kind === "appointment.reschedule")
            await connection.query(
              `UPDATE appointments SET starts_at=$3,ends_at=$4,busy_until=$5,local_date=$6,local_time=$7,timezone=$8,reconfirmed_at=NULL WHERE organization_id=$1 AND id=$2`,
              [
                organizationId,
                id,
                new Date(start),
                new Date(start + changed.duration * 60000),
                new Date(start + (changed.duration + buffer) * 60000),
                changed.date,
                changed.time,
                state.prefs.timezone,
              ],
            );
          await connection.query(
            "UPDATE appointments SET status=$3,notes=$4,version=$5,reconfirmed_at=$6 WHERE organization_id=$1 AND id=$2",
            [
              organizationId,
              id,
              changed.status,
              changed.notes,
              version,
              changed.reconfirmedAt ? new Date(changed.reconfirmedAt) : null,
            ],
          );
        }
        if (command.kind === "appointment.create" || command.kind === "appointment.reschedule")
          await scheduleReconfirmationReminder(
            connection,
            organizationId,
            id,
            version,
            command.operationId,
            state.prefs,
            selectedService?.configuration.reconfirmation,
          );
        await connection.query(
          `INSERT INTO appointment_history (id,organization_id,appointment_id,actor,action,metadata) VALUES ($1,$2,$3,'business',$4,$5)`,
          [
            randomUUID(),
            organizationId,
            id,
            command.kind,
            JSON.stringify({
              version,
              operationId: command.operationId,
              actorUserId: identity.userId,
              ...(command.kind === "appointment.status" ? { status: command.status } : {}),
              ...(command.kind === "appointment.reschedule"
                ? {
                    oldDate: current!.date,
                    oldTime: current!.time,
                    date: changed.date,
                    time: changed.time,
                  }
                : {}),
            }),
          ],
        );
        await connection.query(
          "INSERT INTO workspace_events (id,organization_id,actor_user_id,action) VALUES ($1,$2,$3,$4)",
          [randomUUID(), organizationId, identity.userId, command.kind],
        );
        await appendTenantAudit(connection, {
          organizationId,
          actorUserId: identity.userId,
          permission: "appointments:write",
          operationId: command.operationId,
          action: command.kind,
          reason: "user-requested",
          outcome: "success",
          before: existing
            ? {
                id,
                version: existing.version,
                status: current!.status,
                date: existing.date,
                time: current!.time,
                staffId: existing.staff_id,
              }
            : {},
          after: {
            id,
            version,
            status: changed.status,
            date: changed.date,
            time: changed.time,
            staffId: resourceId,
            ...(serviceId ? { serviceId } : {}),
          },
        });
        await connection.query(
          `INSERT INTO outbox (id,organization_id,kind,aggregate_id,payload) VALUES ($1,$2,$3,$4,$5)`,
          [
            randomUUID(),
            organizationId,
            `${command.kind}.v${version}`,
            id,
            JSON.stringify({ version, operationId: command.operationId }),
          ],
        );
        if (command.kind === "appointment.status" && changed.status === "Cancelled")
          await connection.query(
            `INSERT INTO outbox (id,organization_id,kind,aggregate_id,payload) VALUES ($1,$2,'slot-rescue.release',$3,$4)`,
            [
              randomUUID(),
              organizationId,
              id,
              JSON.stringify({ version, operationId: command.operationId }),
            ],
          );
        const response: AppointmentCommandResult = {
          id,
          version,
          status: changed.status,
          date: changed.date,
          time: changed.time,
          operationId: command.operationId,
          replayed: false,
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
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      ["23P01", "23505"].includes(String(error.code))
    )
      throw new BookingFailure("CONFLICT");
    throw error;
  }
}

export async function readAppointmentCommandReceipt(
  pool: TransactionPool,
  organizationId: string,
  identity: Identity,
  operationId: string,
) {
  if (!isUUID(operationId)) throw new BookingFailure("INVALID");
  return inTenantTransaction(
    pool,
    organizationId,
    async (connection) => {
      const [member] = await rows<Membership>(
        connection,
        `SELECT user_id AS "userId",organization_id::text AS "organizationId",role,active,staff_id::text AS "staffId" FROM memberships WHERE organization_id=$1 AND user_id=$2 FOR SHARE`,
        [organizationId, identity.userId],
      );
      const actor = requireWorkspacePermission(
        identity,
        member ?? null,
        organizationId,
        "appointments:write",
      );
      // Wait for a writer holding the workspace lock before deciding whether its receipt exists.
      await connection.query("SELECT id FROM organizations WHERE id=$1 FOR UPDATE", [
        organizationId,
      ]);
      const [receipt] = await rows<{ response: WorkspaceCommandResult; kind: string }>(
        connection,
        "SELECT response,kind FROM operation_receipts WHERE organization_id=$1 AND actor_user_id=$2 AND operation_id=$3",
        [organizationId, identity.userId, operationId],
      );
      if (!receipt) return { found: false as const };
      if (!receipt.kind.startsWith("appointment.")) {
        requireWorkspacePermission(identity, member ?? null, organizationId, "business:write");
        return { found: true as const, result: receipt.response };
      }
      const [target] = await rows<{ staff_id: string }>(
        connection,
        "SELECT staff_id FROM appointments WHERE organization_id=$1 AND id=$2",
        [organizationId, receipt.response.id],
      );
      if (!target || (actor.role === "staff" && member?.staffId !== target.staff_id))
        throw new AccessDenied();
      return { found: true as const, result: receipt.response };
    },
    identity.userId,
  );
}
