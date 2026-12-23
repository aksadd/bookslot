import { rows, BookingFailure } from "./booking.ts";
import { inTenantTransaction, type TransactionPool } from "./transaction.ts";
import {
  requireWorkspacePermission,
  AccessDenied,
  type Identity,
  type Membership,
} from "./authorization.ts";
import { loadDomainState } from "./domain-state.ts";
import { slotsFor, type Slot } from "../lib/bookslot/scheduling.ts";
import { shiftDate, zoned } from "../lib/bookslot/time.ts";

export async function workspaceAvailability(
  pool: TransactionPool,
  id: string,
  identity: Identity,
  selection: { serviceId: string; staffId: string; month: string; excludeId?: string },
  now = Date.now(),
) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(selection.month)) throw new BookingFailure("INVALID");
  const dates: string[] = [];
  for (
    let date = `${selection.month}-01`;
    date.startsWith(selection.month) && dates.length < 31;
    date = shiftDate(date, 1)
  )
    dates.push(date);
  return inTenantTransaction(
    pool,
    id,
    async (connection) => {
      const [member] = await rows<Membership>(
        connection,
        `SELECT user_id AS "userId",organization_id::text AS "organizationId",role,active,staff_id::text AS "staffId" FROM memberships WHERE organization_id=$1 AND user_id=$2 FOR SHARE`,
        [id, identity.userId],
      );
      const actor = requireWorkspacePermission(
        identity,
        member ?? null,
        id,
        "appointments:write",
        now,
      );
      if (
        actor.role === "staff" &&
        (!member?.staffId || (selection.staffId && selection.staffId !== member.staffId))
      )
        throw new AccessDenied();
      const context = await loadDomainState(
        connection,
        id,
        dates[0]!,
        selection.excludeId,
        dates.at(-1)!,
      );
      const selected = context.services.find((s) => s.id === selection.serviceId && s.enabled);
      if (!selected) throw new BookingFailure("NOT_FOUND");
      if (selected.capacity !== 1) throw new BookingFailure("INTEGRATION_REQUIRED");
      const target = selection.excludeId
        ? context.stored.find((a) => a.id === selection.excludeId)
        : undefined;
      if (
        selection.excludeId &&
        (!target ||
          target.service_id !== selected.id ||
          (actor.role === "staff" && target.staff_id !== member?.staffId))
      )
        throw new BookingFailure("NOT_FOUND");
      const memberId = actor.role === "staff" ? member!.staffId : selection.staffId;
      const staff = memberId ? context.staff.find((s) => s.id === memberId && s.active) : undefined;
      if (memberId && !staff) throw new BookingFailure("NOT_FOUND");
      if (target && staff && target.staff_id !== staff.id) throw new BookingFailure("INVALID");
      const service = {
        ...selected.configuration,
        name: selected.name,
        duration: target?.duration ?? selected.duration,
        buffer: target?.buffer ?? selected.buffer,
        capacity: selected.capacity,
        enabled: true,
      };
      const state = context.state;
      const excludeId = state.appointments.find((a) => a.serverId === selection.excludeId)?.id;
      const days: Record<string, Slot[]> = {};
      for (const date of dates)
        days[date] = slotsFor({
          appointments: state.appointments,
          services: state.services,
          staff: state.staff,
          prefs: { ...state.prefs, notice: 0 },
          service,
          date,
          staffName: staff?.name || "",
          now: zoned(now, state.prefs.timezone),
          ...(excludeId ? { excludeId } : {}),
        });
      return { days };
    },
    identity.userId,
  );
}
