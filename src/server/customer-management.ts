import { randomBytes, randomUUID, createHash } from "node:crypto";
import { BookingFailure, rows } from "./booking-contract.ts";
import { CommandFailure } from "./command-errors.ts";
import {
  inTenantTransaction,
  type TransactionPool,
  type TransactionConnection,
} from "./transaction.ts";
import {
  requireWorkspacePermission,
  AccessDenied,
  type Identity,
  type Membership,
} from "./authorization.ts";
import { isRecord, onlyKeys } from "./request-guard.ts";
import { loadDomainState } from "./domain-state.ts";
import { customerCanChange } from "../lib/bookslot/lifecycle.ts";
import {
  reconfirmAppointment,
  rescheduleAppointment,
  transitionAppointment,
} from "../lib/bookslot/actions.ts";
import { zoned, shiftDate } from "../lib/bookslot/time.ts";
import { slotsFor, type Slot } from "../lib/bookslot/scheduling.ts";
import { requireUnambiguousInstant } from "../lib/bookslot/instants.ts";
import { publicPreferences } from "./public-business.ts";
import { scheduleReconfirmationReminder } from "./reconfirmation-scheduling.ts";

const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const secret = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export class ManagementUnavailable extends Error {
  constructor() {
    super("This appointment link is unavailable. Please contact the business.");
  }
}
const unavailable = () => {
  throw new ManagementUnavailable();
};
type Grant = {
  id: string;
  appointment_id: string;
  appointment_version: number;
  actions: ("cancel" | "reschedule" | "reconfirm")[];
  expires_at: Date;
  revoked_at: Date | null;
  exchanged_at: Date | null;
};
type Session = Grant & { session_id: string; session_expires: Date; session_revoked: Date | null };
type Change = {
  operationId: string;
  expectedVersion: number;
  action: "cancel" | "reschedule" | "reconfirm";
  date?: string;
  time?: string;
};
export function validateManagementChange(input: unknown): asserts input is Change {
  if (
    !isRecord(input) ||
    !uuid(input["operationId"]) ||
    !Number.isSafeInteger(input["expectedVersion"]) ||
    Number(input["expectedVersion"]) < 1 ||
    Number(input["expectedVersion"]) >= 2147483647 ||
    !["cancel", "reschedule", "reconfirm"].includes(String(input["action"])) ||
    !onlyKeys(
      input,
      input["action"] === "cancel" || input["action"] === "reconfirm"
        ? ["operationId", "expectedVersion", "action"]
        : ["operationId", "expectedVersion", "action", "date", "time"],
    )
  )
    throw new BookingFailure("INVALID");
  if (input["action"] === "reschedule") {
    if (
      typeof input["date"] !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(input["date"]) ||
      !Number.isFinite(Date.parse(input["date"] + "T00:00:00Z")) ||
      new Date(input["date"] + "T00:00:00Z").toISOString().slice(0, 10) !== input["date"] ||
      typeof input["time"] !== "string" ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(input["time"])
    )
      throw new BookingFailure("INVALID");
  }
}
async function lockWorkspace(connection: TransactionConnection, id: string) {
  if (!(await rows(connection, "SELECT id FROM organizations WHERE id=$1 FOR UPDATE", [id])).length)
    unavailable();
}
async function staffScope(
  connection: TransactionConnection,
  id: string,
  identity: Identity,
  appointmentId: string,
  now: number,
) {
  const [member] = await rows<Membership>(
    connection,
    `SELECT user_id AS "userId",organization_id::text AS "organizationId",role,active,staff_id::text AS "staffId" FROM memberships WHERE organization_id=$1 AND user_id=$2 FOR SHARE`,
    [id, identity.userId],
  );
  const actor = requireWorkspacePermission(identity, member ?? null, id, "appointments:write", now);
  await lockWorkspace(connection, id);
  const [appointment] = await rows<{ id: string; staff_id: string; version: number }>(
    connection,
    "SELECT id,staff_id,version FROM appointments WHERE organization_id=$1 AND id=$2",
    [id, appointmentId],
  );
  if (!appointment) throw new BookingFailure("NOT_FOUND");
  if (actor.role === "staff" && (!member?.staffId || member.staffId !== appointment.staff_id))
    throw new AccessDenied();
  return appointment;
}
/** Only authenticated staff can issue a link. No public contact lookup or automatic identity claim. */
export async function issueManagementLink(
  pool: TransactionPool,
  id: string,
  identity: Identity,
  input: unknown,
  canonicalOrigin: string,
  now = Date.now(),
) {
  if (
    !isRecord(input) ||
    !onlyKeys(input, ["appointmentId", "expectedVersion"]) ||
    !uuid(input["appointmentId"]) ||
    !Number.isInteger(input["expectedVersion"])
  )
    throw new BookingFailure("INVALID");
  const appointmentId = input["appointmentId"];
  const origin = new URL(canonicalOrigin);
  if (
    origin.origin !== canonicalOrigin ||
    origin.username ||
    origin.password ||
    (origin.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname))
  )
    throw new Error("Trusted management origin required");
  return inTenantTransaction(
    pool,
    id,
    async (connection) => {
      const appointment = await staffScope(connection, id, identity, appointmentId, now);
      if (appointment.version !== input["expectedVersion"])
        throw new CommandFailure(
          "VERSION_CONFLICT",
          "Appointment changed. Refresh before creating a link.",
        );
      const context = await loadDomainState(connection, id, zoned(now, "UTC").date, appointmentId),
        current = context.state.appointments.find((a) => a.serverId === appointmentId)!;
      if (
        !customerCanChange(current, context.state.prefs, zoned(now, context.state.prefs.timezone))
      )
        throw new CommandFailure(
          "RULE_REJECTED",
          "Online changes are closed for this appointment.",
        );
      const token = randomBytes(32).toString("base64url"),
        linkId = randomUUID(),
        expiresAt = new Date(now + 86400000);
      // Reissue is explicit revocation of older links and sessions for this appointment.
      await connection.query(
        "UPDATE customer_management_links SET revoked_at=$3 WHERE organization_id=$1 AND appointment_id=$2 AND revoked_at IS NULL",
        [id, appointmentId, new Date(now)],
      );
      await connection.query(
        `INSERT INTO customer_management_links (organization_id,id,appointment_id,token_digest,appointment_version,actions,created_by_user_id,created_at,expires_at) VALUES ($1,$2,$3,$4,$5,'["cancel","reschedule"]',$6,$7,$8)`,
        [
          id,
          linkId,
          appointmentId,
          digest(token),
          appointment.version,
          identity.userId,
          new Date(now),
          expiresAt,
        ],
      );
      await connection.query(
        `INSERT INTO workspace_events (id,organization_id,actor_user_id,action) VALUES ($1,$2,$3,'appointment.management-link-issued')`,
        [randomUUID(), id, identity.userId],
      );
      return {
        id: linkId,
        url: `${origin.origin}/manage?business=${encodeURIComponent(id)}#cap=${token}`,
        expiresAt: expiresAt.toISOString(),
      };
    },
    identity.userId,
  );
}
export async function revokeManagementLink(
  pool: TransactionPool,
  id: string,
  identity: Identity,
  appointmentId: string,
  now = Date.now(),
) {
  if (!uuid(appointmentId)) throw new BookingFailure("INVALID");
  return inTenantTransaction(
    pool,
    id,
    async (connection) => {
      await staffScope(connection, id, identity, appointmentId, now);
      await connection.query(
        "UPDATE customer_management_links SET revoked_at=$3 WHERE organization_id=$1 AND appointment_id=$2 AND revoked_at IS NULL",
        [id, appointmentId, new Date(now)],
      );
      await connection.query(
        `INSERT INTO workspace_events (id,organization_id,actor_user_id,action) VALUES ($1,$2,$3,'appointment.management-link-revoked')`,
        [randomUUID(), id, identity.userId],
      );
      return { revoked: true };
    },
    identity.userId,
  );
}
export async function exchangeManagementLink(
  pool: TransactionPool,
  id: string,
  input: unknown,
  now = Date.now(),
) {
  if (
    !isRecord(input) ||
    !onlyKeys(input, ["capability", "session"]) ||
    !secret(input["capability"]) ||
    (input["session"] !== undefined && !secret(input["session"]))
  )
    unavailable();
  const capability = (input as { capability: string }).capability;
  return inTenantTransaction(pool, id, async (connection) => {
    await lockWorkspace(connection, id);
    const [grant] = await rows<Grant>(
      connection,
      "SELECT * FROM customer_management_links WHERE organization_id=$1 AND token_digest=$2 FOR UPDATE",
      [id, digest(capability)],
    );
    if (!grant || grant.revoked_at || grant.expires_at.getTime() <= now) unavailable();
    const supplied = (input as { session?: string }).session;
    if (grant!.exchanged_at) {
      if (!supplied) unavailable();
      const [existing] = await rows<{ expires_at: Date; revoked_at: Date | null }>(
        connection,
        "SELECT expires_at,revoked_at FROM customer_management_sessions WHERE organization_id=$1 AND link_id=$2 AND token_digest=$3",
        [id, grant!.id, digest(supplied!)],
      );
      if (!existing || existing.revoked_at || existing.expires_at.getTime() <= now) unavailable();
      return { session: supplied!, expiresAt: existing!.expires_at.toISOString() };
    }
    const [appointment] = await rows<{ version: number; status: string }>(
      connection,
      "SELECT version,status FROM appointments WHERE organization_id=$1 AND id=$2",
      [id, grant!.appointment_id],
    );
    if (
      !appointment ||
      appointment.version !== grant!.appointment_version ||
      !["Confirmed", "Awaiting reconfirmation", "Pending verification"].includes(appointment.status)
    )
      unavailable();
    const token = supplied || randomBytes(32).toString("base64url"),
      sessionId = randomUUID(),
      expiresAt = new Date(Math.min(now + 15 * 60000, grant!.expires_at.getTime()));
    await connection.query(
      "UPDATE customer_management_links SET exchanged_at=$3 WHERE organization_id=$1 AND id=$2",
      [id, grant!.id, new Date(now)],
    );
    await connection.query(
      "INSERT INTO customer_management_sessions (organization_id,id,link_id,token_digest,created_at,expires_at) VALUES ($1,$2,$3,$4,$5,$6)",
      [id, sessionId, grant!.id, digest(token), new Date(now), expiresAt],
    );
    return { session: token, expiresAt: expiresAt.toISOString() };
  });
}
async function sessionScope(
  connection: TransactionConnection,
  id: string,
  token: string,
  now: number,
  allowUsed = false,
) {
  if (!secret(token)) unavailable();
  await lockWorkspace(connection, id);
  const [session] = await rows<Session>(
    connection,
    `SELECT l.*,s.id AS session_id,s.expires_at AS session_expires,s.revoked_at AS session_revoked FROM customer_management_sessions s JOIN customer_management_links l ON l.organization_id=s.organization_id AND l.id=s.link_id WHERE s.organization_id=$1 AND s.token_digest=$2 FOR UPDATE OF s,l`,
    [id, digest(token)],
  );
  if (
    !session ||
    session.revoked_at ||
    session.expires_at.getTime() <= now ||
    session.session_expires.getTime() <= now ||
    (!allowUsed && session.session_revoked)
  )
    unavailable();
  return session!;
}
async function appointmentContext(
  connection: TransactionConnection,
  id: string,
  session: Session,
  date: string,
  now: number,
  action?: Change["action"],
) {
  const context = await loadDomainState(connection, id, date, session.appointment_id);
  const current = context.state.appointments.find((a) => a.serverId === session.appointment_id),
    stored = context.stored.find((a) => a.id === session.appointment_id);
  if (!current || !stored || stored.version !== session.appointment_version) unavailable();
  if (action === "reconfirm") {
    if (!session.actions.includes("reconfirm") || current!.status !== "Awaiting reconfirmation")
      unavailable();
  } else if (
    session.actions.some((value) => value === "cancel" || value === "reschedule") &&
    !customerCanChange(current!, context.state.prefs, zoned(now, context.state.prefs.timezone))
  )
    throw new CommandFailure(
      "RULE_REJECTED",
      "Online changes are closed. Please contact the business.",
    );
  return { context, current: current!, stored: stored! };
}
function publicAppointment(stored: {
  id: string;
  version: number;
  date: string;
  time: string;
  timezone: string;
  startsAt: number;
  duration: number;
  service: string;
  staff: string;
  status: string;
}) {
  return {
    id: stored.id,
    version: stored.version,
    date: stored.date,
    time: stored.time,
    timezone: stored.timezone,
    startsAt: stored.startsAt,
    duration: stored.duration,
    service: stored.service,
    staff: stored.staff,
    status: stored.status,
  };
}
export async function readManagedAppointment(
  pool: TransactionPool,
  id: string,
  token: string,
  now = Date.now(),
) {
  return inTenantTransaction(pool, id, async (connection) => {
    const session = await sessionScope(connection, id, token, now),
      { context, stored } = await appointmentContext(
        connection,
        id,
        session,
        zoned(now, "UTC").date,
        now,
      );
    return {
      business: context.state.business,
      preferences: publicPreferences(context.state.prefs, context.state.prefs.timezone),
      appointment: publicAppointment(stored),
      actions: session.actions,
      changeTimezone: context.state.prefs.timezone,
      cancellationHours: context.state.prefs.cancellation,
    };
  });
}
export async function managedAvailability(
  pool: TransactionPool,
  id: string,
  token: string,
  input: unknown,
  now = Date.now(),
) {
  if (
    !isRecord(input) ||
    !onlyKeys(input, ["month"]) ||
    typeof input["month"] !== "string" ||
    !/^\d{4}-(0[1-9]|1[0-2])$/.test(input["month"])
  )
    throw new BookingFailure("INVALID");
  const month = input["month"];
  return inTenantTransaction(pool, id, async (connection) => {
    const session = await sessionScope(connection, id, token, now);
    if (!session.actions.includes("reschedule")) unavailable();
    const dates: string[] = [];
    for (
      let date = month + "-01";
      date.startsWith(month) && dates.length < 31;
      date = shiftDate(date, 1)
    )
      dates.push(date);
    const { context, current, stored } = await appointmentContext(
      connection,
      id,
      session,
      dates[0]!,
      now,
    );
    // Reload the whole bounded requested month, while retaining the original target.
    const window = await loadDomainState(
      connection,
      id,
      dates[0]!,
      session.appointment_id,
      dates.at(-1)!,
    );
    const service = window.services.find(
        (s) => s.id === stored.service_id && s.enabled && !s.archived_at,
      ),
      staff = window.staff.find((s) => s.id === stored.staff_id && s.active && !s.archived_at);
    if (!service || !staff || service.capacity !== 1)
      throw new CommandFailure(
        "RULE_REJECTED",
        "Rescheduling is unavailable. Please contact the business.",
      );
    const days: Record<string, Slot[]> = {};
    const excludeId = window.state.appointments.find((a) => a.serverId === stored.id)!.id;
    for (const date of dates)
      days[date] = slotsFor({
        appointments: window.state.appointments,
        services: window.state.services,
        staff: window.state.staff,
        prefs: window.state.prefs,
        service: {
          ...service.configuration,
          name: current.service,
          duration: current.duration,
          buffer: current.buffer ?? service.buffer,
          capacity: 1,
          enabled: true,
        },
        date,
        staffName: staff.name,
        now: zoned(now, context.state.prefs.timezone),
        excludeId,
      });
    return { days, timezone: context.state.prefs.timezone };
  });
}
export async function changeManagedAppointment(
  pool: TransactionPool,
  id: string,
  token: string,
  input: unknown,
  now = Date.now(),
) {
  validateManagementChange(input);
  const hash = digest(
    JSON.stringify({
      operationId: input.operationId,
      expectedVersion: input.expectedVersion,
      action: input.action,
      date: input.date ?? null,
      time: input.time ?? null,
    }),
  );
  try {
    return await inTenantTransaction(pool, id, async (connection) => {
      const session = await sessionScope(connection, id, token, now, true);
      const [receipt] = await rows<{ request_hash: string; response: Record<string, unknown> }>(
        connection,
        "SELECT request_hash,response FROM customer_management_receipts WHERE organization_id=$1 AND session_id=$2 AND operation_id=$3",
        [id, session.session_id, input.operationId],
      );
      if (receipt) {
        if (receipt.request_hash !== hash)
          throw new CommandFailure(
            "OPERATION_CONFLICT",
            "This operation was used for another change.",
          );
        return { ...receipt.response, replayed: true };
      }
      if (session.session_revoked || !session.actions.includes(input.action)) unavailable();
      const { context, current, stored } = await appointmentContext(
        connection,
        id,
        session,
        input.date ?? zoned(now, "UTC").date,
        now,
        input.action,
      );
      if (stored.version !== input.expectedVersion)
        throw new CommandFailure(
          "VERSION_CONFLICT",
          "Appointment changed. Reopen your appointment link.",
        );
      const state = context.state;
      if (input.action === "reschedule") {
        const service = context.services.find(
            (s) => s.id === stored.service_id && s.enabled && !s.archived_at,
          ),
          staff = context.staff.find((s) => s.id === stored.staff_id && s.active && !s.archived_at);
        if (!service || !staff || service.capacity !== 1)
          throw new CommandFailure(
            "RULE_REJECTED",
            "Rescheduling is unavailable. Please contact the business.",
          );
        state.services = state.services.map((s) =>
          s.name === service.name
            ? {
                ...s,
                name: current.service,
                duration: current.duration,
                buffer: current.buffer ?? s.buffer,
              }
            : s,
        );
      }
      const result =
        input.action === "cancel"
          ? transitionAppointment(state, current.id, "Cancelled", "customer", now)
          : input.action === "reschedule"
            ? rescheduleAppointment(state, current.id, input.date!, input.time!, "customer", now)
            : reconfirmAppointment(state, current.id, "customer", now);
      if (result.error) throw new CommandFailure("RULE_REJECTED", result.error);
      const changed = result.state.appointments.find((a) => a.id === current.id)!,
        version = stored.version + 1;
      if (input.action === "reschedule") {
        const start = requireUnambiguousInstant(changed.date, changed.time, state.prefs.timezone);
        await connection.query(
          "UPDATE appointments SET starts_at=$3,ends_at=$4,busy_until=$5,local_date=$6,local_time=$7,timezone=$8,reconfirmed_at=NULL WHERE organization_id=$1 AND id=$2",
          [
            id,
            stored.id,
            new Date(start),
            new Date(start + changed.duration * 60000),
            new Date(start + (changed.duration + stored.buffer) * 60000),
            changed.date,
            changed.time,
            state.prefs.timezone,
          ],
        );
      }
      await connection.query(
        "UPDATE appointments SET status=$3,version=$4,reconfirmed_at=$5,reconfirmation_reminder_sent_at=CASE WHEN $3='Confirmed' THEN reconfirmation_reminder_sent_at ELSE NULL END WHERE organization_id=$1 AND id=$2",
        [
          id,
          stored.id,
          changed.status,
          version,
          changed.reconfirmedAt ? new Date(changed.reconfirmedAt) : null,
        ],
      );
      if (input.action === "reschedule")
        await scheduleReconfirmationReminder(
          connection,
          id,
          stored.id,
          version,
          input.operationId,
          state.prefs,
          context.services.find((service) => service.id === stored.service_id)?.configuration
            .reconfirmation,
        );
      const action = "customer." + input.action;
      await connection.query(
        `INSERT INTO appointment_history (id,organization_id,appointment_id,actor,action,metadata) VALUES ($1,$2,$3,'customer',$4,$5)`,
        [
          randomUUID(),
          id,
          stored.id,
          action,
          JSON.stringify({
            oldDate: stored.date,
            oldTime: stored.time,
            date: changed.date,
            time: changed.time,
            status: changed.status,
          }),
        ],
      );
      await connection.query(
        "INSERT INTO workspace_events (id,organization_id,actor_user_id,action) VALUES ($1,$2,NULL,$3)",
        [randomUUID(), id, action],
      );
      await connection.query(
        "INSERT INTO outbox (id,organization_id,kind,aggregate_id,payload) VALUES ($1,$2,$3,$4,$5)",
        [
          randomUUID(),
          id,
          `${action}.v${version}`,
          stored.id,
          JSON.stringify({ version, operationId: input.operationId }),
        ],
      );
      if (input.action === "cancel")
        await connection.query(
          "INSERT INTO outbox (id,organization_id,kind,aggregate_id,payload) VALUES ($1,$2,'slot-rescue.release',$3,$4)",
          [
            randomUUID(),
            id,
            stored.id,
            JSON.stringify({ version, operationId: input.operationId }),
          ],
        );
      await connection.query(
        "UPDATE customer_management_sessions SET revoked_at=$3 WHERE organization_id=$1 AND id=$2",
        [id, session.session_id, new Date(now)],
      );
      const response = {
        id: stored.id,
        version,
        status: changed.status,
        oldAppointment: publicAppointment(stored),
        appointment: publicAppointment({
          ...stored,
          version,
          status: changed.status,
          ...(input.action === "reschedule"
            ? {
                date: changed.date,
                time: changed.time,
                startsAt: changed.startsAt!,
                timezone: state.prefs.timezone,
              }
            : {}),
        }),
        replayed: false,
      };
      await connection.query(
        "INSERT INTO customer_management_receipts (organization_id,session_id,operation_id,request_hash,response) VALUES ($1,$2,$3,$4,$5)",
        [id, session.session_id, input.operationId, hash, JSON.stringify(response)],
      );
      return response;
    });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "23P01")
      throw new BookingFailure("CONFLICT");
    throw error;
  }
}
