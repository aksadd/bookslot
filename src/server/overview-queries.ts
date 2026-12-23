import { rows, BookingFailure } from "./booking-contract.ts";
import { appointmentReadScope } from "./appointment-queries.ts";
import { inTenantTransaction, type TransactionPool } from "./transaction.ts";
import type { Identity } from "./authorization.ts";
import { isRecord, onlyKeys } from "./request-guard.ts";
import { shiftDate, zoned } from "../lib/bookslot/time.ts";
import type { CalendarRecord } from "../lib/bookslot/calendar-read.ts";
import type { OverviewPage } from "../lib/bookslot/overview-read.ts";

/** Exact scoped figures; bounded previews never serve as the source for totals. */
export async function appointmentOverviewPage(
  pool: TransactionPool,
  id: string,
  identity: Identity,
  input: unknown,
  now = Date.now(),
): Promise<OverviewPage> {
  if (
    !isRecord(input) ||
    !onlyKeys(input, ["date"]) ||
    typeof input["date"] !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(input["date"]) ||
    !Number.isFinite(Date.parse(input["date"] + "T00:00:00Z")) ||
    new Date(input["date"] + "T00:00:00Z").toISOString().slice(0, 10) !== input["date"]
  )
    throw new BookingFailure("INVALID");
  const date = input["date"];
  return inTenantTransaction(
    pool,
    id,
    async (connection) => {
      const actor = await appointmentReadScope(connection, id, identity),
        today = zoned(now, actor.timezone).date;
      const values = [id, actor.staff, date, actor.timezone];
      const [totals] = await rows<{
        attended: number;
        missed: number;
        count: number;
        bookedMinutes: number;
        firstMinute: number | null;
        lastMinute: number | null;
      }>(
        connection,
        `WITH attendance AS (
         SELECT count(*) FILTER(WHERE status='Completed')::int AS attended,
           count(*) FILTER(WHERE status='No-show')::int AS missed
         FROM appointments WHERE organization_id=$1 AND ($2::uuid IS NULL OR staff_id=$2)
           AND status IN ('Completed','No-show')
       ), day AS (
         SELECT count(*)::int AS count,
           coalesce((sum(extract(epoch FROM(ends_at-starts_at)))/60)::int,0) AS "bookedMinutes",
           min(extract(hour FROM(starts_at AT TIME ZONE $4))*60+extract(minute FROM(starts_at AT TIME ZONE $4)))::int AS "firstMinute",
           max(extract(hour FROM(starts_at AT TIME ZONE $4))*60+extract(minute FROM(starts_at AT TIME ZONE $4))+
             extract(epoch FROM(ends_at-starts_at))/60)::int AS "lastMinute"
         FROM appointments WHERE organization_id=$1 AND ($2::uuid IS NULL OR staff_id=$2)
           AND status NOT IN ('Cancelled','No-show')
           AND starts_at>=($3::date::timestamp AT TIME ZONE $4)
           AND starts_at<(($3::date+1)::timestamp AT TIME ZONE $4)
       )
       SELECT attendance.attended,attendance.missed,day.count,day."bookedMinutes",day."firstMinute",day."lastMinute"
       FROM attendance CROSS JOIN day`,
        values,
      );
      const week = await rows<{ date: string; count: number }>(
        connection,
        `SELECT to_char(starts_at AT TIME ZONE $4,'YYYY-MM-DD') AS date,count(*)::int AS count FROM appointments
       WHERE organization_id=$1 AND ($2::uuid IS NULL OR staff_id=$2) AND status NOT IN ('Cancelled','No-show')
       AND starts_at>=($3::date::timestamp AT TIME ZONE $4) AND starts_at<(($3::date+7)::timestamp AT TIME ZONE $4) GROUP BY 1 ORDER BY 1`,
        [id, actor.staff, today, actor.timezone],
      );
      const columns = `a.id,a.version,a.customer_name AS name,a.status,a.buffer_minutes AS buffer,a.timezone,
      to_char(a.starts_at AT TIME ZONE $4,'YYYY-MM-DD') AS date,to_char(a.starts_at AT TIME ZONE $4,'HH24:MI') AS time,
      extract(epoch FROM(a.ends_at-a.starts_at))::int/60 AS duration,
      (extract(epoch FROM a.starts_at)*1000)::float8 AS "startsAt",(extract(epoch FROM a.busy_until)*1000)::float8 AS "busyUntil",
      coalesce(a.service_snapshot->>'name',s.name) AS service,t.name AS staff`;
      const joins = `FROM appointments a JOIN services s ON s.organization_id=a.organization_id AND s.id=a.service_id
      JOIN staff t ON t.organization_id=a.organization_id AND t.id=a.staff_id WHERE a.organization_id=$1 AND ($2::uuid IS NULL OR a.staff_id=$2)`;
      const dayPredicate = `AND a.starts_at>=($3::date::timestamp AT TIME ZONE $4) AND a.starts_at<(($3::date+1)::timestamp AT TIME ZONE $4) AND a.status NOT IN ('Cancelled','No-show')`;
      const appointments = await rows<CalendarRecord>(
        connection,
        `SELECT ${columns} ${joins} ${dayPredicate} ORDER BY a.starts_at,a.id LIMIT 50`,
        values,
      );
      const nextColumns = columns.replaceAll("$4", "$3");
      const [current] = await rows<CalendarRecord>(
        connection,
        `SELECT ${nextColumns} ${joins} AND a.status='In progress' ORDER BY a.starts_at,a.id LIMIT 1`,
        [id, actor.staff, actor.timezone],
      );
      const [upcoming] = await rows<CalendarRecord>(
        connection,
        `SELECT ${nextColumns} ${joins} AND a.status IN ('Confirmed','Awaiting reconfirmation','Pending verification') AND a.starts_at >= $4 ORDER BY a.starts_at,a.id LIMIT 1`,
        [id, actor.staff, actor.timezone, new Date(now)],
      );
      const rest = await rows<CalendarRecord>(
        connection,
        `SELECT ${columns} ${joins} ${dayPredicate} AND ($5::timestamptz IS NULL OR a.ends_at>$5) AND ($6::uuid IS NULL OR a.id<>$6) ORDER BY a.starts_at,a.id LIMIT 5`,
        [...values, date === today ? new Date(now) : null, current?.id || upcoming?.id || null],
      );
      return {
        date,
        revision: actor.token,
        attendance: {
          attended: totals!.attended,
          missed: totals!.missed,
          rate:
            totals!.attended + totals!.missed
              ? Math.round((totals!.attended / (totals!.attended + totals!.missed)) * 100)
              : null,
        },
        day: {
          count: totals!.count,
          bookedMinutes: totals!.bookedMinutes,
          firstMinute: totals!.firstMinute,
          lastMinute: totals!.lastMinute,
        },
        week: Array.from({ length: 7 }, (_, i) => {
          const date = shiftDate(today, i);
          return { date, count: week.find((day) => day.date === date)?.count || 0 };
        }),
        appointments,
        rest,
        current: current || null,
        upcoming: upcoming || null,
      };
    },
    identity.userId,
  );
}
