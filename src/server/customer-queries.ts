import { rows, BookingFailure } from "./booking-contract.ts";
import { isRecord, onlyKeys } from "./request-guard.ts";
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
import { decodeRevisionCursor, encodeRevisionCursor } from "./cursors.ts";
import { normalizedPhone } from "./customer-booking.ts";
import type { CustomerRecord } from "../lib/bookslot/customer-commands.ts";

const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
type Query = {
  q?: string;
  filter?: "all" | "upcoming" | "no-show";
  cursor?: string;
  limit?: number;
};
function validateQuery(value: unknown, history = false): asserts value is Query {
  if (
    !isRecord(value) ||
    !onlyKeys(value, history ? ["cursor", "limit"] : ["q", "filter", "cursor", "limit"]) ||
    (value["q"] !== undefined && (typeof value["q"] !== "string" || value["q"].length > 200)) ||
    (value["filter"] !== undefined &&
      (typeof value["filter"] !== "string" ||
        !["all", "upcoming", "no-show"].includes(value["filter"]))) ||
    (value["cursor"] !== undefined &&
      (typeof value["cursor"] !== "string" || value["cursor"].length > 4096)) ||
    (value["limit"] !== undefined &&
      (!Number.isInteger(value["limit"]) ||
        Number(value["limit"]) < 1 ||
        Number(value["limit"]) > 100))
  )
    throw new BookingFailure("INVALID");
}
async function readScope(connection: TransactionConnection, id: string, identity: Identity) {
  const [member] = await rows<Membership>(
    connection,
    `SELECT user_id AS "userId",organization_id::text AS "organizationId",role,active,staff_id::text AS "staffId" FROM memberships WHERE organization_id=$1 AND user_id=$2 FOR SHARE`,
    [id, identity.userId],
  );
  const actor = requireWorkspacePermission(identity, member ?? null, id, "appointments:read");
  if (actor.role === "staff" && !member?.staffId) throw new AccessDenied();
  const [organization] = await rows<{ event_token: string }>(
    connection,
    "SELECT event_token FROM organizations WHERE id=$1 FOR SHARE",
    [id],
  );
  if (!organization) throw new BookingFailure("NOT_FOUND");
  return {
    role: actor.role,
    staffId: actor.role === "staff" ? member!.staffId! : null,
    canManage: actor.role === "owner" || actor.role === "manager",
    token: organization.event_token,
  };
}
export async function customerDirectoryPage(
  pool: TransactionPool,
  id: string,
  identity: Identity,
  input: unknown,
  now = Date.now(),
) {
  validateQuery(input);
  const query = input;
  const q = (query.q || "").trim().normalize("NFC").toLowerCase(),
    filter = query.filter || "all",
    limit = query.limit ?? 50;
  return inTenantTransaction(
    pool,
    id,
    async (connection) => {
      const actor = await readScope(connection, id, identity);
      const scope = {
        type: "customers",
        tenant: id,
        actor: identity.userId,
        staff: actor.staffId,
        q,
        filter,
      };
      const cursor = decodeRevisionCursor(query.cursor, scope, actor.token);
      if (
        cursor &&
        (!onlyKeys(cursor, ["name", "id"]) ||
          typeof cursor["name"] !== "string" ||
          cursor["name"].length > 200 ||
          !uuid(cursor["id"]))
      )
        throw new BookingFailure("INVALID");
      const records = await rows<CustomerRecord & { sort_name: string }>(
        connection,
        `SELECT c.id,c.version,c.name,c.email,c.phone,c.sort_name,
      stats.completed,stats."noShows",stats.cancelled,stats.upcoming,next.local_date::text AS "nextDate",to_char(next.local_time,'HH24:MI') AS "nextTime"
      FROM customers c
      LEFT JOIN LATERAL (SELECT
        count(*) FILTER(WHERE a.status='Completed')::int AS completed,
        count(*) FILTER(WHERE a.status='No-show')::int AS "noShows",
        count(*) FILTER(WHERE a.status='Cancelled')::int AS cancelled,
        count(*) FILTER(WHERE a.status='In progress' OR (a.starts_at>=$5 AND a.status IN ('Confirmed','Awaiting reconfirmation','Pending verification')))::int AS upcoming
        FROM appointments a WHERE a.organization_id=c.organization_id AND a.customer_id=c.id AND ($2::uuid IS NULL OR a.staff_id=$2)) stats ON true
      LEFT JOIN LATERAL (SELECT a.local_date,a.local_time FROM appointments a WHERE a.organization_id=c.organization_id AND a.customer_id=c.id
        AND ($2::uuid IS NULL OR a.staff_id=$2) AND (a.status='In progress' OR (a.starts_at>=$5 AND a.status IN ('Confirmed','Awaiting reconfirmation','Pending verification')))
        ORDER BY a.starts_at,a.id LIMIT 1) next ON true
      WHERE c.organization_id=$1 AND c.archived_at IS NULL
        AND ($2::uuid IS NULL OR c.created_by_user_id=$6 OR EXISTS(SELECT 1 FROM appointments a WHERE a.organization_id=c.organization_id AND a.customer_id=c.id AND a.staff_id=$2))
        AND ($3='' OR position($3 IN c.sort_name)>0 OR position($3 IN c.email_normalized)>0 OR ($4<>'' AND position($4 IN c.phone_normalized)>0))
        AND ($7='all' OR ($7='upcoming' AND stats.upcoming>0) OR ($7='no-show' AND stats."noShows">0))
        AND ($8::text IS NULL OR (c.sort_name,c.id)>($8::text COLLATE "C",$9::uuid))
      ORDER BY c.sort_name,c.id LIMIT $10`,
        [
          id,
          actor.staffId,
          q,
          normalizedPhone(q),
          new Date(now),
          identity.userId,
          filter,
          cursor?.["name"] ?? null,
          cursor?.["id"] ?? null,
          limit + 1,
        ],
      );
      const selected = records.slice(0, limit),
        last = selected.at(-1);
      return {
        customers: selected.map(({ sort_name: _sort, ...record }) => record),
        nextCursor:
          records.length > limit && last
            ? encodeRevisionCursor(scope, { name: last.sort_name, id: last.id }, actor.token)
            : null,
        permissions: { canManage: actor.canManage },
        scope: "authorized customer records",
      };
    },
    identity.userId,
  );
}
export async function customerHistoryPage(
  pool: TransactionPool,
  id: string,
  identity: Identity,
  customerId: string,
  input: unknown,
) {
  if (!uuid(customerId)) throw new BookingFailure("INVALID");
  validateQuery(input, true);
  const query = input,
    limit = query.limit ?? 50;
  return inTenantTransaction(
    pool,
    id,
    async (connection) => {
      const actor = await readScope(connection, id, identity);
      const [customer] = await rows<CustomerRecord>(
        connection,
        `SELECT c.id,c.version,c.name,c.email,c.phone,CASE WHEN $5 THEN '' ELSE c.notes END AS notes,c.archived_at AS "archivedAt"
      FROM customers c WHERE c.organization_id=$1 AND c.id=$2 AND ($3::uuid IS NULL OR c.created_by_user_id=$4 OR EXISTS(SELECT 1 FROM appointments a WHERE a.organization_id=c.organization_id AND a.customer_id=c.id AND a.staff_id=$3))`,
        [id, customerId, actor.staffId, identity.userId, actor.role === "viewer"],
      );
      if (!customer) throw new BookingFailure("NOT_FOUND");
      const scope = {
        type: "customer-history",
        tenant: id,
        actor: identity.userId,
        staff: actor.staffId,
        customer: customerId,
      };
      const cursor = decodeRevisionCursor(query.cursor, scope, actor.token);
      if (
        cursor &&
        (!onlyKeys(cursor, ["at", "id"]) ||
          !uuid(cursor["id"]) ||
          typeof cursor["at"] !== "string" ||
          !/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{6}Z$/.test(cursor["at"]) ||
          !Number.isFinite(Date.parse(cursor["at"])))
      )
        throw new BookingFailure("INVALID");
      const records = await rows<{
        id: string;
        date: string;
        time: string;
        status: string;
        service: string;
        staff: string;
        cursorAt: string;
      }>(
        connection,
        `SELECT a.id,a.version,a.local_date::text AS date,to_char(a.local_time,'HH24:MI') AS time,a.status,
      coalesce(a.service_snapshot->>'name',s.name) AS service,t.name AS staff,a.timezone,
      to_char(a.starts_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt"
      FROM appointments a JOIN services s ON s.organization_id=a.organization_id AND s.id=a.service_id JOIN staff t ON t.organization_id=a.organization_id AND t.id=a.staff_id
      WHERE a.organization_id=$1 AND a.customer_id=$2 AND ($3::uuid IS NULL OR a.staff_id=$3)
        AND ($4::timestamptz IS NULL OR (a.starts_at,a.id)<($4::timestamptz,$5::uuid)) ORDER BY a.starts_at DESC,a.id DESC LIMIT $6`,
        [id, customerId, actor.staffId, cursor?.["at"] ?? null, cursor?.["id"] ?? null, limit + 1],
      );
      const selected = records.slice(0, limit),
        last = selected.at(-1);
      return {
        customer,
        appointments: selected.map(({ cursorAt: _at, ...record }) => record),
        nextCursor:
          records.length > limit && last
            ? encodeRevisionCursor(scope, { at: last.cursorAt, id: last.id }, actor.token)
            : null,
        permissions: { canManage: actor.canManage, canReadNotes: actor.role !== "viewer" },
      };
    },
    identity.userId,
  );
}
