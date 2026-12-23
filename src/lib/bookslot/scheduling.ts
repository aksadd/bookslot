import type { Appointment, Preferences, Service, Staff, Zoned } from "./types";
import { absMinutes, minutes, shiftDate, toTime, weekday } from "./time.ts";
import { wallTimeInstants } from "./instants.ts";

/** A slot is taken by any live appointment, and by a cancelled one still held for the waitlist. */
export const occupies = (a: Appointment) =>
  a.status === "Cancelled" ? a.recovery === "open" : a.status !== "No-show";

export const bufferOf = (services: Service[], name: string) =>
  services.find((s) => s.name === name)?.buffer ?? 0;

export type Candidate = {
  date: string;
  time: string;
  duration: number;
  staff: string;
  service: string;
  buffer?: number;
  startsAt?: number;
};

/** Staff-specific overlap check. Each appointment protects its own buffer after it ends. */
export function conflictsWith(
  appointments: Appointment[],
  candidate: Candidate,
  services: Service[],
  excludeId?: number,
) {
  const start = absMinutes(candidate.date, candidate.time);
  const end =
    start + candidate.duration + (candidate.buffer ?? bufferOf(services, candidate.service));
  return appointments.filter((a) => {
    if (a.id === excludeId || a.staff !== candidate.staff || !occupies(a)) return false;
    if (candidate.startsAt !== undefined && a.startsAt !== undefined) {
      const busyUntil =
        a.busyUntil ??
        a.startsAt + (a.duration + (a.buffer ?? bufferOf(services, a.service))) * 60000;
      return (
        candidate.startsAt < busyUntil &&
        candidate.startsAt +
          (candidate.duration + (candidate.buffer ?? bufferOf(services, candidate.service))) *
            60000 >
          a.startsAt
      );
    }
    const aStart = absMinutes(a.date, a.time);
    const aEnd = aStart + a.duration + (a.buffer ?? bufferOf(services, a.service));
    return start < aEnd && end > aStart;
  });
}

export function hasConflict(
  appointments: Appointment[],
  candidate: Candidate,
  services: Service[],
  excludeId?: number,
) {
  const clashes = conflictsWith(appointments, candidate, services, excludeId);
  if (!clashes.length) return false;
  // Group services: several people may share the exact same session up to its capacity.
  const capacity = services.find((s) => s.name === candidate.service)?.capacity ?? 1;
  const sameSession = clashes.every(
    (a) =>
      a.date === candidate.date &&
      a.service === candidate.service &&
      a.time === candidate.time &&
      a.status !== "Cancelled",
  );
  return !(capacity > 1 && sameSession && clashes.length < capacity);
}

/** Opening window for one person on one date, or null when they are not bookable that day. */
export function workingWindow(date: string, prefs: Preferences, staff?: Staff) {
  const hours = prefs.weekly[String(weekday(date))];
  if (!hours?.enabled || prefs.holidays.includes(date)) return null;
  if (
    staff &&
    (!staff.active || staff.daysOff.includes(weekday(date)) || staff.timeOff.includes(date))
  )
    return null;
  return { start: minutes(hours.start), end: minutes(hours.end) };
}

/** Active team members who can deliver a service. An unset assignment means everyone. */
export function staffFor(service: Service | undefined, staff: Staff[]) {
  return staff.filter(
    (member) => member.active && (!service?.staff || service.staff.includes(member.name)),
  );
}

export type AvailabilityInput = {
  appointments: Appointment[];
  services: Service[];
  staff: Staff[];
  prefs: Preferences;
  service: Service;
  date: string;
  /** A staff name, or '' for any available specialist. */
  staffName: string;
  now: Zoned;
  excludeId?: number;
};

export type Slot = { time: string; staff: string[] };

/** Every bookable start time on a date, with the specialists free for it. */
export function slotsFor(input: AvailabilityInput): Slot[] {
  const { appointments, services, prefs, service, date, staffName, now, excludeId } = input;
  if (date < now.date || date > shiftDate(now.date, prefs.advance)) return [];
  const candidates = staffFor(service, input.staff).filter(
    (member) => !staffName || member.name === staffName,
  );
  const earliest = now.abs + prefs.notice * 60;
  const step = Math.max(5, prefs.slotStep);
  const byTime = new Map<number, string[]>();
  const instantEligibility = new Map<string, boolean>();
  const instantStarts = new Map<string, number>();
  for (const member of candidates) {
    const window = workingWindow(date, prefs, member);
    if (!window) continue;
    for (let m = window.start; m + service.duration <= window.end; m += step) {
      const time = toTime(m);
      if (now.instant === undefined) {
        if (absMinutes(date, time) < earliest) continue;
      } else {
        if (!instantEligibility.has(time)) {
          const instants = wallTimeInstants(date, time, prefs.timezone);
          if (instants.length === 1) instantStarts.set(time, instants[0]!);
          // A wall-time-only picker cannot distinguish the two occurrences of a folded hour.
          // Offer only unambiguous starts until the picker can carry an explicit offset.
          instantEligibility.set(
            time,
            instants.length === 1 && instants[0]! >= now.instant + prefs.notice * 3_600_000,
          );
        }
        if (!instantEligibility.get(time)) continue;
      }
      const candidate = {
        date,
        time,
        duration: service.duration,
        staff: member.name,
        service: service.name,
        buffer: service.buffer,
        ...(instantStarts.has(time) ? { startsAt: instantStarts.get(time)! } : {}),
      };
      if (hasConflict(appointments, candidate, services, excludeId)) continue;
      byTime.set(m, [...(byTime.get(m) ?? []), member.name]);
    }
  }
  return [...byTime.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([m, names]) => ({ time: toTime(m), staff: names }));
}

export const availableTimes = (input: AvailabilityInput) =>
  slotsFor(input).map((slot) => slot.time);

/** With "any specialist", give the slot to whoever has the lightest day. */
export function pickStaff(free: string[], appointments: Appointment[], date: string) {
  const load = (name: string) =>
    appointments
      .filter((a) => a.date === date && a.staff === name && occupies(a))
      .reduce((sum, a) => sum + a.duration, 0);
  return [...free].sort((a, b) => load(a) - load(b))[0];
}

/** Dates in a range that have at least one bookable time. */
export function openDates(input: Omit<AvailabilityInput, "date">, dates: string[]) {
  return new Set(dates.filter((date) => slotsFor({ ...input, date }).length > 0));
}
