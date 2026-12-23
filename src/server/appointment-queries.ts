import { rows, BookingFailure } from "./booking-contract.ts";
import {
  requireWorkspacePermission,
  AccessDenied,
  type Identity,
  type Membership,
} from "./authorization.ts";
import {
  inTenantTransaction,
  type TransactionPool,
  type TransactionConnection,
} from "./transaction.ts";
import { isRecord, onlyKeys } from "./request-guard.ts";
import { decodeRevisionCursor, encodeRevisionCursor } from "./cursors.ts";
import { historyLabel } from "./appointment-history.ts";
import type { Preferences, Status } from "../lib/bookslot/types.ts";
import { monthCells, weekDays, shiftDate } from "../lib/bookslot/time.ts";
import type { CalendarPage, CalendarRecord } from "../lib/bookslot/calendar-read.ts";

const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const statuses = [
  "Confirmed",
  "Awaiting reconfirmation",
  "Pending verification",
  "In progress",
  "Completed",
  "Cancelled",
  "No-show",
];
type Query = {
  q?: string;
  status?: string;
  when?: "all" | "past" | "upcoming";
  cursor?: string;
  limit?: number;
};
function validate(input: unknown, detail = false): asserts input is Query {
  if (
    !isRecord(input) ||
    !onlyKeys(input, detail ? ["cursor", "limit"] : ["q", "status", "when", "cursor", "limit"]) ||
    (input["q"] !== undefined && (typeof input["q"] !== "string" || input["q"].length > 200)) ||
    (input["status"] !== undefined &&
      (typeof input["status"] !== "string" || !statuses.includes(input["status"]))) ||
    (input["when"] !== undefined && !["all", "past", "upcoming"].includes(String(input["when"]))) ||
    (input["cursor"] !== undefined &&
      (typeof input["cursor"] !== "string" || input["cursor"].length > 4096)) ||
    (input["limit"] !== undefined &&
      (!Number.isInteger(input["limit"]) ||
        Number(input["limit"]) < 1 ||
        Number(input["limit"]) > 100))
  )
    throw new BookingFailure("INVALID");
}
export async function appointmentReadScope(
  connection: TransactionConnection,
  id: string,
  identity: Identity,
) {
  const [context] = await rows<{
    userId: string | null;
    organizationId: string;
    role: Membership["role"] | null;
    active: boolean | null;
    staffId: string | null;
    event_token: string;
    timezone: string;
    preferences: Preferences;
  }>(
    connection,
    `WITH member AS MATERIALIZED (
       SELECT user_id,organization_id,role,active,staff_id
       FROM memberships WHERE organization_id=$1 AND user_id=$2 FOR SHARE
     ), workspace AS MATERIALIZED (
       SELECT id,event_token,timezone,preferences FROM organizations WHERE id=$1 FOR SHARE
     )
     SELECT member.user_id AS "userId",workspace.id::text AS "organizationId",member.role,member.active,
       member.staff_id::text AS "staffId",workspace.event_token,workspace.timezone,workspace.preferences
     FROM workspace LEFT JOIN member ON true`,
    [id, identity.userId],
  );
  if (!context) throw new BookingFailure("NOT_FOUND");
  const membership: Membership | null = context.userId
    ? {
        userId: context.userId,
        organizationId: context.organizationId,
        role: context.role!,
        active: context.active!,
        staffId: context.staffId,
      }
    : null;
  const actor = requireWorkspacePermission(identity, membership, id, "appointments:read");
  if (actor.role === "staff" && !membership?.staffId) throw new AccessDenied();
  return {
    staff: actor.role === "staff" ? membership!.staffId! : null,
    notes: actor.role !== "viewer",
    token: context.event_token,
    timezone: context.timezone,
    preferences: context.preferences,
  };
}
const scope = appointmentReadScope;
function position(
  cursor: string | undefined,
  key: Record<string, unknown>,
  token: string,
  directory = false,
) {
  const result = decodeRevisionCursor(cursor, key, token);
  if (
    result &&
    (!onlyKeys(result, directory ? ["at", "id", "asOf"] : ["at", "id"]) ||
      (directory && (!result["asOf"] || !Number.isFinite(Date.parse(result["asOf"])))) ||
      !uuid(result["id"]) ||
      !/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{6}Z$/.test(result["at"] ?? "") ||
      !Number.isFinite(Date.parse(result["at"]!)))
  )
    throw new BookingFailure("INVALID");
  return result;
}
// Values returned here are canonical booked snapshots; joins retain archived resources.
const recordColumns = `a.id,a.customer_id AS "customerId",a.version,a.customer_name AS name,a.customer_email AS email,a.customer_phone AS phone,
 CASE WHEN $4 THEN a.notes ELSE '' END AS notes,a.status,a.buffer_minutes AS buffer,a.timezone,
 to_char(a.starts_at AT TIME ZONE $5,'YYYY-MM-DD') AS date,to_char(a.starts_at AT TIME ZONE $5,'HH24:MI') AS time,
 extract(epoch FROM(a.ends_at-a.starts_at))::int/60 AS duration,
 (extract(epoch FROM a.starts_at)*1000)::float8 AS "startsAt",(extract(epoch FROM a.busy_until)*1000)::float8 AS "busyUntil",
 (extract(epoch FROM a.created_at)*1000)::float8 AS "createdAt",coalesce(a.service_snapshot->>'name',s.name) AS service,t.name AS staff`;
const joins = `FROM appointments a JOIN services s ON s.organization_id=a.organization_id AND s.id=a.service_id JOIN staff t ON t.organization_id=a.organization_id AND t.id=a.staff_id`;

/** Minimal viewport projection. Full contact details/history require the separate detail endpoint. */
export async function appointmentCalendarPage(
  pool: TransactionPool,
  id: string,
  identity: Identity,
  input: unknown,
): Promise<CalendarPage> {
  if (
    !isRecord(input) ||
    !onlyKeys(input, ["view", "date", "staffId", "cursor", "limit"]) ||
    !["Day", "Week", "Month"].includes(String(input["view"])) ||
    typeof input["date"] !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(input["date"]) ||
    !Number.isFinite(Date.parse(input["date"] + "T00:00:00Z")) ||
    new Date(input["date"] + "T00:00:00Z").toISOString().slice(0, 10) !== input["date"] ||
    (input["staffId"] !== undefined && !uuid(input["staffId"])) ||
    (input["cursor"] !== undefined &&
      (typeof input["cursor"] !== "string" || input["cursor"].length > 4096)) ||
    (input["limit"] !== undefined &&
      (!Number.isInteger(input["limit"]) ||
        Number(input["limit"]) < 1 ||
        Number(input["limit"]) > 100)) ||
    (input["view"] === "Month" && input["cursor"] !== undefined)
  )
    throw new BookingFailure("INVALID");
  const date = input["date"],
    view = String(input["view"]),
    requestedStaff = input["staffId"] as string | undefined;
  const dates = view === "Month" ? monthCells(date) : view === "Week" ? weekDays(date) : [date];
  const from = dates[0]!,
    until = shiftDate(dates.at(-1)!, 1),
    limit = Number(input["limit"] ?? 50);
  return inTenantTransaction(
    pool,
    id,
    async (connection) => {
      const actor = await scope(connection, id, identity);
      if (actor.staff && requestedStaff && requestedStaff !== actor.staff) throw new AccessDenied();
      const staffId = actor.staff || requestedStaff || null;
      if (staffId) {
        const [member] = await rows<{ id: string }>(
          connection,
          "SELECT id FROM staff WHERE organization_id=$1 AND id=$2",
          [id, staffId],
        );
        if (!member) throw new BookingFailure("NOT_FOUND");
      }
      const key = {
        type: "calendar",
        tenant: id,
        actor: identity.userId,
        staff: staffId,
        view,
        from,
        until,
        timezone: actor.timezone,
      };
      const cursor = position(input["cursor"] as string | undefined, key, actor.token);
      const predicates = `a.organization_id=$1 AND ($2::uuid IS NULL OR a.staff_id=$2)
      AND a.status NOT IN ('Cancelled','No-show') AND a.starts_at>=($3::date::timestamp AT TIME ZONE $5)
      AND a.starts_at<($4::date::timestamp AT TIME ZONE $5)`;
      const values = [id, staffId, from, until, actor.timezone];
      const days = await rows<{
        date: string;
        count: number;
        bookedMinutes: number;
        firstMinute: number;
        lastMinute: number;
      }>(
        connection,
        `SELECT to_char(a.starts_at AT TIME ZONE $5,'YYYY-MM-DD') AS date,count(*)::int AS count,
      (sum(extract(epoch FROM(a.ends_at-a.starts_at)))/60)::int AS "bookedMinutes",
      min(extract(hour FROM(a.starts_at AT TIME ZONE $5))*60+extract(minute FROM(a.starts_at AT TIME ZONE $5)))::int AS "firstMinute",
      max(extract(hour FROM(a.starts_at AT TIME ZONE $5))*60+extract(minute FROM(a.starts_at AT TIME ZONE $5))+extract(epoch FROM(a.ends_at-a.starts_at))/60)::int AS "lastMinute"
      FROM appointments a WHERE ${predicates} GROUP BY 1 ORDER BY 1`,
        values,
      );
      const columns = `a.id,a.version,a.customer_name AS name,a.status,a.buffer_minutes AS buffer,a.timezone,
      to_char(a.starts_at AT TIME ZONE $5,'YYYY-MM-DD') AS date,to_char(a.starts_at AT TIME ZONE $5,'HH24:MI') AS time,
      extract(epoch FROM(a.ends_at-a.starts_at))::int/60 AS duration,
      (extract(epoch FROM a.starts_at)*1000)::float8 AS "startsAt",(extract(epoch FROM a.busy_until)*1000)::float8 AS "busyUntil",
      coalesce(a.service_snapshot->>'name',s.name) AS service,t.name AS staff,
      to_char(a.starts_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt"`;
      const records = await rows<CalendarRecord & { cursorAt: string; rank?: number }>(
        connection,
        view === "Month"
          ? `SELECT * FROM (SELECT ${columns},row_number() OVER(PARTITION BY (a.starts_at AT TIME ZONE $5)::date ORDER BY a.starts_at,a.id)::int AS rank ${joins} WHERE ${predicates}) preview WHERE rank<=3 ORDER BY "startsAt",id`
          : `SELECT ${columns} ${joins} WHERE ${predicates}
          AND ($6::timestamptz IS NULL OR (a.starts_at,a.id)>($6::timestamptz,$7::uuid)) ORDER BY a.starts_at,a.id LIMIT $8`,
        view === "Month"
          ? values
          : [...values, cursor?.["at"] || null, cursor?.["id"] || null, limit + 1],
      );
      const selected = view === "Month" ? records : records.slice(0, limit),
        last = selected.at(-1);
      return {
        from,
        until,
        revision: actor.token,
        timezone: actor.timezone,
        days,
        total: days.reduce((sum, day) => sum + day.count, 0),
        appointments: selected.map(({ cursorAt: _at, rank: _rank, ...record }) => record),
        nextCursor:
          view !== "Month" && records.length > limit && last
            ? encodeRevisionCursor(key, { at: last.cursorAt, id: last.id }, actor.token)
            : null,
      };
    },
    identity.userId,
  );
}
export async function appointmentDirectoryPage(
  pool: TransactionPool,
  id: string,
  identity: Identity,
  input: unknown,
  now = Date.now(),
) {
  validate(input);
  const q = (input.q || "").trim().normalize("NFC").toLowerCase(),
    status = input.status || "",
    when = input.when || "upcoming",
    limit = input.limit ?? 50;
  return inTenantTransaction(
    pool,
    id,
    async (connection) => {
      const actor = await scope(connection, id, identity),
        key = {
          type: "appointments",
          tenant: id,
          actor: identity.userId,
          staff: actor.staff,
          q,
          status,
          when,
        };
      const cursor = position(input.cursor, key, actor.token, true),
        ascending = when === "upcoming";
      const asOf = cursor?.["asOf"] || new Date(now).toISOString();
      const records = await rows<Record<string, unknown> & { id: string; cursorAt: string }>(
        connection,
        `SELECT ${recordColumns},to_char(a.starts_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt" ${joins}
      WHERE a.organization_id=$1 AND ($2::uuid IS NULL OR a.staff_id=$2)
      AND ($3='' OR position($3 in lower(a.customer_name||' '||a.customer_email||' '||coalesce(a.service_snapshot->>'name',s.name)||' '||t.name))>0)
      AND ($6='' OR a.status=$6) AND ($7='all' OR ($7='upcoming' AND a.starts_at>=$8) OR ($7='past' AND a.starts_at<$8))
      AND ($9::timestamptz IS NULL OR (a.starts_at,a.id) ${ascending ? ">" : "<"} ($9::timestamptz,$10::uuid))
      ORDER BY a.starts_at ${ascending ? "ASC" : "DESC"},a.id ${ascending ? "ASC" : "DESC"} LIMIT $11`,
        [
          id,
          actor.staff,
          q,
          actor.notes,
          actor.timezone,
          status,
          when,
          new Date(asOf),
          cursor?.["at"] ?? null,
          cursor?.["id"] ?? null,
          limit + 1,
        ],
      );
      const selected = records.slice(0, limit),
        last = selected.at(-1);
      return {
        appointments: selected.map(({ cursorAt: _at, ...record }) => record),
        nextCursor:
          records.length > limit && last
            ? encodeRevisionCursor(key, { at: last.cursorAt, id: last.id, asOf }, actor.token)
            : null,
        eventCursor: actor.token,
      };
    },
    identity.userId,
  );
}
export async function appointmentDetailPage(
  pool: TransactionPool,
  id: string,
  identity: Identity,
  appointmentId: string,
  input: unknown,
) {
  if (!uuid(appointmentId)) throw new BookingFailure("INVALID");
  validate(input, true);
  return inTenantTransaction(
    pool,
    id,
    async (connection) => {
      const actor = await scope(connection, id, identity),
        key = {
          type: "appointment-history",
          tenant: id,
          actor: identity.userId,
          staff: actor.staff,
          appointment: appointmentId,
        };
      const cursor = position(input.cursor, key, actor.token),
        limit = input.limit ?? 50;
      const [appointment] = await rows<Record<string, unknown>>(
        connection,
        `SELECT ${recordColumns} ${joins} WHERE a.organization_id=$1 AND a.id=$3::uuid AND ($2::uuid IS NULL OR a.staff_id=$2)`,
        [id, actor.staff, appointmentId, actor.notes, actor.timezone],
      );
      if (!appointment) throw new BookingFailure("NOT_FOUND");
      const history = await rows<{
        id: string;
        actor: string;
        action: string;
        metadata: unknown;
        at: number;
        cursorAt: string;
      }>(
        connection,
        `SELECT id,actor,action,metadata,(extract(epoch FROM occurred_at)*1000)::float8 AS at,to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt" FROM appointment_history
      WHERE organization_id=$1 AND appointment_id=$2 AND ($3::timestamptz IS NULL OR (occurred_at,id)<($3::timestamptz,$4::uuid)) ORDER BY occurred_at DESC,id DESC LIMIT $5`,
        [id, appointmentId, cursor?.["at"] ?? null, cursor?.["id"] ?? null, limit + 1],
      );
      const selected = history.slice(0, limit),
        last = selected.at(-1);
      // History metadata is whitelisted: future internal-note payloads must not reach viewers.
      return {
        appointment,
        history: selected.map(({ cursorAt: _at, metadata, ...event }) => ({
          ...event,
          ...historyLabel(
            event.action,
            isRecord(metadata) && typeof metadata["status"] === "string"
              ? { status: metadata["status"] as Status }
              : {},
          ),
          metadata: isRecord(metadata)
            ? Object.fromEntries(
                Object.entries(metadata).filter(([name]) =>
                  ["status", "oldDate", "oldTime", "date", "time"].includes(name),
                ),
              )
            : {},
        })),
        nextCursor:
          history.length > limit && last
            ? encodeRevisionCursor(key, { at: last.cursorAt, id: last.id }, actor.token)
            : null,
        eventCursor: actor.token,
      };
    },
    identity.userId,
  );
}
