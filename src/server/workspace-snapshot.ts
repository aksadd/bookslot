import { rows, BookingFailure } from "./booking.ts";
import { historyLabel } from "./appointment-history.ts";
import { shiftDate, shiftMonth, zoned, toTime } from "../lib/bookslot/time.ts";
import { policyFromReconfirmationSnapshot } from "../lib/bookslot/lifecycle.ts";
import type {
  DurableJobState,
  Preferences,
  ReconfirmationDeliveryStatus,
  Service,
  Staff,
  Status,
} from "../lib/bookslot/types.ts";
import type { TransactionConnection } from "./transaction.ts";
import type { WorkspaceRole } from "./authorization.ts";

/** Called only after session/membership authorization on the same transaction connection. */
export async function workspaceSnapshot(
  connection: TransactionConnection,
  id: string,
  month?: string,
  scope: {
    role: WorkspaceRole;
    staffId: string | null;
    userId?: string;
    sessionId?: string;
  } = {
    role: "owner",
    staffId: null,
  },
) {
  const [business] = await rows<{
    name: string;
    industry: string;
    version: number;
    published: boolean;
    event_token: string;
    timezone: string;
    preferences: Preferences;
  }>(
    connection,
    "SELECT name,industry,version,published,event_token,timezone,preferences FROM organizations WHERE id=$1 FOR SHARE",
    [id],
  );
  if (!business) throw new BookingFailure("NOT_FOUND");
  const selected = month || zoned(Date.now(), business.timezone).date.slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(selected)) throw new BookingFailure("INVALID");
  const from = shiftDate(`${selected}-01`, -7),
    to = shiftDate(shiftMonth(`${selected}-01`, 1), 35);
  const services = await rows<{
    id: string;
    name: string;
    duration: number;
    buffer: number;
    capacity: number;
    enabled: boolean;
    version: number;
    configuration: Service;
  }>(
    connection,
    "SELECT * FROM services WHERE organization_id=$1 AND archived_at IS NULL ORDER BY name",
    [id],
  );
  const staff = await rows<{
    id: string;
    name: string;
    active: boolean;
    version: number;
    configuration: Staff;
  }>(
    connection,
    "SELECT * FROM staff WHERE organization_id=$1 AND archived_at IS NULL ORDER BY name",
    [id],
  );
  const appointments = await rows<{
    id: string;
    name: string;
    email: string;
    phone: string;
    notes: string;
    date: string;
    time: string;
    duration: number;
    status: Status;
    service: string;
    staff: string;
    createdAt: number;
    startsAt: number;
    previewTotal: number;
    originalId: string | null;
    reminderSentAt: number | null;
    reconfirmedAt: number | null;
    reconfirmationPolicy: unknown;
  }>(
    connection,
    `SELECT count(*) OVER()::int AS "previewTotal",a.id,a.customer_id AS "customerId",a.version,a.buffer_minutes AS buffer,a.customer_name AS name,a.customer_email AS email,a.customer_phone AS phone,a.notes,
     a.local_date::text AS date,to_char(a.local_time,'HH24:MI') AS time,
     extract(epoch FROM(a.ends_at-a.starts_at))::int/60 AS duration,a.status,s.name AS staff,coalesce(a.service_snapshot->>'name',v.name) AS service,
     (extract(epoch FROM a.created_at)*1000)::float8 AS "createdAt",a.timezone,
     (extract(epoch FROM a.starts_at)*1000)::float8 AS "startsAt",(extract(epoch FROM a.busy_until)*1000)::float8 AS "busyUntil",
     a.original_id::text AS "originalId",
     (extract(epoch FROM a.reconfirmation_reminder_sent_at)*1000)::float8 AS "reminderSentAt",
     (extract(epoch FROM a.reconfirmed_at)*1000)::float8 AS "reconfirmedAt",
     a.reconfirmation_policy_snapshot AS "reconfirmationPolicy"
     FROM appointments a JOIN staff s ON s.organization_id=a.organization_id AND s.id=a.staff_id
     JOIN services v ON v.organization_id=a.organization_id AND v.id=a.service_id
     WHERE a.organization_id=$1 AND a.starts_at>=($2::date::timestamp AT TIME ZONE $5) AND a.starts_at<(($3::date+1)::timestamp AT TIME ZONE $5) AND ($4::uuid IS NULL OR a.staff_id=$4)
     ORDER BY a.starts_at,a.id LIMIT 200`,
    [id, from, to, scope.role === "staff" ? scope.staffId : null, business.timezone],
  );
  const history = await rows<{
    appointment_id: string;
    actor: "customer" | "business" | "system";
    action: string;
    metadata: { status?: Status; oldDate?: string; oldTime?: string; date?: string; time?: string };
    at: number;
  }>(
    connection,
    `SELECT h.appointment_id,h.actor,h.action,h.metadata,(extract(epoch FROM h.occurred_at)*1000)::float8 AS at
     FROM unnest($2::uuid[]) target(id) CROSS JOIN LATERAL (
       SELECT appointment_id,actor,action,metadata,occurred_at,id FROM appointment_history
       WHERE organization_id=$1 AND appointment_id=target.id ORDER BY occurred_at DESC,id DESC LIMIT 10
     ) h ORDER BY h.occurred_at,h.id`,
    [id, appointments.map((appointment) => appointment.id)],
  );
  // A bounded calendar preview only; selecting a record loads its complete paged history.
  const timeline = new Map<
    string,
    { at: number; actor: "customer" | "business" | "system"; kind: string; text: string }[]
  >();
  for (const event of history) {
    const events = timeline.get(event.appointment_id) || [];
    const label = historyLabel(event.action, event.metadata);
    events.push({
      at: event.at,
      actor: event.actor,
      kind: label.kind,
      text: label.text,
    });
    timeline.set(event.appointment_id, events);
  }
  const delivery =
    scope.userId && scope.sessionId && appointments.length
      ? await rows<{
          appointment_id: string;
          reminder_state: DurableJobState | null;
          reminder_next_attempt_at: Date | null;
          deadline_state: DurableJobState | null;
          deadline_next_attempt_at: Date | null;
        }>(
          connection,
          "SELECT * FROM bookslot_workspace_reconfirmation_status_v1($1,$2::uuid[],$3,$4)",
          [id, appointments.map((appointment) => appointment.id), scope.userId, scope.sessionId],
        )
      : [];
  const deliveryByAppointment = new Map<string, ReconfirmationDeliveryStatus>(
    delivery.map((status) => [
      status.appointment_id,
      {
        reminder: status.reminder_state
          ? {
              state: status.reminder_state,
              ...(status.reminder_next_attempt_at
                ? { nextAttemptAt: status.reminder_next_attempt_at.getTime() }
                : {}),
            }
          : null,
        deadline: status.deadline_state
          ? {
              state: status.deadline_state,
              ...(status.deadline_next_attempt_at
                ? { nextAttemptAt: status.deadline_next_attempt_at.getTime() }
                : {}),
            }
          : null,
      },
    ]),
  );
  return {
    id,
    actorId: scope.userId || "",
    name: business.name,
    industry: business.industry,
    version: business.version,
    published: business.published,
    eventCursor: business.event_token,
    preferences: {
      ...business.preferences,
      timezone: business.timezone,
      ...(!["owner", "manager"].includes(scope.role) ? { allowed: [], restricted: [] } : {}),
    },
    permissions: {
      appointmentsWrite: scope.role !== "viewer",
      businessWrite: ["owner", "manager"].includes(scope.role),
      role: scope.role,
      staffId: scope.staffId,
      canReadNotes: scope.role !== "viewer",
    },
    from,
    to,
    appointmentCoverage: {
      loaded: appointments.length,
      total: appointments[0]?.previewTotal || 0,
      complete: (appointments[0]?.previewTotal || 0) <= appointments.length,
    },
    services: services.map((service) => ({
      ...service.configuration,
      id: service.id,
      version: service.version,
      name: service.name,
      duration: service.duration,
      buffer: service.buffer,
      capacity: service.capacity,
      enabled: service.enabled,
    })),
    staff: staff
      .filter((member) => scope.role !== "staff" || member.id === scope.staffId)
      .map((member) => ({
        ...member.configuration,
        id: member.id,
        version: member.version,
        name: member.name,
        active: member.active,
      })),
    appointments: appointments.map(
      ({ previewTotal: _total, originalId, reconfirmationPolicy, ...appointment }) => {
        const policy = policyFromReconfirmationSnapshot(reconfirmationPolicy);
        return {
          ...appointment,
          ...(originalId ? { originalId } : {}),
          ...(policy ? { reconfirmationPolicy: policy } : {}),
          ...(deliveryByAppointment.has(appointment.id)
            ? { reconfirmationDelivery: deliveryByAppointment.get(appointment.id)! }
            : {}),
          date: zoned(appointment.startsAt, business.timezone).date,
          time: toTime(zoned(appointment.startsAt, business.timezone).minutes),
          ...(scope.role === "viewer" ? { notes: "" } : {}),
          history: timeline.get(appointment.id) || [],
        };
      },
    ),
  };
}
