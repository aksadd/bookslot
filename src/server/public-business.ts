import { slotsFor } from "../lib/bookslot/scheduling.ts";
import { zoned, shiftDate } from "../lib/bookslot/time.ts";
import type { Appointment, Preferences, Service, Staff } from "../lib/bookslot/types.ts";
import { BookingFailure, rows } from "./booking.ts";
import { inTenantTransaction, type TransactionPool } from "./transaction.ts";

/** Only this explicitly selected projection may leave the server for a public page. */
export function publicPreferences(preferences: Preferences, timezone: string) {
  return {
    timezone,
    address: preferences.address,
    contact: preferences.contact,
    accent: preferences.accent,
    appearance: preferences.appearance,
    welcome: preferences.welcome,
    notice: preferences.notice,
    advance: preferences.advance,
    cancellation: preferences.cancellation,
    reminder: preferences.reminder,
    deadline: preferences.deadline,
    autoRelease: preferences.autoRelease && !preferences.manualReview,
    verification: preferences.verification,
    showPrices: preferences.showPrices,
    presentation: preferences.presentation,
  };
}

export async function readPublicBusiness(
  pool: TransactionPool,
  id: string,
  selection?: { serviceId: string; staffId: string; date: string },
  now = Date.now(),
) {
  const result = await publicData(
    pool,
    id,
    selection ? { ...selection, dates: [selection.date] } : undefined,
    now,
  );
  if (selection && "days" in result)
    return {
      date: selection.date,
      slots: (result.days[selection.date] || []).map((slot) => ({
        time: slot.time,
        staffId: slot.staffIds[0],
      })),
    };
  return result;
}

export async function readPublicMonth(
  pool: TransactionPool,
  id: string,
  selection: { serviceId: string; staffId?: string; month: string },
  now = Date.now(),
) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(selection.month)) throw new BookingFailure("INVALID");
  const dates: string[] = [];
  let date = `${selection.month}-01`;
  while (date.startsWith(selection.month) && dates.length < 31) {
    dates.push(date);
    date = shiftDate(date, 1);
  }
  return publicData(
    pool,
    id,
    { serviceId: selection.serviceId, staffId: selection.staffId || "", dates },
    now,
  );
}

async function publicData(
  pool: TransactionPool,
  id: string,
  selection: { serviceId: string; staffId: string; dates: string[] } | undefined,
  now: number,
) {
  if (selection)
    for (const date of selection.dates) {
      const instant = Date.parse(`${date}T00:00:00Z`);
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        !Number.isFinite(instant) ||
        new Date(instant).toISOString().slice(0, 10) !== date
      )
        throw new BookingFailure("INVALID");
    }
  return inTenantTransaction(pool, id, async (connection) => {
    const [business] = await rows<{ name: string; timezone: string; preferences: Preferences }>(
      connection,
      "SELECT name,timezone,preferences FROM organizations WHERE id=$1 AND published",
      [id],
    );
    if (!business) throw new BookingFailure("NOT_FOUND");
    const services = await rows<{
      id: string;
      name: string;
      duration: number;
      buffer: number;
      capacity: number;
      configuration: Service;
    }>(
      connection,
      "SELECT id,name,duration,buffer,capacity,configuration FROM services WHERE organization_id=$1 AND enabled",
      [id],
    );
    const staff = await rows<{ id: string; name: string; configuration: Staff }>(
      connection,
      "SELECT id,name,configuration FROM staff WHERE organization_id=$1 AND active",
      [id],
    );
    if (!selection)
      return {
        id,
        name: business.name,
        preferences: publicPreferences(business.preferences, business.timezone),
        services: services.map((service) => ({
          id: service.id,
          name: service.name,
          duration: service.duration,
          buffer: service.buffer,
          capacity: service.capacity,
          staff: service.configuration.staff,
          price: business.preferences.showPrices ? service.configuration.price : undefined,
          description: service.configuration.description,
          location: service.configuration.location,
          reconfirmation: service.configuration.reconfirmation,
        })),
        staff: staff.map((member) => ({ id: member.id, name: member.name })),
      };
    const selected = services.find((service) => service.id === selection.serviceId);
    const member = selection.staffId
      ? staff.find((person) => person.id === selection.staffId)
      : undefined;
    if (!selected || (selection.staffId && !member)) throw new BookingFailure("NOT_FOUND");
    if (selected.capacity !== 1) throw new BookingFailure("INTEGRATION_REQUIRED");
    const appointments = await rows<Appointment>(
      connection,
      `SELECT a.id,a.local_date::text AS date,to_char(a.local_time,'HH24:MI') AS time,a.status,
       extract(epoch FROM (a.ends_at-a.starts_at))::int/60 AS duration,a.buffer_minutes AS buffer,s.name AS staff,v.name AS service,
       (extract(epoch FROM a.starts_at)*1000)::float8 AS "startsAt",(extract(epoch FROM a.busy_until)*1000)::float8 AS "busyUntil"
       FROM appointments a JOIN staff s ON s.organization_id=a.organization_id AND s.id=a.staff_id
       JOIN services v ON v.organization_id=a.organization_id AND v.id=a.service_id
       WHERE a.organization_id=$1 AND a.status NOT IN ('Cancelled','No-show') AND a.starts_at >= (($2::date-2)::timestamp AT TIME ZONE $4) AND a.starts_at < (($3::date+2)::timestamp AT TIME ZONE $4) LIMIT 10001`,
      [id, selection.dates[0], selection.dates.at(-1), business.timezone],
    );
    const holds = await rows<Appointment>(
      connection,
      `SELECT o.id,a.local_date::text AS date,to_char(a.local_time,'HH24:MI') AS time,
        extract(epoch FROM(a.ends_at-a.starts_at))::int/60 AS duration,a.buffer_minutes AS buffer,
        'Confirmed'::text AS status,(extract(epoch FROM a.starts_at)*1000)::float8 AS "startsAt",
        (extract(epoch FROM a.busy_until)*1000)::float8 AS "busyUntil",s.name AS staff,v.name AS service
       FROM waitlist_offers o JOIN appointments a ON a.organization_id=o.organization_id AND a.id=o.original_appointment_id
       JOIN staff s ON s.organization_id=a.organization_id AND s.id=a.staff_id
       JOIN services v ON v.organization_id=a.organization_id AND v.id=a.service_id
       WHERE o.organization_id=$1 AND o.state='issued' AND o.expires_at>$4
         AND a.starts_at >= (($2::date-2)::timestamp AT TIME ZONE $5) AND a.starts_at < (($3::date+2)::timestamp AT TIME ZONE $5)`,
      [id, selection.dates[0], selection.dates.at(-1), new Date(now), business.timezone],
    );
    appointments.push(...holds);
    if (appointments.length > 10000) throw new BookingFailure("INTEGRATION_REQUIRED");
    const mapped = services.map((service) => ({
      ...service.configuration,
      name: service.name,
      duration: service.duration,
      buffer: service.buffer,
      capacity: service.capacity,
      enabled: true,
    }));
    const service = mapped.find((service) => service.name === selected.name)!;
    const days: Record<string, { time: string; staff: string[]; staffIds: string[] }[]> = {};
    for (const date of selection.dates) {
      const slots = slotsFor({
        appointments,
        services: mapped,
        service,
        staff: staff.map((person) => ({
          ...person.configuration,
          name: person.name,
          active: true,
        })),
        prefs: { ...business.preferences, timezone: business.timezone },
        date,
        staffName: member?.name || "",
        now: zoned(now, business.timezone),
      });
      days[date] = slots.map((slot) => ({
        ...slot,
        staffIds: slot.staff.map((name) => staff.find((person) => person.name === name)!.id),
      }));
    }
    return { days };
  });
}
