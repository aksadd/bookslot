import { rows, BookingFailure } from "./booking.ts";
import type { TransactionConnection } from "./transaction.ts";
import type {
  Appointment,
  DemoState,
  Preferences,
  Service,
  ServiceReconfirmationPolicy,
  Staff,
} from "../lib/bookslot/types.ts";
import { defaultPreferences, STORAGE_VERSION } from "../lib/bookslot/seed.ts";
import { initialsOf, toTime, zoned } from "../lib/bookslot/time.ts";
import { policyFromReconfirmationSnapshot } from "../lib/bookslot/lifecycle.ts";

export type StoredAppointment = {
  id: string;
  customerId: string;
  staff_id: string;
  service_id: string;
  version: number;
  name: string;
  email: string;
  phone: string;
  notes: string;
  date: string;
  time: string;
  duration: number;
  buffer: number;
  status: Appointment["status"];
  staff: string;
  service: string;
  createdAt: number;
  reconfirmedAt: number | null;
  reminderSentAt: number | null;
  reconfirmationPolicy: unknown;
  startsAt: number;
  busyUntil: number;
  timezone: string;
};

/** Bounded command context, never demo fixtures. Caller owns the tenant transaction and lock. */
export async function loadDomainState(
  connection: TransactionConnection,
  organizationId: string,
  date: string,
  targetId?: string,
  endDate = date,
) {
  const [organization] = await rows<{ name: string; timezone: string; preferences: Preferences }>(
    connection,
    "SELECT name,timezone,preferences FROM organizations WHERE id=$1",
    [organizationId],
  );
  if (!organization) throw new BookingFailure("NOT_FOUND");
  const services = await rows<{
    id: string;
    name: string;
    duration: number;
    buffer: number;
    capacity: number;
    enabled: boolean;
    version: number;
    archived_at: Date | null;
    configuration: Service;
  }>(connection, "SELECT * FROM services WHERE organization_id=$1 ORDER BY id LIMIT 501", [
    organizationId,
  ]);
  const staff = await rows<{
    id: string;
    name: string;
    active: boolean;
    version: number;
    archived_at: Date | null;
    configuration: Staff;
  }>(connection, "SELECT * FROM staff WHERE organization_id=$1 ORDER BY id LIMIT 501", [
    organizationId,
  ]);
  const stored = await rows<StoredAppointment>(
    connection,
    `SELECT a.id,a.customer_id AS "customerId",a.staff_id,a.service_id,a.version,a.customer_name AS name,a.customer_email AS email,
    a.customer_phone AS phone,a.notes,a.local_date::text AS date,to_char(a.local_time,'HH24:MI') AS time,a.status,
    extract(epoch FROM(a.ends_at-a.starts_at))::int/60 AS duration,a.buffer_minutes AS buffer,
    s.name AS staff,coalesce(a.service_snapshot->>'name',v.name) AS service,a.timezone,
    (extract(epoch FROM a.starts_at)*1000)::float8 AS "startsAt",(extract(epoch FROM a.busy_until)*1000)::float8 AS "busyUntil",
    (extract(epoch FROM a.created_at)*1000)::float8 AS "createdAt",(extract(epoch FROM a.reconfirmed_at)*1000)::float8 AS "reconfirmedAt",
    (extract(epoch FROM a.reconfirmation_reminder_sent_at)*1000)::float8 AS "reminderSentAt",a.reconfirmation_policy_snapshot AS "reconfirmationPolicy"
    FROM appointments a JOIN staff s ON s.organization_id=a.organization_id AND s.id=a.staff_id
    JOIN services v ON v.organization_id=a.organization_id AND v.id=a.service_id
    WHERE a.organization_id=$1 AND ((a.status NOT IN ('Cancelled','No-show') AND a.starts_at >= (($2::date-2)::timestamp AT TIME ZONE $5) AND a.starts_at < (($4::date+2)::timestamp AT TIME ZONE $5)) OR a.id=$3::uuid)
    ORDER BY a.id LIMIT 10001`,
    [organizationId, date, targetId || null, endDate, organization.timezone],
  );
  if (services.length > 500 || staff.length > 500 || stored.length > 10000)
    throw new BookingFailure("INTEGRATION_REQUIRED");
  const appointments: Appointment[] = stored.map((appointment, index) => {
    const { reconfirmedAt, reminderSentAt, reconfirmationPolicy, ...record } = appointment;
    const policy = policyFromReconfirmationSnapshot(reconfirmationPolicy);
    const local = zoned(appointment.startsAt, organization.timezone);
    return {
      ...record,
      date: local.date,
      time: toTime(local.minutes),
      id: index + 1,
      serverId: appointment.id,
      initials: initialsOf(appointment.name),
      source: "business",
      color: "lavender",
      history: [],
      ...(reconfirmedAt === null ? {} : { reconfirmedAt }),
      ...(reminderSentAt === null ? {} : { reminderSentAt }),
      ...(policy ? { reconfirmationPolicy: policy } : {}),
    };
  });
  const held = await rows<{
    id: string;
    staff_id: string;
    service_id: string;
    startsAt: number;
    busyUntil: number;
    date: string;
    time: string;
    duration: number;
    buffer: number;
    staff: string;
    service: string;
    timezone: string;
  }>(
    connection,
    `SELECT o.id,a.staff_id,a.service_id,(extract(epoch FROM a.starts_at)*1000)::float8 AS "startsAt",
      (extract(epoch FROM a.busy_until)*1000)::float8 AS "busyUntil",a.local_date::text AS date,
      to_char(a.local_time,'HH24:MI') AS time,extract(epoch FROM(a.ends_at-a.starts_at))::int/60 AS duration,
      a.buffer_minutes AS buffer,st.name AS staff,v.name AS service,a.timezone
     FROM waitlist_offers o JOIN appointments a ON a.organization_id=o.organization_id AND a.id=o.original_appointment_id
     JOIN staff st ON st.organization_id=a.organization_id AND st.id=a.staff_id
     JOIN services v ON v.organization_id=a.organization_id AND v.id=a.service_id
     WHERE o.organization_id=$1 AND o.state='issued' AND o.expires_at>now()
       AND a.starts_at>=(($2::date-2)::timestamp AT TIME ZONE $4) AND a.starts_at<(($3::date+2)::timestamp AT TIME ZONE $4)
     ORDER BY o.expires_at,o.id LIMIT 501`,
    [organizationId, date, endDate, organization.timezone],
  );
  if (held.length > 500) throw new BookingFailure("INTEGRATION_REQUIRED");
  appointments.push(
    ...held.map((offer, index): Appointment => ({
      id: 1_000_000 + index,
      serverId: `slot-rescue-hold:${offer.id}`,
      customerId: "",
      name: "Reserved waitlist offer",
      initials: "WR",
      email: "",
      phone: "",
      notes: "",
      date: offer.date,
      time: offer.time,
      duration: offer.duration,
      buffer: offer.buffer,
      status: "Confirmed",
      staff: offer.staff,
      service: offer.service,
      createdAt: 0,
      startsAt: offer.startsAt,
      busyUntil: offer.busyUntil,
      timezone: organization.timezone,
      source: "business",
      color: "mint",
      history: [],
    })),
  );
  const state: DemoState = {
    version: STORAGE_VERSION,
    seq: appointments.length,
    business: organization.name,
    industry: "",
    owner: "Staff",
    onboarded: true,
    prefs: { ...defaultPreferences, ...organization.preferences, timezone: organization.timezone },
    services: services.map((service) => ({
      ...service.configuration,
      name: service.name,
      duration: service.duration,
      buffer: service.buffer,
      capacity: service.capacity,
      enabled: service.enabled,
    })),
    staff: staff.map((member) => ({
      ...member.configuration,
      name: member.name,
      active: member.active,
    })),
    appointments,
    waitlist: [],
    offers: [],
    events: [],
    customers: {},
    reviewedFlags: {},
    activeCustomerId: null,
  };
  return { state, stored, services, staff };
}
