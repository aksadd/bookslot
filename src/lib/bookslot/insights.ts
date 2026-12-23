// Read-only views derived from the shared workspace state. Nothing here is hardcoded:
// every figure is computed from the simulated appointments, availability and offers.
import type { Appointment, CustomerMeta, DemoState, Zoned } from "./types";
import { isUpcoming, reconfirmationPhase, reminderDue, startOf } from "./lifecycle";
import { bufferOf, occupies, workingWindow } from "./scheduling";
import { formatDate, formatTime, minutes, shiftDate, toTime } from "./time";

type Core = Pick<
  DemoState,
  | "appointments"
  | "services"
  | "staff"
  | "prefs"
  | "offers"
  | "waitlist"
  | "reviewedFlags"
  | "customers"
>;

const byStart = (a: Appointment, b: Appointment) => startOf(a) - startOf(b);
const live = (a: Appointment) => a.status !== "Cancelled" && a.status !== "No-show";

export const dayAppointments = (appointments: Appointment[], date: string) =>
  appointments.filter((a) => a.date === date && live(a)).sort(byStart);

export function capacityMinutes(state: Core, date: string, staffName = "") {
  return state.staff
    .filter((m) => !staffName || m.name === staffName)
    .reduce((sum, m) => {
      const window = workingWindow(date, state.prefs, m);
      return sum + (window ? window.end - window.start : 0);
    }, 0);
}

export const bookedMinutes = (appointments: Appointment[], date: string, staffName = "") =>
  appointments
    .filter((a) => a.date === date && live(a) && (!staffName || a.staff === staffName))
    .reduce((sum, a) => sum + a.duration, 0);

/** Opening hours across the whole team for a date, used to frame timelines. */
export function dayRange(state: Core, dates: string[]) {
  const windows = dates.flatMap((date) => {
    const w = workingWindow(date, state.prefs);
    return w ? [w] : [];
  });
  const booked = state.appointments.filter((a) => dates.includes(a.date) && live(a));
  const start = Math.min(
    ...windows.map((w) => w.start),
    ...booked.map((a) => minutes(a.time)),
    9 * 60,
  );
  const end = Math.max(
    ...windows.map((w) => w.end),
    ...booked.map((a) => minutes(a.time) + a.duration),
    17 * 60,
  );
  return { start: Math.floor(start / 60) * 60, end: Math.ceil(end / 60) * 60 };
}

/** The next appointment that has not started yet (or the one happening now). */
export function nextAppointment(appointments: Appointment[], now: Zoned) {
  const current = appointments.filter((a) => a.status === "In progress").sort(byStart)[0];
  const upcoming = appointments
    .filter((a) => isUpcoming(a.status) && startOf(a) >= now.abs)
    .sort(byStart)[0];
  return { current, upcoming };
}

export type Gap = { staff: string; start: string; end: string; minutes: number };

/** Free stretches of at least 30 minutes inside each person's working day. */
export function scheduleGaps(state: Core, date: string, staffName = ""): Gap[] {
  const gaps: Gap[] = [];
  for (const member of state.staff.filter((m) => !staffName || m.name === staffName)) {
    const window = workingWindow(date, state.prefs, member);
    if (!window) continue;
    let cursor = window.start;
    const day = state.appointments
      .filter((a) => a.date === date && a.staff === member.name && occupies(a))
      .sort(byStart);
    const push = (until: number) => {
      if (until - cursor >= 30)
        gaps.push({
          staff: member.name,
          start: toTime(cursor),
          end: toTime(until),
          minutes: until - cursor,
        });
    };
    for (const a of day) {
      push(Math.min(minutes(a.time), window.end));
      cursor = Math.max(cursor, minutes(a.time) + a.duration + bufferOf(state.services, a.service));
    }
    push(window.end);
  }
  return gaps;
}

/** Time Lens: where the day is busy, where it is empty, and who carries it. */
export function timeLens(state: Core, date: string, staffName = "") {
  const range = dayRange(state, [date]);
  const day = state.appointments.filter(
    (a) => a.date === date && live(a) && (!staffName || a.staff === staffName),
  );
  const hours = Array.from({ length: (range.end - range.start) / 60 }, (_, i) => {
    const from = range.start + i * 60;
    const busy = day.reduce(
      (sum, a) =>
        sum +
        Math.max(
          0,
          Math.min(from + 60, minutes(a.time) + a.duration) - Math.max(from, minutes(a.time)),
        ),
      0,
    );
    return { label: formatTime(toTime(from)).replace(":00", ""), busy };
  });
  const capacity = capacityMinutes(state, date, staffName);
  const booked = bookedMinutes(state.appointments, date, staffName);
  const peak = hours.reduce<{ label: string; busy: number } | undefined>(
    (best, h) => (h.busy > (best?.busy ?? 0) ? h : best),
    undefined,
  );
  const staff = state.staff
    .filter((m) => !staffName || m.name === staffName)
    .map((m) => {
      const cap = capacityMinutes(state, date, m.name);
      const used = bookedMinutes(state.appointments, date, m.name);
      return {
        name: m.name,
        color: m.color,
        booked: used,
        capacity: cap,
        percent: cap ? Math.min(100, Math.round((used / cap) * 100)) : 0,
      };
    });
  const recoverable = state.appointments
    .filter((a) => a.date === date && a.recovery === "open")
    .reduce((sum, a) => sum + a.duration, 0);
  return {
    hours,
    peak,
    staff,
    booked,
    capacity,
    recoverable,
    unused: Math.max(0, capacity - booked),
    utilization: capacity ? Math.min(100, Math.round((booked / capacity) * 100)) : 0,
    gaps: scheduleGaps(state, date, staffName).sort((a, b) => b.minutes - a.minutes),
  };
}

export function recoveryStats(state: Pick<DemoState, "appointments" | "offers">) {
  const recovered = state.appointments.filter((a) => a.originalId !== undefined);
  const count = (status: string) => state.offers.filter((o) => o.status === status).length;
  const returned = state.appointments.filter(
    (a) => a.recovery === "returned" && a.history.some((h) => h.kind === "recovery"),
  ).length;
  return {
    recovered: recovered.length,
    recoveredMinutes: recovered.reduce((sum, a) => sum + a.duration, 0),
    open: state.appointments.filter((a) => a.recovery === "open").length,
    returned,
    active: count("active"),
    declined: count("declined"),
    expired: count("expired"),
  };
}

export function attendance(appointments: Appointment[]) {
  const attended = appointments.filter((a) => a.status === "Completed").length;
  const missed = appointments.filter((a) => a.status === "No-show").length;
  return {
    attended,
    missed,
    rate: attended + missed ? Math.round((attended / (attended + missed)) * 100) : null,
  };
}

export function upcomingByDay(appointments: Appointment[], from: string, days = 7) {
  return Array.from({ length: days }, (_, i) => {
    const date = shiftDate(from, i);
    return {
      date,
      label: formatDate(date, "weekday").slice(0, 2),
      count: appointments.filter((a) => a.date === date && live(a)).length,
    };
  });
}

// ───────────────────────── Attention inbox ─────────────────────────

export type AttentionItem = {
  id: string;
  tone: "peach" | "lavender" | "mint";
  icon: "clock" | "shield" | "refresh" | "bell" | "user";
  title: string;
  detail: string;
  action: string;
  target:
    | { type: "appointment"; id: number }
    | { type: "link"; to: "/waitlist" | "/trust" | "/reconfirmation" | "/appointments" }
    | { type: "reminders" };
};

export function attentionItems(state: Core, now: Zoned, nowMs: number): AttentionItem[] {
  const items: AttentionItem[] = [];
  const { appointments, prefs } = state;
  for (const a of appointments) {
    const phase = reconfirmationPhase(a, prefs, now);
    if (phase === "grace" || phase === "overdue") {
      items.push({
        id: `overdue-${a.id}`,
        tone: "peach",
        icon: "clock",
        title: `${a.name} has not reconfirmed`,
        detail: `${a.service}, ${formatDate(a.date, "short")} at ${formatTime(a.time)} — ${phase === "grace" ? "grace period running" : "deadline and grace period passed"}.`,
        action: "Review appointment",
        target: { type: "appointment", id: a.id },
      });
    }
    if (a.status === "Confirmed" && a.date === now.date && now.minutes - minutes(a.time) >= 10) {
      items.push({
        id: `late-${a.id}`,
        tone: "lavender",
        icon: "user",
        title: `Has ${a.name.split(" ")[0]} arrived?`,
        detail: `${a.service} was due to start at ${formatTime(a.time)} and is not checked in.`,
        action: "Check in or record outcome",
        target: { type: "appointment", id: a.id },
      });
    }
  }
  const due = appointments.filter((a) => reminderDue(a, prefs, now));
  if (due.length) {
    items.push({
      id: "reminders",
      tone: "lavender",
      icon: "bell",
      title: `${due.length} reminder${due.length === 1 ? "" : "s"} ready to send`,
      detail: `Appointments inside the ${prefs.reminder}-hour reminder window have not been asked to reconfirm.`,
      action: "Send simulated reminders",
      target: { type: "reminders" },
    });
  }
  const waiting = appointments.filter((a) => reconfirmationPhase(a, prefs, now) === "awaiting");
  if (waiting.length) {
    items.push({
      id: "awaiting",
      tone: "peach",
      icon: "clock",
      title: `${waiting.length} awaiting reconfirmation`,
      detail: `${waiting
        .slice(0, 2)
        .map((a) => a.name.split(" ")[0])
        .join(
          " and ",
        )}${waiting.length > 2 ? ` and ${waiting.length - 2} more` : ""} ${waiting.length === 1 ? "has" : "have"} been asked and not answered yet.`,
      action: "See reconfirmations",
      target: { type: "link", to: "/reconfirmation" },
    });
  }
  for (const offer of state.offers.filter((o) => o.status === "active")) {
    const left = Math.max(0, Math.ceil((offer.expiresAt - nowMs) / 60000));
    items.push({
      id: `offer-${offer.id}`,
      tone: "mint",
      icon: "refresh",
      title: `Offer to ${offer.customer} is open`,
      detail: `${left} minute${left === 1 ? "" : "s"} left to accept the released slot.`,
      action: "View offer",
      target: { type: "link", to: "/waitlist" },
    });
  }
  const open = appointments.filter(
    (a) =>
      a.recovery === "open" &&
      !state.offers.some((o) => o.slotId === a.id && o.status === "active"),
  );
  if (open.length) {
    items.push({
      id: "recovery",
      tone: "mint",
      icon: "refresh",
      title: `${open.length} released slot${open.length === 1 ? "" : "s"} to recover`,
      detail: "Waiting customers are eligible. Offer the time before it goes unused.",
      action: "Open Slot Rescue",
      target: { type: "link", to: "/waitlist" },
    });
  }
  const pending = appointments.filter((a) => a.status === "Pending verification");
  if (pending.length) {
    items.push({
      id: "verification",
      tone: "lavender",
      icon: "shield",
      title: `${pending.length} booking${pending.length === 1 ? "" : "s"} pending verification`,
      detail: `${pending[0]?.name ?? "A customer"} has not completed the simulated email check.`,
      action: "Review booking",
      target: pending[0]
        ? { type: "appointment", id: pending[0].id }
        : { type: "link", to: "/appointments" },
    });
  }
  const flags = activityFlags(state, now).filter((f) => !f.reviewed);
  if (flags.length) {
    items.push({
      id: "flags",
      tone: "lavender",
      icon: "shield",
      title: `${flags.length} booking pattern${flags.length === 1 ? "" : "s"} to review`,
      detail: flags[0]?.reason ?? "",
      action: "Open Trust & Safety",
      target: { type: "link", to: "/trust" },
    });
  }
  return items;
}

// ───────────────────────── Trust & customers ─────────────────────────

export type Flag = {
  id: string;
  email: string;
  name: string;
  reason: string;
  evidence: string[];
  reviewed?: "dismissed" | "restricted";
};

/** Observable booking patterns worth a human look. Never a score, never an accusation. */
export function activityFlags(
  state: Pick<DemoState, "appointments" | "prefs" | "reviewedFlags">,
  now: Zoned,
): Flag[] {
  const flags: Flag[] = [];
  const since = shiftDate(now.date, -30);
  const describe = (a: Appointment) =>
    `${a.service} · ${formatDate(a.date, "short")} at ${formatTime(a.time)} · ${a.status}`;
  const add = (kind: string, list: Appointment[], reason: string) => {
    const first = list[0];
    if (!first) return;
    const id = `${kind}:${first.email}:${list.map((a) => a.id).join("-")}`;
    const reviewed = state.reviewedFlags[id];
    flags.push({
      id,
      email: first.email,
      name: first.name,
      reason,
      evidence: list.map(describe),
      ...(reviewed ? { reviewed } : {}),
    });
  };
  for (const email of new Set(state.appointments.map((a) => a.email))) {
    const all = state.appointments.filter((a) => a.email === email);
    const name = all[0]?.name ?? email;
    const cancelled = all.filter((a) => a.status === "Cancelled" && a.date >= since);
    if (cancelled.length >= 2)
      add(
        "cancellations",
        cancelled,
        `${name} cancelled ${cancelled.length} appointments in the last 30 days.`,
      );
    const missed = all.filter((a) => a.status === "No-show" && a.date >= since);
    if (missed.length >= 2)
      add(
        "no-shows",
        missed,
        `${name} has ${missed.length} recorded no-shows in the last 30 days.`,
      );
    const active = all.filter((a) => isUpcoming(a.status));
    if (active.length > state.prefs.maxBookings)
      add(
        "frequency",
        active,
        `${name} holds ${active.length} upcoming bookings; the limit is ${state.prefs.maxBookings}.`,
      );
    const sameDay = active.filter((a) => active.some((b) => b.id !== a.id && b.date === a.date));
    if (sameDay.length >= 2)
      add("same-day", sameDay, `${name} has ${sameDay.length} bookings on the same day.`);
  }
  return flags;
}

export type Customer = {
  email: string;
  name: string;
  initials: string;
  color: string;
  phone: string;
  appointments: Appointment[];
  upcoming: Appointment[];
  completed: number;
  noShows: number;
  cancelled: number;
  restricted: boolean;
  allowed: boolean;
  meta: CustomerMeta;
  waiting: boolean;
};

export function customerDirectory(
  state: Pick<DemoState, "appointments" | "prefs" | "customers" | "waitlist">,
): Customer[] {
  const emails = [...new Set(state.appointments.map((a) => a.email))];
  return emails
    .map((email) => {
      const all = state.appointments
        .filter((a) => a.email === email)
        .sort((a, b) => startOf(b) - startOf(a));
      const latest = all[0];
      return {
        email,
        name: latest?.name ?? email,
        initials: latest?.initials ?? "?",
        color: latest?.color ?? "lavender",
        phone: all.find((a) => a.phone)?.phone ?? "",
        appointments: all,
        upcoming: all.filter((a) => isUpcoming(a.status) || a.status === "In progress").reverse(),
        completed: all.filter((a) => a.status === "Completed").length,
        noShows: all.filter((a) => a.status === "No-show").length,
        cancelled: all.filter((a) => a.status === "Cancelled").length,
        restricted: state.prefs.restricted.includes(email),
        allowed: state.prefs.allowed.includes(email),
        meta: state.customers[email] ?? { notes: "", channel: "Email" },
        waiting: state.waitlist.some((w) => w.email === email),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}
