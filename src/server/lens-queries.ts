import { rows, BookingFailure } from "./booking-contract.ts";
import { appointmentReadScope } from "./appointment-queries.ts";
import { AccessDenied, type Identity } from "./authorization.ts";
import { inTenantTransaction, type TransactionPool } from "./transaction.ts";
import { isRecord, onlyKeys } from "./request-guard.ts";
import { defaultPreferences } from "../lib/bookslot/seed.ts";
import { workingWindow } from "../lib/bookslot/scheduling.ts";
import { requireUnambiguousInstant } from "../lib/bookslot/instants.ts";
import { formatTime, shiftDate, toTime, zoned } from "../lib/bookslot/time.ts";
import type { Preferences, Staff } from "../lib/bookslot/types.ts";
import type { LensRead } from "../lib/bookslot/lens-read.ts";

/** Aggregate occupied elapsed minutes; only four merged free intervals leave the server. */
export async function appointmentLens(
  pool: TransactionPool,
  id: string,
  identity: Identity,
  input: unknown,
): Promise<LensRead> {
  if (
    !isRecord(input) ||
    !onlyKeys(input, ["date", "staffId"]) ||
    typeof input["date"] !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(input["date"]) ||
    !Number.isFinite(Date.parse(input["date"] + "T00:00:00Z")) ||
    new Date(input["date"] + "T00:00:00Z").toISOString().slice(0, 10) !== input["date"] ||
    (input["staffId"] !== undefined &&
      (typeof input["staffId"] !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          input["staffId"],
        )))
  )
    throw new BookingFailure("INVALID");
  const date = input["date"],
    requested = input["staffId"] as string | undefined;
  return inTenantTransaction(
    pool,
    id,
    async (connection) => {
      const actor = await appointmentReadScope(connection, id, identity);
      if (actor.staff && requested && requested !== actor.staff) throw new AccessDenied();
      const staffId = actor.staff || requested || null;
      if (
        staffId &&
        !(
          await rows(connection, "SELECT id FROM staff WHERE organization_id=$1 AND id=$2", [
            id,
            staffId,
          ])
        ).length
      )
        throw new BookingFailure("NOT_FOUND");
      const prefs = { ...defaultPreferences, ...actor.preferences, timezone: actor.timezone };
      const staff = await rows<{ id: string; name: string; active: boolean; configuration: Staff }>(
        connection,
        "SELECT id,name,active,configuration FROM staff WHERE organization_id=$1 AND archived_at IS NULL AND ($2::uuid IS NULL OR id=$2) ORDER BY id LIMIT 501",
        [id, staffId],
      );
      if (staff.length > 500) throw new BookingFailure("INTEGRATION_REQUIRED");
      const instant = (day: string, minute: number) => {
        try {
          return requireUnambiguousInstant(
            minute === 1440 ? shiftDate(day, 1) : day,
            minute === 1440 ? "00:00" : toTime(minute),
            actor.timezone,
          );
        } catch {
          throw new BookingFailure("INVALID");
        }
      };
      const dayStart = instant(date, 0),
        dayEnd = instant(shiftDate(date, 1), 0);
      const windows = staff.flatMap((member) => {
        const window = workingWindow(date, prefs, {
          ...member.configuration,
          name: member.name,
          active: member.active,
        });
        return window
          ? [
              {
                id: member.id,
                name: member.name,
                start_at: new Date(instant(date, window.start)).toISOString(),
                end_at: new Date(instant(date, window.end)).toISOString(),
              },
            ]
          : [];
      });
      const values = [id, staffId, new Date(dayStart), new Date(dayEnd)];
      const busy = await rows<{ id: string; booked: number }>(
        connection,
        `SELECT staff_id AS id,(sum(extract(epoch FROM(least(ends_at,$4)-greatest(starts_at,$3))))/60)::int AS booked FROM appointments
       WHERE organization_id=$1 AND ($2::uuid IS NULL OR staff_id=$2) AND status NOT IN ('Cancelled','No-show') AND starts_at<$4 AND ends_at>$3 GROUP BY staff_id`,
        values,
      );
      const hourRows = await rows<{ at: number; busy: number }>(
        connection,
        `WITH day_slots AS MATERIALIZED (
         SELECT id,starts_at,ends_at FROM appointments WHERE organization_id=$1
         AND ($2::uuid IS NULL OR staff_id=$2) AND status NOT IN ('Cancelled','No-show')
         AND starts_at<$4 AND ends_at>$3
       )
       SELECT (extract(epoch FROM h.at)*1000)::float8 AS at,
        coalesce(sum(CASE WHEN a.id IS NOT NULL THEN extract(epoch FROM(least(a.ends_at,h.at+interval '1 hour',$4)-greatest(a.starts_at,h.at))) ELSE 0 END)/60,0)::int AS busy
       FROM generate_series($3::timestamptz,$4::timestamptz-interval '1 millisecond',interval '1 hour') h(at)
       LEFT JOIN day_slots a ON a.starts_at<least(h.at+interval '1 hour',$4) AND a.ends_at>h.at GROUP BY h.at ORDER BY h.at`,
        values,
      );
      const hoursWithClock = hourRows.map((hour) => {
        const minute = zoned(hour.at, actor.timezone).minutes;
        return { ...hour, minute, label: formatTime(toTime(minute)).replace(":00", "") };
      });
      const businessWindow = workingWindow(date, prefs);
      const start = Math.min(
        540,
        businessWindow?.start ?? 540,
        ...hoursWithClock.filter((hour) => hour.busy > 0).map((hour) => hour.minute),
      );
      const end = Math.max(
        1020,
        businessWindow?.end ?? 1020,
        ...hoursWithClock.filter((hour) => hour.busy > 0).map((hour) => hour.minute + 60),
      );
      const offsetFormatter = new Intl.DateTimeFormat("en", {
        timeZone: actor.timezone,
        timeZoneName: "shortOffset",
      });
      const offset = (at: number) =>
        offsetFormatter.formatToParts(at).find((part) => part.type === "timeZoneName")!.value;
      const hours = hoursWithClock
        .filter((hour) => hour.minute >= Math.floor(start / 60) * 60 && hour.minute < end)
        .map((hour) => ({
          label:
            hoursWithClock.filter((other) => other.label === hour.label).length > 1
              ? `${hour.label} ${offset(hour.at)}`
              : hour.label,
          busy: hour.busy,
        }));
      const gapRows = await rows<{ staff: string; start: number; end: number; minutes: number }>(
        connection,
        `WITH windows AS (SELECT * FROM jsonb_to_recordset($5::jsonb) AS w(id uuid,name text,start_at timestamptz,end_at timestamptz)),
       intervals AS (
         SELECT w.id,w.name,greatest(a.starts_at,w.start_at) AS start_at,least(a.busy_until,w.end_at) AS end_at FROM windows w JOIN appointments a
           ON a.organization_id=$1 AND a.staff_id=w.id AND ($2::uuid IS NULL OR a.staff_id=$2) AND a.status NOT IN ('Cancelled','No-show')
           AND a.starts_at<w.end_at AND a.busy_until>w.start_at AND a.starts_at<$4 AND a.busy_until>$3
         UNION ALL SELECT id,name,start_at,start_at FROM windows UNION ALL SELECT id,name,end_at,end_at FROM windows),
       ordered AS (SELECT *,max(end_at) OVER(PARTITION BY id ORDER BY start_at,end_at ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS previous_end FROM intervals)
       SELECT name AS staff,(extract(epoch FROM previous_end)*1000)::float8 AS start,(extract(epoch FROM start_at)*1000)::float8 AS end,
         (extract(epoch FROM(start_at-previous_end))/60)::int AS minutes FROM ordered WHERE start_at-previous_end>=interval '30 minutes'
       ORDER BY minutes DESC,id,previous_end LIMIT 4`,
        [...values, JSON.stringify(windows)],
      );
      const clockLabel = (at: number) => {
        const local = zoned(at, actor.timezone);
        return `${local.date === date ? "" : local.date + " "}${formatTime(toTime(local.minutes))} ${offset(at)}`;
      };
      const members = staff.map((member) => {
        const window = windows.find((window) => window.id === member.id),
          booked = busy.find((row) => row.id === member.id)?.booked || 0;
        const capacity = window
          ? (Date.parse(window.end_at) - Date.parse(window.start_at)) / 60000
          : 0;
        return {
          name: member.name,
          color: member.configuration.color,
          booked,
          capacity,
          percent: capacity ? Math.min(100, Math.round((booked / capacity) * 100)) : 0,
        };
      });
      const booked = busy.reduce((sum, row) => sum + row.booked, 0),
        capacity = members.reduce((sum, row) => sum + row.capacity, 0);
      const peak = hours.filter((hour) => hour.busy > 0).sort((a, b) => b.busy - a.busy)[0];
      return {
        hours,
        peak,
        staff: members,
        booked,
        capacity,
        recoverable: 0,
        unused: Math.max(0, capacity - booked),
        utilization: capacity ? Math.min(100, Math.round((booked / capacity) * 100)) : 0,
        gaps: gapRows.map((gap) => ({
          staff: gap.staff,
          start: toTime(zoned(gap.start, actor.timezone).minutes),
          end: toTime(zoned(gap.end, actor.timezone).minutes),
          minutes: gap.minutes,
          startLabel: clockLabel(gap.start),
          endLabel: clockLabel(gap.end),
        })),
      };
    },
    identity.userId,
  );
}
