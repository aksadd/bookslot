// Every change to the demonstration workspace goes through one of these pure
// functions: (state, input, now) -> { state, error? }. Screens never edit
// appointments directly, so the calendar, lists, customer history, Booking
// Pulse and Slot Rescue always agree. A backend can later take their place.
import type {
  Activity,
  ActivityKind,
  Actor,
  Appointment,
  CustomerMeta,
  DemoState,
  Preferences,
  PulseKind,
  RecoveryOffer,
  Result,
  Service,
  Staff,
  Status,
  WaitlistEntry,
} from "./types";
import {
  canTransition,
  customerCanChange,
  isUpcoming,
  reconfirmationPhase,
  reminderDue,
  startOf,
} from "./lifecycle.ts";
import { pickStaff, slotsFor } from "./scheduling.ts";
import { formatDate, formatTime, initialsOf, zoned } from "./time.ts";
import { requireUnambiguousInstant } from "./instants.ts";

const EMAIL = /^\S+@\S+\.\S+$/;
const ok = (state: DemoState, id?: number): Result =>
  id === undefined ? { state } : { state, id };
const fail = (state: DemoState, error: string): Result => ({ state, error });

const entry = (kind: ActivityKind, text: string, actor: Actor, at: number): Activity => ({
  at,
  kind,
  text,
  actor,
});

function pulse(state: DemoState, text: string, kind: PulseKind, now: number): DemoState {
  const id = state.seq + 1;
  return {
    ...state,
    seq: id,
    events: [{ id, at: now, text, kind }, ...state.events].slice(0, 120),
  };
}

function patch(state: DemoState, id: number, change: (a: Appointment) => Appointment): DemoState {
  return { ...state, appointments: state.appointments.map((a) => (a.id === id ? change(a) : a)) };
}

const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
const when = (a: Pick<Appointment, "date" | "time">) =>
  `${formatDate(a.date, "medium")} at ${formatTime(a.time)}`;

/** The service an appointment was booked for, even if it has since been removed. */
export function serviceOf(state: Pick<DemoState, "services">, a: Appointment): Service {
  return (
    state.services.find((s) => s.name === a.service) ?? {
      name: a.service,
      duration: a.duration,
      price: 0,
      description: "",
      location: "In person",
      capacity: 1,
      buffer: 0,
      enabled: false,
    }
  );
}

// ───────────────────────── Booking ─────────────────────────

export type BookingInput = {
  name: string;
  email: string;
  phone?: string;
  notes?: string;
  service: string;
  staff: string;
  date: string;
  time: string;
  source: "customer" | "business";
  /** Whether the (simulated) verification step was completed. */
  verified: boolean;
};

export function bookAppointment(state: DemoState, input: BookingInput, now: number): Result {
  const { prefs } = state;
  const name = input.name.trim();
  const email = input.email.trim().toLowerCase();
  const service = state.services.find((s) => s.name === input.service && s.enabled !== false);
  if (!service)
    return fail(state, "This service is not available for booking. Choose another service.");
  if (!name || name.length > 200) return fail(state, "Enter a valid name (up to 200 characters).");
  if (email.length > 320 || !EMAIL.test(email)) return fail(state, "Enter a valid email address.");
  if ((input.phone?.length ?? 0) > 50 || (input.notes?.length ?? 0) > 4000)
    return fail(state, "Shorten your optional contact details or notes.");

  const byCustomer = input.source === "customer";
  const exempt = prefs.allowed.includes(email);
  if (byCustomer && prefs.restricted.includes(email) && !exempt) {
    return fail(
      state,
      `Online booking is paused for this email. Please contact ${state.business}${prefs.contact ? ` at ${prefs.contact}` : " directly"}.`,
    );
  }
  const active = state.appointments.filter((a) => a.email === email && isUpcoming(a.status));
  if (
    byCustomer &&
    prefs.duplicateDetection &&
    active.some((a) => a.date === input.date && a.service === service.name)
  ) {
    return fail(
      state,
      "You already have this service booked on that day. Manage your existing appointment instead.",
    );
  }
  if (byCustomer && !exempt && active.length >= prefs.maxBookings) {
    return fail(
      state,
      `You have reached the limit of ${prefs.maxBookings} upcoming bookings. Contact the business to book more.`,
    );
  }

  // The business may book at short notice; every other availability rule is shared.
  const rules: Preferences = byCustomer ? prefs : { ...prefs, notice: 0 };
  const slot = slotsFor({
    appointments: state.appointments,
    services: state.services,
    staff: state.staff,
    prefs: rules,
    service,
    date: input.date,
    staffName: input.staff,
    now: zoned(now, prefs.timezone),
  }).find((s) => s.time === input.time);
  const staff = slot && (input.staff || pickStaff(slot.staff, state.appointments, input.date));
  if (!slot || !staff)
    return fail(state, "That time is no longer available. Please choose another time.");

  const status: Status =
    input.verified || !prefs.verification ? "Confirmed" : "Pending verification";
  const id = state.seq + 1;
  const history = [
    entry(
      "created",
      byCustomer ? `Booked online by ${name}` : `Booked by ${state.owner} for ${name}`,
      byCustomer ? "customer" : "business",
      now,
    ),
  ];
  if (input.verified && prefs.verification)
    history.push(
      entry("verification", "Email verified with a demonstration code", "customer", now),
    );
  if (status === "Pending verification")
    history.push(
      entry(
        "verification",
        "Waiting for the customer to verify their email (simulated)",
        "system",
        now,
      ),
    );

  const appointment: Appointment = {
    id,
    name,
    initials: initialsOf(name),
    email,
    service: service.name,
    staff,
    date: input.date,
    time: input.time,
    duration: service.duration,
    buffer: service.buffer,
    startsAt: requireUnambiguousInstant(input.date, input.time, prefs.timezone),
    busyUntil:
      requireUnambiguousInstant(input.date, input.time, prefs.timezone) +
      (service.duration + service.buffer) * 60000,
    timezone: prefs.timezone,
    status,
    notes: input.notes?.trim() ?? "",
    createdAt: now,
    source: input.source,
    history,
    color: state.staff.find((m) => m.name === staff)?.color ?? "mint",
    ...(input.phone?.trim() ? { phone: input.phone.trim() } : {}),
  };
  const meta = state.customers[email];
  const customers =
    input.verified && prefs.verification
      ? {
          ...state.customers,
          [email]: { notes: meta?.notes ?? "", channel: meta?.channel ?? "Email", verifiedAt: now },
        }
      : state.customers;
  const next: DemoState = {
    ...state,
    seq: id,
    customers,
    appointments: [...state.appointments, appointment],
    activeCustomerId: byCustomer ? id : state.activeCustomerId,
  };
  return ok(
    pulse(next, `${name} booked ${service.name} for ${when(appointment)}`, "booking", now),
    id,
  );
}

export function rescheduleAppointment(
  state: DemoState,
  id: number,
  date: string,
  time: string,
  actor: Actor,
  now: number,
): Result {
  const a = state.appointments.find((x) => x.id === id);
  if (!a || !isUpcoming(a.status))
    return fail(state, "Only upcoming appointments can be rescheduled.");
  const zonedNow = zoned(now, state.prefs.timezone);
  if (actor === "customer" && !customerCanChange(a, state.prefs, zonedNow)) {
    return fail(
      state,
      `Changes close ${state.prefs.cancellation} hours before the appointment. Please contact the business.`,
    );
  }
  if (a.date === date && a.time === time) return fail(state, "Choose a different date or time.");
  const rules = actor === "customer" ? state.prefs : { ...state.prefs, notice: 0 };
  const free = slotsFor({
    appointments: state.appointments,
    services: state.services,
    staff: state.staff,
    prefs: rules,
    service: {
      ...serviceOf(state, a),
      duration: a.duration,
      buffer: a.buffer ?? serviceOf(state, a).buffer,
    },
    date,
    staffName: a.staff,
    now: zonedNow,
    excludeId: id,
  }).some((s) => s.time === time);
  if (!free) return fail(state, "That time is not available. Please choose another time.");

  const text = `Rescheduled from ${when(a)} to ${when({ date, time })}`;
  const next = patch(state, id, (x) => {
    const { reminderSentAt: _sent, reconfirmedAt: _confirmed, ...rest } = x;
    return {
      ...rest,
      date,
      time,
      startsAt: requireUnambiguousInstant(date, time, state.prefs.timezone),
      busyUntil:
        requireUnambiguousInstant(date, time, state.prefs.timezone) +
        (a.duration + (a.buffer ?? serviceOf(state, a).buffer)) * 60000,
      timezone: state.prefs.timezone,
      status: x.status === "Awaiting reconfirmation" ? "Confirmed" : x.status,
      history: [...x.history, entry("rescheduled", text, actor, now)],
    };
  });
  return ok(pulse(next, `${a.name} — ${lowerFirst(text)}`, "change", now), id);
}

// ───────────────────────── Lifecycle ─────────────────────────

const statusText: Record<Status, string> = {
  "Pending verification": "Waiting for verification",
  Confirmed: "Appointment confirmed",
  "Awaiting reconfirmation": "Reconfirmation requested",
  "In progress": "Checked in",
  Completed: "Appointment completed",
  Cancelled: "Appointment cancelled",
  "No-show": "Marked as a no-show",
};

export function transitionAppointment(
  state: DemoState,
  id: number,
  to: Status,
  actor: Actor,
  now: number,
  reason?: string,
): Result {
  const a = state.appointments.find((x) => x.id === id);
  if (!a) return fail(state, "Appointment not found.");
  if (!canTransition(a.status, to))
    return fail(
      state,
      `A ${a.status.toLowerCase()} appointment cannot become ${to.toLowerCase()}.`,
    );
  const zonedNow = zoned(now, state.prefs.timezone);
  if (to === "In progress" && a.date > zonedNow.date)
    return fail(state, "Check-in opens on the day of the appointment.");
  if (to === "No-show" && startOf(a) > zonedNow.abs)
    return fail(state, "A no-show can only be recorded after the start time.");
  if (to === "Cancelled" && actor === "customer" && !customerCanChange(a, state.prefs, zonedNow)) {
    return fail(
      state,
      `Online cancellation closes ${state.prefs.cancellation} hours before the appointment. Please contact the business.`,
    );
  }
  if (to === "Confirmed" && a.status === "Awaiting reconfirmation")
    return reconfirmAppointment(state, id, actor, now);
  if (to === "Confirmed" && a.status === "Pending verification")
    return verifyAppointment(state, id, actor, now);
  if (to === "Awaiting reconfirmation") return sendReminder(state, id, now);

  const who =
    actor === "customer" ? `by ${a.name}` : actor === "business" ? "by staff" : "automatically";
  const text =
    to === "Cancelled" ? `Cancelled ${who}${reason ? ` — ${reason}` : ""}` : statusText[to];
  let next = patch(state, id, (x) => ({
    ...x,
    status: to,
    history: [...x.history, entry("status", text, actor, now)],
  }));
  const summary =
    to !== "Cancelled"
      ? `${a.name} — ${lowerFirst(text)}`
      : actor === "customer"
        ? `${a.name} cancelled ${a.service} on ${when(a)}`
        : `${a.name}’s ${a.service} on ${when(a)} was cancelled ${who}${reason ? ` — ${reason}` : ""}`;
  next = pulse(next, summary, to === "Cancelled" ? "recovery" : "change", now);
  if (to === "Cancelled") next = openRecovery(next, id, now);
  return ok(next, id);
}

export function sendReminder(state: DemoState, id: number, now: number): Result {
  const a = state.appointments.find((x) => x.id === id);
  if (!a || (a.status !== "Confirmed" && a.status !== "Awaiting reconfirmation"))
    return fail(state, "Reminders can only be sent for confirmed, upcoming appointments.");
  if (!state.prefs.channels.length)
    return fail(state, "Choose at least one reminder channel in Reconfirmation settings.");
  const channels = state.prefs.channels.join(" and ");
  const next = patch(state, id, (x) => {
    const { reconfirmedAt: _confirmed, ...rest } = x;
    return {
      ...rest,
      status: "Awaiting reconfirmation",
      reminderSentAt: now,
      history: [
        ...x.history,
        entry(
          "reminder",
          `Reminder sent by ${channels} (simulated) asking the customer to reconfirm`,
          "business",
          now,
        ),
      ],
    };
  });
  return ok(
    pulse(
      next,
      `Reminder sent to ${a.name} (simulated) — waiting for their answer`,
      "reminder",
      now,
    ),
    id,
  );
}

/** Only an explicit answer confirms attendance; sending a reminder never does. */
export function reconfirmAppointment(
  state: DemoState,
  id: number,
  actor: Actor,
  now: number,
): Result {
  const a = state.appointments.find((x) => x.id === id);
  if (!a || a.status !== "Awaiting reconfirmation")
    return fail(state, "There is no reconfirmation request waiting for this appointment.");
  const text =
    actor === "customer"
      ? `${a.name} reconfirmed attendance`
      : "Staff recorded the customer’s confirmation (for example by phone)";
  const next = patch(state, id, (x) => ({
    ...x,
    status: "Confirmed",
    reconfirmedAt: now,
    history: [...x.history, entry("reconfirmed", text, actor, now)],
  }));
  return ok(pulse(next, `${a.name} reconfirmed ${a.service} on ${when(a)}`, "reminder", now), id);
}

export function verifyAppointment(state: DemoState, id: number, actor: Actor, now: number): Result {
  const a = state.appointments.find((x) => x.id === id);
  if (!a || a.status !== "Pending verification")
    return fail(state, "This appointment is not waiting for verification.");
  const text =
    actor === "customer"
      ? "Email verified with a demonstration code"
      : "Verified manually by staff";
  const meta = state.customers[a.email];
  const next: DemoState = {
    ...patch(state, id, (x) => ({
      ...x,
      status: "Confirmed",
      history: [...x.history, entry("verification", text, actor, now)],
    })),
    customers: {
      ...state.customers,
      [a.email]: { notes: meta?.notes ?? "", channel: meta?.channel ?? "Email", verifiedAt: now },
    },
  };
  return ok(pulse(next, `${a.name} verified — appointment confirmed`, "booking", now), id);
}

/** Staff can correct an attendance record that was entered wrongly. */
export function correctAttendance(
  state: DemoState,
  id: number,
  to: "Completed" | "No-show",
  now: number,
): Result {
  const a = state.appointments.find((x) => x.id === id);
  if (!a || (a.status !== "Completed" && a.status !== "No-show") || a.status === to)
    return fail(state, "Only finished appointments can have their attendance corrected.");
  const text = `Attendance corrected by staff: ${a.status} → ${to}`;
  const next = patch(state, id, (x) => ({
    ...x,
    status: to,
    history: [...x.history, entry("correction", text, "business", now)],
  }));
  return ok(pulse(next, `${a.name} — ${lowerFirst(text)}`, "trust", now), id);
}

export function saveNotes(state: DemoState, id: number, notes: string, now: number): Result {
  const a = state.appointments.find((x) => x.id === id);
  if (!a) return fail(state, "Appointment not found.");
  if (a.notes === notes.trim()) return ok(state, id);
  return ok(
    patch(state, id, (x) => ({
      ...x,
      notes: notes.trim(),
      history: [...x.history, entry("note", "Internal note updated", "business", now)],
    })),
    id,
  );
}

/** Send every reminder that is due under the configured timing. */
export function runReminders(state: DemoState, now: number): Result {
  const zonedNow = zoned(now, state.prefs.timezone);
  const due = state.appointments.filter((a) => reminderDue(a, state.prefs, zonedNow));
  let next = state;
  for (const a of due) {
    const result = sendReminder(next, a.id, now);
    if (result.error) return fail(state, result.error);
    next = result.state;
  }
  return ok(next, due.length);
}

/** Apply the disclosed release policy to appointments past their deadline and grace period. */
export function runReleasePolicy(state: DemoState, now: number): Result {
  if (!state.prefs.autoRelease || state.prefs.manualReview) return ok(state, 0);
  const zonedNow = zoned(now, state.prefs.timezone);
  const overdue = state.appointments.filter(
    (a) => reconfirmationPhase(a, state.prefs, zonedNow) === "overdue",
  );
  let next = state;
  for (const a of overdue)
    next = transitionAppointment(
      next,
      a.id,
      "Cancelled",
      "system",
      now,
      "released under the reconfirmation policy",
    ).state;
  return ok(next, overdue.length);
}

/** Staff decision after manual review: release an unconfirmed appointment. */
export function releaseAfterReview(state: DemoState, id: number, now: number): Result {
  const a = state.appointments.find((x) => x.id === id);
  if (!a) return fail(state, "Appointment not found.");
  const phase = reconfirmationPhase(a, state.prefs, zoned(now, state.prefs.timezone));
  if (phase !== "grace" && phase !== "overdue")
    return fail(state, "This appointment can be released only after its reconfirmation deadline.");
  return transitionAppointment(
    state,
    id,
    "Cancelled",
    "business",
    now,
    "released after staff review, no reconfirmation received",
  );
}

// ───────────────────────── Slot Rescue ─────────────────────────

const activeOffer = (state: DemoState, slotId: number) =>
  state.offers.find((o) => o.slotId === slotId && o.status === "active");

/** Waiting customers who could take a released slot, longest-waiting first. */
export function eligibleEntries(state: DemoState, slotId: number): WaitlistEntry[] {
  const slot = state.appointments.find((a) => a.id === slotId);
  if (!slot) return [];
  return state.waitlist
    .filter(
      (w) => (!w.service || w.service === slot.service) && (!w.staff || w.staff === slot.staff),
    )
    .filter(
      (w) =>
        w.email !== slot.email &&
        !state.offers.some((o) => o.slotId === slotId && o.entryId === w.id),
    )
    .filter((w) => !state.offers.some((o) => o.entryId === w.id && o.status === "active"))
    .filter(
      (w) => !state.prefs.restricted.includes(w.email) || state.prefs.allowed.includes(w.email),
    )
    .sort((a, b) => a.joinedAt - b.joinedAt);
}

function mark(
  state: DemoState,
  slotId: number,
  recovery: NonNullable<Appointment["recovery"]>,
  text: string,
  now: number,
) {
  return patch(state, slotId, (a) => ({
    ...a,
    recovery,
    history: [...a.history, entry("recovery", text, "system", now)],
  }));
}

/** Called when a slot has nobody left to offer to, or after an offer closes. */
function continueRecovery(state: DemoState, slotId: number, now: number): DemoState {
  const slot = state.appointments.find((a) => a.id === slotId);
  if (!slot || slot.recovery !== "open" || activeOffer(state, slotId)) return state;
  const eligible = eligibleEntries(state, slotId);
  const first = eligible[0];
  if (!first) {
    const next = mark(
      state,
      slotId,
      "returned",
      "No eligible waiting customers — slot returned to ordinary availability",
      now,
    );
    return pulse(
      next,
      `${formatTime(slot.time)} slot on ${formatDate(slot.date, "short")} returned to ordinary availability`,
      "recovery",
      now,
    );
  }
  return state.prefs.recoveryMode === "auto"
    ? offerSlot(state, slotId, first.id, now).state
    : state;
}

function openRecovery(state: DemoState, slotId: number, now: number): DemoState {
  const slot = state.appointments.find((a) => a.id === slotId);
  if (!slot) return state;
  const future = startOf(slot) > zoned(now, state.prefs.timezone).abs;
  if (!future || !state.prefs.waitlistRecovery) {
    return patch(state, slotId, (a) => ({ ...a, recovery: "returned" }));
  }
  const held = mark(state, slotId, "open", "Slot held for the waitlist (Slot Rescue)", now);
  return continueRecovery(held, slotId, now);
}

export function offerSlot(state: DemoState, slotId: number, entryId: number, now: number): Result {
  const slot = state.appointments.find((a) => a.id === slotId);
  if (!slot || slot.status !== "Cancelled" || slot.recovery !== "open")
    return fail(state, "This slot is no longer open for recovery.");
  if (startOf(slot) <= zoned(now, state.prefs.timezone).abs)
    return fail(state, "This slot has already started.");
  if (activeOffer(state, slotId))
    return fail(
      state,
      "This slot already has an active offer. Wait for a reply or for it to expire.",
    );
  const person = eligibleEntries(state, slotId).find((w) => w.id === entryId);
  if (!person) return fail(state, "This customer is not eligible for this slot.");
  const id = state.seq + 1;
  const offer: RecoveryOffer = {
    id,
    slotId,
    entryId,
    customer: person.name,
    email: person.email,
    createdAt: now,
    expiresAt: now + state.prefs.offerMinutes * 60000,
    status: "active",
  };
  const next = mark(
    { ...state, seq: id, offers: [...state.offers, offer] },
    slotId,
    "open",
    `Slot offered to ${person.name} for ${state.prefs.offerMinutes} minutes (simulated)`,
    now,
  );
  return ok(
    pulse(
      next,
      `Slot offer sent to ${person.name} (simulated) — ${formatTime(slot.time)}, ${formatDate(slot.date, "short")}`,
      "recovery",
      now,
    ),
    id,
  );
}

function closeOffer(
  state: DemoState,
  offerId: number,
  status: RecoveryOffer["status"],
  now: number,
  appointmentId?: number,
): DemoState {
  return {
    ...state,
    offers: state.offers.map((o) =>
      o.id === offerId
        ? { ...o, status, resolvedAt: now, ...(appointmentId ? { appointmentId } : {}) }
        : o,
    ),
  };
}

export function respondToOffer(
  state: DemoState,
  offerId: number,
  response: "accepted" | "declined",
  now: number,
): Result {
  const offer = state.offers.find((o) => o.id === offerId);
  const slot = state.appointments.find((a) => a.id === offer?.slotId);
  if (!offer || !slot || offer.status !== "active")
    return fail(state, "This offer is no longer available.");
  if (offer.expiresAt <= now)
    return { state: expireOffers(state, now).state, error: "This offer has expired." };

  if (response === "declined") {
    let next = closeOffer(state, offerId, "declined", now);
    next = mark(next, slot.id, "open", `${offer.customer} declined the offer`, now);
    next = pulse(
      next,
      `${offer.customer} declined the ${formatTime(slot.time)} slot`,
      "recovery",
      now,
    );
    return ok(continueRecovery(next, slot.id, now), offerId);
  }

  // Acceptance creates a new, linked appointment. The cancelled original is kept untouched.
  const id = state.seq + 1;
  const recovered: Appointment = {
    id,
    originalId: slot.id,
    name: offer.customer,
    initials: initialsOf(offer.customer),
    email: offer.email,
    service: slot.service,
    staff: slot.staff,
    date: slot.date,
    time: slot.time,
    duration: slot.duration,
    ...(slot.buffer !== undefined ? { buffer: slot.buffer } : {}),
    ...(slot.startsAt !== undefined ? { startsAt: slot.startsAt } : {}),
    ...(slot.busyUntil !== undefined ? { busyUntil: slot.busyUntil } : {}),
    ...(slot.timezone !== undefined ? { timezone: slot.timezone } : {}),
    status: "Confirmed",
    color: "mint",
    notes: "",
    createdAt: now,
    source: "waitlist",
    history: [
      entry(
        "recovery",
        `Recovered from the waitlist — slot released by ${slot.name}`,
        "customer",
        now,
      ),
    ],
  };
  let next: DemoState = {
    ...state,
    seq: id,
    appointments: [...state.appointments, recovered],
    waitlist: state.waitlist.filter((w) => w.id !== offer.entryId),
  };
  next = closeOffer(next, offerId, "accepted", now, id);
  next = mark(
    next,
    slot.id,
    "recovered",
    `Slot recovered by ${offer.customer} (new appointment #${id})`,
    now,
  );
  return ok(
    pulse(
      next,
      `${offer.customer} accepted — ${formatTime(slot.time)} slot recovered`,
      "recovery",
      now,
    ),
    id,
  );
}

/** Expire offers whose time ran out, and close recovery for slots that have started. */
export function expireOffers(state: DemoState, now: number): Result {
  let next = state;
  const zonedNow = zoned(now, state.prefs.timezone);
  for (const offer of state.offers.filter((o) => o.status === "active" && o.expiresAt <= now)) {
    next = closeOffer(next, offer.id, "expired", now);
    next = mark(
      next,
      offer.slotId,
      "open",
      `Offer to ${offer.customer} expired without a reply`,
      now,
    );
    next = pulse(next, `Offer to ${offer.customer} expired`, "recovery", now);
    next = continueRecovery(next, offer.slotId, now);
  }
  for (const slot of next.appointments.filter(
    (a) => a.recovery === "open" && startOf(a) <= zonedNow.abs,
  ))
    next = returnSlot(next, slot.id, now).state;
  return ok(next);
}

export function returnSlot(state: DemoState, slotId: number, now: number): Result {
  const slot = state.appointments.find((a) => a.id === slotId);
  if (!slot || slot.recovery !== "open") return fail(state, "This slot is not held for recovery.");
  const offer = activeOffer(state, slotId);
  let next = offer ? closeOffer(state, offer.id, "withdrawn", now) : state;
  next = mark(next, slotId, "returned", "Slot returned to ordinary availability", now);
  return ok(
    pulse(
      next,
      `${formatTime(slot.time)} slot on ${formatDate(slot.date, "short")} returned to ordinary availability`,
      "recovery",
      now,
    ),
    slotId,
  );
}

export function joinWaitlist(
  state: DemoState,
  input: { name: string; email: string; service: string; staff: string },
  now: number,
): Result {
  const name = input.name.trim();
  const email = input.email.trim().toLowerCase();
  if (!name || !EMAIL.test(email)) return fail(state, "Enter a name and a valid email address.");
  if (state.waitlist.some((w) => w.email === email && w.service === input.service))
    return fail(state, "This customer is already waiting for that service.");
  const id = state.seq + 1;
  const next: DemoState = {
    ...state,
    seq: id,
    waitlist: [
      ...state.waitlist,
      { id, name, email, service: input.service, staff: input.staff, joinedAt: now },
    ],
  };
  return ok(
    pulse(
      next,
      `${name} joined the waitlist${input.service ? ` for ${input.service}` : ""}`,
      "recovery",
      now,
    ),
    id,
  );
}

export function leaveWaitlist(state: DemoState, entryId: number, now: number): Result {
  const person = state.waitlist.find((w) => w.id === entryId);
  if (!person) return fail(state, "Waitlist entry not found.");
  if (state.offers.some((o) => o.entryId === entryId && o.status === "active"))
    return fail(state, "This customer has an active offer. Resolve it first.");
  return ok(
    pulse(
      { ...state, waitlist: state.waitlist.filter((w) => w.id !== entryId) },
      `${person.name} removed from the waitlist`,
      "recovery",
      now,
    ),
  );
}

// ───────────────────────── Configuration ─────────────────────────

export function saveService(
  state: DemoState,
  draft: Service,
  original: string | null,
  now: number,
): Result {
  const name = draft.name.trim();
  if (!name) return fail(state, "Give the service a name.");
  if (
    state.services.some((s) => s.name.toLowerCase() === name.toLowerCase() && s.name !== original)
  )
    return fail(state, "Another service already uses this name.");
  if (!(draft.duration >= 5 && draft.duration <= 480))
    return fail(state, "Duration must be between 5 and 480 minutes.");
  if (!(draft.buffer >= 0 && draft.buffer <= 120))
    return fail(state, "Buffer must be between 0 and 120 minutes.");
  if (!(draft.price >= 0) || !(draft.capacity >= 1))
    return fail(state, "Price cannot be negative and capacity must be at least 1.");
  if (draft.staff && !draft.staff.length) return fail(state, "Assign at least one specialist.");
  const service = { ...draft, name };
  const rename = (value: string) => (original && value === original ? name : value);
  const next: DemoState = {
    ...state,
    services: original
      ? state.services.map((s) => (s.name === original ? service : s))
      : [...state.services, service],
    // Existing bookings follow a rename; their booked duration never changes retroactively.
    appointments: state.appointments.map((a) =>
      a.service === original ? { ...a, service: name } : a,
    ),
    waitlist: state.waitlist.map((w) => ({ ...w, service: rename(w.service) })),
    prefs: { ...state.prefs, serviceOrder: state.prefs.serviceOrder.map(rename) },
  };
  return ok(pulse(next, `Service “${name}” ${original ? "updated" : "created"}`, "config", now));
}

export function duplicateService(state: DemoState, name: string, now: number): Result {
  const source = state.services.find((s) => s.name === name);
  if (!source) return fail(state, "Service not found.");
  let copy = `${name} (copy)`;
  for (let n = 2; state.services.some((s) => s.name === copy); n++) copy = `${name} (copy ${n})`;
  return ok(
    pulse(
      { ...state, services: [...state.services, { ...source, name: copy, enabled: false }] },
      `Service “${copy}” created as a disabled copy`,
      "config",
      now,
    ),
  );
}

export function setServiceEnabled(
  state: DemoState,
  name: string,
  enabled: boolean,
  now: number,
): Result {
  const next = {
    ...state,
    services: state.services.map((s) => (s.name === name ? { ...s, enabled } : s)),
  };
  return ok(
    pulse(next, `Service “${name}” ${enabled ? "enabled" : "disabled"} for booking`, "config", now),
  );
}

/** Removing a service never touches appointments already booked for it. */
export function removeService(state: DemoState, name: string, now: number): Result {
  const next: DemoState = {
    ...state,
    services: state.services.filter((s) => s.name !== name),
    waitlist: state.waitlist.map((w) => (w.service === name ? { ...w, service: "" } : w)),
    prefs: { ...state.prefs, serviceOrder: state.prefs.serviceOrder.filter((s) => s !== name) },
  };
  return ok(
    pulse(next, `Service “${name}” removed — existing appointments are kept`, "config", now),
  );
}

export function saveStaff(
  state: DemoState,
  draft: Staff,
  original: string | null,
  now: number,
): Result {
  const name = draft.name.trim();
  if (!name) return fail(state, "Enter the team member’s name.");
  if (state.staff.some((m) => m.name.toLowerCase() === name.toLowerCase() && m.name !== original))
    return fail(state, "Another team member already has this name.");
  const member = { ...draft, name };
  const rename = (value: string) => (original && value === original ? name : value);
  const next: DemoState = {
    ...state,
    owner: rename(state.owner),
    staff: original
      ? state.staff.map((m) => (m.name === original ? member : m))
      : [...state.staff, member],
    appointments: state.appointments.map((a) => (a.staff === original ? { ...a, staff: name } : a)),
    services: state.services.map((s) => (s.staff ? { ...s, staff: s.staff.map(rename) } : s)),
    waitlist: state.waitlist.map((w) => ({ ...w, staff: rename(w.staff) })),
  };
  return ok(pulse(next, `${name} ${original ? "updated" : "added to the team"}`, "config", now));
}

export function removeStaff(state: DemoState, name: string, now: number): Result {
  if (state.staff.length <= 1) return fail(state, "A workspace needs at least one team member.");
  const upcoming = state.appointments.filter(
    (a) => a.staff === name && isUpcoming(a.status),
  ).length;
  if (upcoming)
    return fail(
      state,
      `${name} still has ${upcoming} upcoming appointment${upcoming === 1 ? "" : "s"}. Reschedule or cancel them first, or mark ${name} inactive.`,
    );
  const next: DemoState = {
    ...state,
    staff: state.staff.filter((m) => m.name !== name),
    services: state.services.map((s) =>
      s.staff ? { ...s, staff: s.staff.filter((n) => n !== name) } : s,
    ),
    waitlist: state.waitlist.map((w) => (w.staff === name ? { ...w, staff: "" } : w)),
  };
  return ok(pulse(next, `${name} removed from the team`, "config", now));
}

export function updatePreferences(
  state: DemoState,
  change: Partial<Preferences>,
  now: number,
  summary?: string,
): Result {
  const prefs = { ...state.prefs, ...change };
  if (
    prefs.address.length > 500 ||
    prefs.contact.length > 320 ||
    prefs.phone.length > 50 ||
    prefs.welcome.length > 1000
  )
    return fail(state, "Please shorten the workspace details.");
  for (const hours of Object.values(prefs.weekly)) {
    if (hours.enabled && hours.start >= hours.end)
      return fail(state, "Opening time must be before closing time.");
  }
  const next = { ...state, prefs };
  return ok(summary ? pulse(next, summary, "config", now) : next);
}

export function updateBusiness(
  state: DemoState,
  change: Partial<Pick<DemoState, "business" | "industry" | "owner">>,
): Result {
  if (Object.values(change).some((value) => typeof value !== "string" || value.length > 200))
    return fail(state, "Workspace names and descriptions must be 200 characters or fewer.");
  return ok({ ...state, ...change });
}

// ───────────────────────── Customers & trust ─────────────────────────

export function updateCustomer(
  state: DemoState,
  email: string,
  change: Partial<CustomerMeta>,
): Result {
  const meta = state.customers[email] ?? { notes: "", channel: "Email" };
  return ok({ ...state, customers: { ...state.customers, [email]: { ...meta, ...change } } });
}

/** Staff correction of a customer's contact record across all of their appointments. */
export function correctCustomer(
  state: DemoState,
  email: string,
  change: { name: string; email: string; phone: string },
  now: number,
): Result {
  const name = change.name.trim();
  const nextEmail = change.email.trim().toLowerCase();
  if (!name || !EMAIL.test(nextEmail))
    return fail(state, "Enter a name and a valid email address.");
  if (nextEmail !== email && state.appointments.some((a) => a.email === nextEmail))
    return fail(state, "Another customer already uses this email.");
  const swap = (list: string[]) => list.map((e) => (e === email ? nextEmail : e));
  const { [email]: meta, ...others } = state.customers;
  const next: DemoState = {
    ...state,
    appointments: state.appointments.map((a) => {
      if (a.email !== email) return a;
      const { phone: _phone, ...rest } = a;
      return {
        ...rest,
        name,
        initials: initialsOf(name),
        email: nextEmail,
        ...(change.phone.trim() ? { phone: change.phone.trim() } : {}),
      };
    }),
    waitlist: state.waitlist.map((w) => (w.email === email ? { ...w, name, email: nextEmail } : w)),
    customers: meta ? { ...others, [nextEmail]: meta } : others,
    prefs: {
      ...state.prefs,
      restricted: swap(state.prefs.restricted),
      allowed: swap(state.prefs.allowed),
    },
  };
  return ok(pulse(next, `Staff corrected the contact record for ${name}`, "trust", now));
}

export function setRestriction(
  state: DemoState,
  email: string,
  list: "restricted" | "allowed",
  on: boolean,
  now: number,
): Result {
  const key = email.trim().toLowerCase();
  if (!EMAIL.test(key)) return fail(state, "Enter a valid email address.");
  const current = state.prefs[list].filter((e) => e !== key);
  const next = { ...state, prefs: { ...state.prefs, [list]: on ? [...current, key] : current } };
  const label = list === "restricted" ? "online booking restriction" : "booking limit exception";
  return ok(
    pulse(next, `Staff ${on ? "added" : "removed"} a manual ${label} for ${key}`, "trust", now),
  );
}

export function reviewFlag(
  state: DemoState,
  flagId: string,
  decision: "dismissed" | "restricted" | null,
  now: number,
  label = "",
): Result {
  const { [flagId]: _old, ...rest } = state.reviewedFlags;
  const next = { ...state, reviewedFlags: decision ? { ...rest, [flagId]: decision } : rest };
  return ok(
    pulse(
      next,
      decision
        ? `Staff reviewed flagged activity${label ? ` for ${label}` : ""}: ${decision === "dismissed" ? "no action needed" : "restriction applied"}`
        : "Staff reopened a reviewed flag",
      "trust",
      now,
    ),
  );
}

// ───────────────────────── Onboarding ─────────────────────────

export type OnboardingAnswers = {
  business: string;
  industry: string;
  owner: string;
  timezone: string;
  address: string;
  service: Pick<Service, "name" | "duration" | "price" | "location" | "buffer" | "description">;
  weekly: Preferences["weekly"];
  cancellation: number;
  notice: number;
  reminder: number;
  deadline: number;
  verification: boolean;
  accent: string;
  welcome: string;
};

/** Start a fresh workspace from the onboarding answers. */
export function completeOnboarding(
  state: DemoState,
  answers: OnboardingAnswers,
  now: number,
): Result {
  if (
    answers.business.length > 200 ||
    answers.owner.length > 200 ||
    answers.industry.length > 200 ||
    answers.address.length > 500 ||
    answers.welcome.length > 1000 ||
    answers.service.name.length > 200
  )
    return fail(state, "Please shorten your business details.");
  if (!answers.business.trim() || !answers.owner.trim())
    return fail(state, "Enter your business name and your own name.");
  if (!answers.service.name.trim() || answers.service.duration < 5)
    return fail(state, "Add a first service with a duration of at least 5 minutes.");
  if (!Object.values(answers.weekly).some((d) => d.enabled))
    return fail(state, "Open at least one day of the week.");
  if (Object.values(answers.weekly).some((d) => d.enabled && d.start >= d.end))
    return fail(state, "Opening time must be before closing time.");
  const owner = answers.owner.trim();
  const fresh: DemoState = {
    ...state,
    business: answers.business.trim(),
    industry: answers.industry,
    owner,
    onboarded: true,
    services: [
      {
        ...answers.service,
        name: answers.service.name.trim(),
        capacity: 1,
        enabled: true,
        staff: [owner],
      },
    ],
    staff: [
      { name: owner, role: "Owner", color: "lavender", active: true, daysOff: [], timeOff: [] },
    ],
    appointments: [],
    waitlist: [],
    offers: [],
    events: [],
    customers: {},
    reviewedFlags: {},
    activeCustomerId: null,
    prefs: {
      ...state.prefs,
      timezone: answers.timezone,
      address: answers.address.trim(),
      contact: "",
      phone: "",
      weekly: answers.weekly,
      cancellation: answers.cancellation,
      notice: answers.notice,
      reminder: answers.reminder,
      deadline: answers.deadline,
      verification: answers.verification,
      accent: answers.accent,
      welcome: answers.welcome.trim(),
      holidays: [],
      restricted: [],
      allowed: [],
      serviceOrder: [],
    },
  };
  return ok(
    pulse(fresh, `${fresh.business} workspace created. Your booking page is ready.`, "config", now),
  );
}
