import { createHash, randomUUID } from "node:crypto";
import { slotsFor, pickStaff } from "../lib/bookslot/scheduling.ts";
import { zoned } from "../lib/bookslot/time.ts";
import { requireUnambiguousInstant } from "../lib/bookslot/instants.ts";
import type { Appointment, Preferences, Service, Staff } from "../lib/bookslot/types.ts";
import { isRecord, onlyKeys } from "./request-guard.ts";
import { inTenantTransaction, type TransactionPool } from "./transaction.ts";

import { BookingFailure, rows } from "./booking-contract.ts";
export { BookingFailure, rows } from "./booking-contract.ts";
import { customerForBooking } from "./customer-booking.ts";
import { scheduleReconfirmationReminder } from "./reconfirmation-scheduling.ts";
export type PublicBooking = {
  serviceId: string;
  staffId: string;
  date: string;
  time: string;
  name: string;
  email: string;
  phone?: string;
  notes?: string;
  idempotencyKey: string;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function validatePublicBooking(input: PublicBooking) {
  if (
    !isRecord(input) ||
    !onlyKeys(input, [
      "serviceId",
      "staffId",
      "idempotencyKey",
      "name",
      "email",
      "date",
      "time",
      "phone",
      "notes",
    ]) ||
    ![input.serviceId, input.staffId, input.idempotencyKey].every(
      (id) => typeof id === "string" && UUID.test(id),
    ) ||
    typeof input.name !== "string" ||
    input.name.trim().length < 1 ||
    input.name.length > 200 ||
    typeof input.email !== "string" ||
    input.email.length > 320 ||
    !/^\S+@\S+\.\S+$/.test(input.email) ||
    typeof input.date !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(input.date) ||
    typeof input.time !== "string" ||
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.time)
  )
    throw new BookingFailure("INVALID");
  const day = Date.parse(`${input.date}T00:00:00Z`);
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== input.date)
    throw new BookingFailure("INVALID");
  if (
    (input.phone !== undefined && (typeof input.phone !== "string" || input.phone.length > 50)) ||
    (input.notes !== undefined && (typeof input.notes !== "string" || input.notes.length > 4000))
  )
    throw new BookingFailure("INVALID");
}

/** Organization lock serializes policy checks and inserts; exclusion constraint independently protects staff inventory. */
export async function createPublicBooking(
  pool: TransactionPool,
  organizationId: string,
  input: PublicBooking,
  now = Date.now(),
) {
  validatePublicBooking(input);
  const name = input.name.trim();
  const email = input.email.trim().toLowerCase();
  const phone = input.phone?.trim() || "",
    notes = input.notes?.trim() || "";
  const identity = [input.serviceId, input.staffId, input.date, input.time, name, email];
  if (phone || notes) identity.push(phone, notes); // Preserve replay compatibility with earlier empty-detail requests.
  const hash = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  try {
    return await inTenantTransaction(pool, organizationId, async (connection) => {
      const [organization] = await rows<{ timezone: string; preferences: Preferences }>(
        connection,
        "SELECT timezone, preferences FROM organizations WHERE id = $1 AND published FOR UPDATE",
        [organizationId],
      );
      if (!organization) throw new BookingFailure("NOT_FOUND");
      const [prior] = await rows<{ id: string; request_hash: string }>(
        connection,
        "SELECT id, request_hash FROM appointments WHERE organization_id = $1 AND idempotency_key = $2",
        [organizationId, input.idempotencyKey],
      );
      if (prior) {
        if (prior.request_hash !== hash) throw new BookingFailure("CONFLICT");
        return { id: prior.id, replayed: true };
      }
      const prefs = { ...organization.preferences, timezone: organization.timezone };
      // A demonstration code must never satisfy a production verification requirement.
      if (prefs.verification) throw new BookingFailure("INTEGRATION_REQUIRED");
      const exempt = prefs.allowed.includes(email);
      if (prefs.restricted.includes(email) && !exempt) throw new BookingFailure("CONFLICT");
      const [usage] = await rows<{ total: number; duplicate: boolean }>(
        connection,
        `SELECT count(*)::int AS total, coalesce(bool_or(local_date = $3::date AND service_id = $4), false) AS duplicate
         FROM appointments WHERE organization_id = $1 AND customer_email = $2 AND starts_at > $5
         AND status NOT IN ('Cancelled','Completed','No-show')`,
        [organizationId, email, input.date, input.serviceId, new Date(now)],
      );
      if (
        (!exempt && (usage?.total ?? 0) >= prefs.maxBookings) ||
        (prefs.duplicateDetection && usage?.duplicate)
      )
        throw new BookingFailure("CONFLICT");
      const serviceRows = await rows<{
        id: string;
        name: string;
        duration: number;
        buffer: number;
        capacity: number;
        enabled: boolean;
        configuration: Service;
      }>(connection, "SELECT * FROM services WHERE organization_id = $1 AND enabled", [
        organizationId,
      ]);
      const services = serviceRows.map((row) => ({
        ...row.configuration,
        name: row.name,
        duration: row.duration,
        buffer: row.buffer,
        capacity: row.capacity,
        enabled: row.enabled,
      }));
      const service = services[serviceRows.findIndex((row) => row.id === input.serviceId)];
      if (!service) throw new BookingFailure("NOT_FOUND");
      if (service.capacity !== 1) throw new BookingFailure("INTEGRATION_REQUIRED");
      const staffRows = await rows<{
        id: string;
        name: string;
        configuration: Staff;
        active: boolean;
      }>(connection, "SELECT * FROM staff WHERE organization_id = $1 AND active", [organizationId]);
      const selected = staffRows.find((row) => row.id === input.staffId);
      if (!selected) throw new BookingFailure("NOT_FOUND");
      const appointments = await rows<Appointment>(
        connection,
        `SELECT a.id, a.local_date::text AS date, to_char(a.local_time, 'HH24:MI') AS time,
         extract(epoch FROM (a.ends_at - a.starts_at))::int / 60 AS duration, a.buffer_minutes AS buffer, a.status,
         (extract(epoch FROM a.starts_at)*1000)::float8 AS "startsAt",(extract(epoch FROM a.busy_until)*1000)::float8 AS "busyUntil",
         s.name AS staff, v.name AS service FROM appointments a
         JOIN staff s ON s.organization_id = a.organization_id AND s.id = a.staff_id
         JOIN services v ON v.organization_id = a.organization_id AND v.id = a.service_id
         WHERE a.organization_id = $1 AND a.status NOT IN ('Cancelled','No-show') AND a.starts_at >= (($2::date-2)::timestamp AT TIME ZONE $3) AND a.starts_at < (($2::date+2)::timestamp AT TIME ZONE $3)`,
        [organizationId, input.date, prefs.timezone],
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
         WHERE o.organization_id=$1 AND o.state='issued' AND o.expires_at>$3
           AND a.starts_at >= (($2::date-2)::timestamp AT TIME ZONE $4) AND a.starts_at < (($2::date+2)::timestamp AT TIME ZONE $4)`,
        [organizationId, input.date, new Date(now), prefs.timezone],
      );
      appointments.push(...holds);
      const slot = slotsFor({
        appointments,
        services,
        service,
        staff: staffRows.map((row) => ({
          ...row.configuration,
          name: row.name,
          active: row.active,
        })),
        prefs,
        date: input.date,
        staffName: selected.name,
        now: zoned(now, prefs.timezone),
      }).find((slot) => slot.time === input.time);
      if (!slot || !pickStaff(slot.staff, appointments, input.date))
        throw new BookingFailure("CONFLICT");
      const start = requireUnambiguousInstant(input.date, input.time, prefs.timezone);
      const id = randomUUID();
      const customer = await customerForBooking(connection, organizationId, { name, email, phone });
      await connection.query(
        `INSERT INTO appointments
        (organization_id,id,staff_id,service_id,customer_name,customer_email,starts_at,ends_at,busy_until,local_date,local_time,timezone,status,idempotency_key,request_hash,customer_phone,notes,buffer_minutes,service_snapshot,customer_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'Confirmed',$13,$14,$15,$16,$17,$18,$19)`,
        [
          organizationId,
          id,
          input.staffId,
          input.serviceId,
          customer.name,
          customer.email,
          new Date(start),
          new Date(start + service.duration * 60000),
          new Date(start + (service.duration + service.buffer) * 60000),
          input.date,
          input.time,
          prefs.timezone,
          input.idempotencyKey,
          hash,
          phone,
          notes,
          service.buffer,
          JSON.stringify({
            name: service.name,
            price: service.price,
            duration: service.duration,
            buffer: service.buffer,
          }),
          customer.id,
        ],
      );
      await scheduleReconfirmationReminder(
        connection,
        organizationId,
        id,
        1,
        input.idempotencyKey,
        prefs,
        service.reconfirmation,
      );
      await connection.query(
        `INSERT INTO appointment_history (id,organization_id,appointment_id,actor,action) VALUES ($1,$2,$3,'customer','created')`,
        [randomUUID(), organizationId, id],
      );
      await connection.query(
        `INSERT INTO outbox (id,organization_id,kind,aggregate_id,payload) VALUES ($1,$2,'appointment.created',$3,'{}')`,
        [randomUUID(), organizationId, id],
      );
      await connection.query(
        "INSERT INTO workspace_events (id,organization_id,actor_user_id,action) VALUES ($1,$2,NULL,'appointment.created')",
        [randomUUID(), organizationId],
      );
      return { id, replayed: false };
    });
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
