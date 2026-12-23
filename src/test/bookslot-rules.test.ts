import { describe, expect, it } from "vitest";
import {
  availableTimes,
  bookAppointment,
  canTransition,
  completeOnboarding,
  customerDirectory,
  customerCanChange,
  effectiveReconfirmationPolicy,
  eligibleEntries,
  expireOffers,
  hasConflict,
  monthCells,
  offerSlot,
  reconfirmAppointment,
  recoveryStats,
  removeStaff,
  rescheduleAppointment,
  respondToOffer,
  saveService,
  saveStaff,
  seedState,
  sendReminder,
  setServiceEnabled,
  shiftDate,
  shiftMonth,
  simulatePolicy,
  slotsFor,
  transitionAppointment,
  updatePreferences,
  weekDays,
  weekday,
  zoned,
  defaultPreferences,
  initialServices,
  isServiceReconfirmationPolicy,
  policyFromReconfirmationSnapshot,
  reconfirmationPhase,
  reminderDue,
  type Appointment,
  type DemoState,
} from "@/lib/bookslot";

// Wednesday 10 June 2026, 08:00 in Paris.
const NOW = Date.UTC(2026, 5, 10, 6, 0);
it("customer cancellation cutoff uses elapsed instants through both daylight-saving transitions", () => {
  const state = seedState(zoned(NOW, "Europe/Paris"), NOW);
  const base = { ...state.appointments[0]!, status: "Confirmed" as const };
  const prefs = { ...state.prefs, cancellation: 2 };
  const spring = {
    ...base,
    date: "2026-03-29",
    time: "03:30",
    startsAt: Date.parse("2026-03-29T01:30:00Z"),
  };
  expect(
    customerCanChange(spring, prefs, zoned(Date.parse("2026-03-29T00:30:00Z"), "Europe/Paris")),
  ).toBe(false);
  const autumn = {
    ...base,
    date: "2026-10-25",
    time: "03:30",
    startsAt: Date.parse("2026-10-25T02:30:00Z"),
  };
  expect(
    customerCanChange(autumn, prefs, zoned(Date.parse("2026-10-25T00:30:00Z"), "Europe/Paris")),
  ).toBe(true);
  expect(
    customerCanChange(autumn, prefs, zoned(Date.parse("2026-10-25T00:30:00.001Z"), "Europe/Paris")),
  ).toBe(false);
});
const TODAY = "2026-06-10";
const fresh = () => seedState(zoned(NOW, "Europe/Paris"), NOW);
const must = (result: { state: DemoState; error?: string }) => {
  expect(result.error).toBeUndefined();
  return result.state;
};
const times = (state: DemoState, service: string, date: string, staffName = "") => {
  const svc = state.services.find((s) => s.name === service);
  if (!svc) throw new Error("service missing");
  return availableTimes({
    appointments: state.appointments,
    services: state.services,
    staff: state.staff,
    prefs: state.prefs,
    service: svc,
    date,
    staffName,
    now: zoned(NOW, state.prefs.timezone),
  });
};
const find = (state: DemoState, id: number) => {
  const a = state.appointments.find((x) => x.id === id);
  if (!a) throw new Error(`appointment ${id} missing`);
  return a;
};
const book = (
  over: Partial<Parameters<typeof bookAppointment>[1]> = {},
  state: DemoState = fresh(),
) =>
  bookAppointment(
    state,
    {
      name: "Test Person",
      email: "test@example.com",
      service: "Signature haircut",
      staff: "Alex Morgan",
      date: shiftDate(TODAY, 13),
      time: "10:00",
      source: "customer",
      verified: true,
      ...over,
    },
    NOW,
  );

describe("dates and calendar boundaries", () => {
  it("does not expose DST gaps or underestimate elapsed booking notice", () => {
    const state = fresh();
    const service = { ...state.services[0]!, duration: 30, buffer: 0 };
    const slots = slotsFor({
      appointments: [],
      services: [service],
      service,
      staff: state.staff,
      staffName: "",
      date: "2026-03-29",
      prefs: {
        ...state.prefs,
        timezone: "Europe/Paris",
        notice: 2,
        weekly: { ...state.prefs.weekly, "0": { enabled: true, start: "01:00", end: "06:00" } },
      },
      now: zoned(Date.UTC(2026, 2, 29, 0, 30), "Europe/Paris"),
    });
    expect(slots.some((slot) => slot.time === "02:30" || slot.time === "03:30")).toBe(false);
  });
  it("reads the business clock in its own time zone", () => {
    expect(zoned(NOW, "Europe/Paris")).toMatchObject({ date: TODAY, minutes: 480 });
    expect(zoned(Date.UTC(2026, 11, 31, 23, 30), "Europe/Paris").date).toBe("2027-01-01");
  });
  it("crosses month and year boundaries", () => {
    expect(shiftDate("2026-12-31", 1)).toBe("2027-01-01");
    expect(shiftDate("2028-03-01", -1)).toBe("2028-02-29");
    expect(shiftMonth("2027-01-31", 1)).toBe("2027-02-01");
    expect(shiftMonth("2026-12-18", 1)).toBe("2027-01-01");
    expect(shiftMonth("2027-01-05", -1)).toBe("2026-12-01");
  });
  it("aligns month grids and weeks to Monday", () => {
    const cells = monthCells("2026-12-18");
    expect(cells).toHaveLength(42);
    expect(weekday(cells[0] ?? "")).toBe(1);
    expect(cells).toContain("2026-12-01");
    expect(cells).toContain("2026-12-31");
    expect(weekDays("2026-12-31")).toEqual([
      "2026-12-28",
      "2026-12-29",
      "2026-12-30",
      "2026-12-31",
      "2027-01-01",
      "2027-01-02",
      "2027-01-03",
    ]);
  });
});

describe("scheduling conflicts and buffers", () => {
  const base = {
    id: 1,
    date: TODAY,
    time: "09:00",
    duration: 45,
    staff: "Alex Morgan",
    service: "Signature haircut",
    status: "Confirmed",
  } as Appointment;
  const candidate = (
    time: string,
    staff = "Alex Morgan",
    service = "Color consultation",
    duration = 30,
  ) => ({ date: TODAY, time, duration, staff, service });

  it("blocks overlapping bookings for the same specialist only", () => {
    expect(hasConflict([base], candidate("09:30"), initialServices)).toBe(true);
    expect(hasConflict([base], candidate("09:30", "Jamie Lee"), initialServices)).toBe(false);
    expect(
      hasConflict([{ ...base, status: "Cancelled" }], candidate("09:30"), initialServices),
    ).toBe(false);
  });
  it("protects the buffer after an appointment and before the next one", () => {
    // Haircut ends 09:45 with a 10 minute buffer.
    expect(hasConflict([base], candidate("09:50"), initialServices)).toBe(true);
    expect(hasConflict([base], candidate("09:55"), initialServices)).toBe(false);
    // A 30 minute consultation with a 5 minute buffer must be clear by 09:00.
    expect(hasConflict([base], candidate("08:30"), initialServices)).toBe(true);
    expect(hasConflict([base], candidate("08:25"), initialServices)).toBe(false);
  });
  it("keeps a cancelled slot held while it is open for recovery", () => {
    expect(
      hasConflict(
        [{ ...base, status: "Cancelled", recovery: "open" }],
        candidate("09:15"),
        initialServices,
      ),
    ).toBe(true);
    expect(
      hasConflict(
        [{ ...base, status: "Cancelled", recovery: "returned" }],
        candidate("09:15"),
        initialServices,
      ),
    ).toBe(false);
  });
  it("lets group services share one session up to capacity", () => {
    const services = initialServices.map((s) =>
      s.name === "Signature haircut" ? { ...s, capacity: 2 } : s,
    );
    const again = candidate("09:00", "Alex Morgan", "Signature haircut", 45);
    expect(hasConflict([base], again, services)).toBe(false);
    expect(hasConflict([base, { ...base, id: 2 }], again, services)).toBe(true);
  });
  it("respects working hours, holidays, notice and the advance window", () => {
    const state = fresh();
    expect(times(state, "Signature haircut", "2026-06-14")).toEqual([]); // Sunday, closed
    expect(times(state, "Signature haircut", shiftDate(TODAY, 61))).toEqual([]);
    expect(times(state, "Signature haircut", shiftDate(TODAY, -1))).toEqual([]);
    // 08:00 now with a 2 hour notice: nothing before 10:00 today.
    expect(times(state, "Signature haircut", TODAY).every((t) => t >= "10:00")).toBe(true);
    const day = shiftDate(TODAY, 13);
    expect(times(state, "Signature haircut", day)[0]).toBe("09:00");
    expect(times(state, "Signature haircut", day).at(-1)).toBe("17:00");
    const holiday = must(updatePreferences(state, { holidays: [day] }, NOW));
    expect(times(holiday, "Signature haircut", day)).toEqual([]);
  });
});

describe("appointment lifecycle", () => {
  it("inherits, overrides or disables reconfirmation per service with safe release timing", () => {
    expect(effectiveReconfirmationPolicy(defaultPreferences)).toMatchObject({
      enabled: true,
      reminder: defaultPreferences.reminder,
      deadline: defaultPreferences.deadline,
      channels: defaultPreferences.channels,
    });
    const override = {
      enabled: true,
      reminder: 48,
      deadline: 4,
      grace: 20,
      autoRelease: true,
      manualReview: false,
      channels: ["Email"],
    };
    expect(isServiceReconfirmationPolicy(override)).toBe(true);
    expect(effectiveReconfirmationPolicy(defaultPreferences, override)).toEqual(override);
    expect(
      effectiveReconfirmationPolicy(defaultPreferences, { ...override, enabled: false }),
    ).toMatchObject({ enabled: false, autoRelease: false, manualReview: true, channels: [] });
    expect(isServiceReconfirmationPolicy({ ...override, grace: 240 })).toBe(false);
    expect(isServiceReconfirmationPolicy({ ...override, channels: [] })).toBe(false);
  });
  it("uses immutable appointment policy and elapsed instants across the Paris spring DST change", () => {
    const policy = policyFromReconfirmationSnapshot({
      policyVersion: 1,
      policyEnabled: true,
      reminderHours: 48,
      deadlineHours: 4,
      graceMinutes: 20,
      autoRelease: true,
      manualReview: false,
      channels: ["Email"],
      timezone: "Europe/Paris",
    });
    expect(policy).toMatchObject({ reminder: 48, deadline: 4, grace: 20 });
    if (!policy) throw new Error("reconfirmation snapshot was not parsed");
    const start = Date.parse("2027-03-28T01:30:00Z");
    const appointment = {
      ...fresh().appointments[0]!,
      date: "2027-03-28",
      time: "03:30",
      startsAt: start,
      status: "Confirmed" as const,
      reconfirmationPolicy: policy,
    };
    expect(
      reminderDue(
        appointment,
        { ...defaultPreferences, reminder: 24, channels: ["SMS"] },
        zoned(start - 48 * 60 * 60000, "Europe/Paris"),
      ),
    ).toBe(true);
    const waiting = { ...appointment, status: "Awaiting reconfirmation" as const };
    expect(
      reconfirmationPhase(
        waiting,
        defaultPreferences,
        zoned(start - 4 * 60 * 60000, "Europe/Paris"),
      ),
    ).toBe("grace");
    expect(
      reconfirmationPhase(
        waiting,
        defaultPreferences,
        zoned(start - 4 * 60 * 60000 + 20 * 60000, "Europe/Paris"),
      ),
    ).toBe("overdue");
  });
  it("rejects impossible transitions", () => {
    expect(canTransition("Completed", "Confirmed")).toBe(false);
    expect(canTransition("Cancelled", "Confirmed")).toBe(false);
    expect(canTransition("Confirmed", "Completed")).toBe(false);
    const state = fresh();
    const done = state.appointments.find((a) => a.status === "Completed");
    expect(reconfirmAppointment(state, done?.id ?? 0, "customer", NOW).error).toBeTruthy();
    expect(
      transitionAppointment(state, done?.id ?? 0, "Cancelled", "business", NOW).error,
    ).toBeTruthy();
  });
  it("does not confirm an appointment just because a reminder was sent", () => {
    const booked = must(book());
    const id = booked.activeCustomerId ?? 0;
    const reminded = must(sendReminder(booked, id, NOW));
    expect(find(reminded, id).status).toBe("Awaiting reconfirmation");
    const confirmed = must(reconfirmAppointment(reminded, id, "customer", NOW));
    expect(find(confirmed, id).status).toBe("Confirmed");
    expect(find(confirmed, id).history.map((h) => h.kind)).toEqual([
      "created",
      "verification",
      "reminder",
      "reconfirmed",
    ]);
  });
  it("only allows check-in on the day and no-shows after the start", () => {
    const booked = must(book());
    const id = booked.activeCustomerId ?? 0;
    expect(transitionAppointment(booked, id, "In progress", "business", NOW).error).toMatch(
      /day of the appointment/,
    );
    expect(transitionAppointment(booked, id, "No-show", "business", NOW).error).toMatch(
      /after the start/,
    );
  });
});

describe("journey A — customer booking", () => {
  it("shows a new booking everywhere and rejects the same slot twice", () => {
    const state = must(book());
    const id = state.activeCustomerId ?? 0;
    expect(find(state, id)).toMatchObject({
      status: "Confirmed",
      staff: "Alex Morgan",
      duration: 45,
      source: "customer",
    });
    expect(
      customerDirectory(state).find((c) => c.email === "test@example.com")?.upcoming,
    ).toHaveLength(1);
    expect(state.events[0]?.text).toContain("Test Person booked Signature haircut");
    expect(times(state, "Signature haircut", shiftDate(TODAY, 13), "Alex Morgan")).not.toContain(
      "10:00",
    );
    expect(book({ email: "other@example.com" }).error).toBeUndefined();
    expect(
      bookAppointment(
        state,
        {
          name: "Other",
          email: "other@example.com",
          service: "Signature haircut",
          staff: "Alex Morgan",
          date: shiftDate(TODAY, 13),
          time: "10:00",
          source: "customer",
          verified: true,
        },
        NOW,
      ).error,
    ).toMatch(/no longer available/);
  });
  it("validates details, disabled services, restrictions and limits", () => {
    const state = fresh();
    expect(book({ email: "nope" }).error).toMatch(/valid email/);
    expect(
      bookAppointment(
        must(setServiceEnabled(state, "Signature haircut", false, NOW)),
        {
          name: "A B",
          email: "a@b.co",
          service: "Signature haircut",
          staff: "",
          date: shiftDate(TODAY, 13),
          time: "10:00",
          source: "customer",
          verified: true,
        },
        NOW,
      ).error,
    ).toMatch(/not available/);
    const restricted = must(updatePreferences(state, { restricted: ["test@example.com"] }, NOW));
    expect(
      bookAppointment(
        restricted,
        {
          name: "T P",
          email: "test@example.com",
          service: "Signature haircut",
          staff: "",
          date: shiftDate(TODAY, 13),
          time: "10:00",
          source: "customer",
          verified: true,
        },
        NOW,
      ).error,
    ).toMatch(/paused/);
    const limited = must(updatePreferences(state, { maxBookings: 1 }, NOW));
    const first = must(
      bookAppointment(
        limited,
        {
          name: "T P",
          email: "test@example.com",
          service: "Signature haircut",
          staff: "",
          date: shiftDate(TODAY, 13),
          time: "10:00",
          source: "customer",
          verified: true,
        },
        NOW,
      ),
    );
    expect(
      bookAppointment(
        first,
        {
          name: "T P",
          email: "test@example.com",
          service: "Color consultation",
          staff: "",
          date: shiftDate(TODAY, 14),
          time: "10:00",
          source: "customer",
          verified: true,
        },
        NOW,
      ).error,
    ).toMatch(/limit/);
  });
  it("holds unverified bookings as pending verification", () => {
    const state = must(book({ verified: false }));
    expect(find(state, state.activeCustomerId ?? 0).status).toBe("Pending verification");
  });
});

describe("journey B — customer changes", () => {
  it("reschedules and cancels within the policy, and blocks late changes", () => {
    const booked = must(book());
    const id = booked.activeCustomerId ?? 0;
    const moved = must(
      rescheduleAppointment(booked, id, shiftDate(TODAY, 14), "14:00", "customer", NOW),
    );
    expect(find(moved, id)).toMatchObject({
      date: shiftDate(TODAY, 14),
      time: "14:00",
      status: "Confirmed",
    });
    expect(times(moved, "Signature haircut", shiftDate(TODAY, 13), "Alex Morgan")).toContain(
      "10:00",
    );
    const cancelled = must(transitionAppointment(moved, id, "Cancelled", "customer", NOW));
    expect(find(cancelled, id).status).toBe("Cancelled");
    expect(find(cancelled, id).history.at(-2)?.text).toMatch(/Cancelled by Test Person/);
    // A later appointment today is inside the 24 hour cancellation notice.
    const tomorrow = booked.appointments.find((a) => a.date === TODAY && a.status === "Confirmed");
    expect(
      transitionAppointment(booked, tomorrow?.id ?? 0, "Cancelled", "customer", NOW).error,
    ).toMatch(/closes 24 hours/);
    expect(
      transitionAppointment(booked, tomorrow?.id ?? 0, "Cancelled", "business", NOW).error,
    ).toBeUndefined();
  });
});

describe("journeys C and D — Slot Rescue", () => {
  const cancelled = () => {
    const booked = must(book());
    const id = booked.activeCustomerId ?? 0;
    return { state: must(transitionAppointment(booked, id, "Cancelled", "customer", NOW)), id };
  };

  it("holds the slot, offers it and creates a new linked appointment on acceptance", () => {
    const { state, id } = cancelled();
    expect(find(state, id).recovery).toBe("open");
    expect(times(state, "Signature haircut", shiftDate(TODAY, 13), "Alex Morgan")).not.toContain(
      "10:00",
    );
    const eligible = eligibleEntries(state, id);
    expect(eligible.map((w) => w.name)).toEqual(["Mia Chen", "Sophie Moore", "Jordan Davis"]);
    const offered = must(offerSlot(state, id, eligible[0]?.id ?? 0, NOW));
    // The active offer stays with its recipient: nobody else can be offered meanwhile.
    expect(offerSlot(offered, id, eligible[1]?.id ?? 0, NOW).error).toMatch(/active offer/);
    const offer = offered.offers.at(-1);
    const before = find(offered, id).history.length;
    const accepted = respondToOffer(offered, offer?.id ?? 0, "accepted", NOW + 60000);
    const after = must(accepted);
    const original = find(after, id);
    const recovered = find(after, accepted.id ?? 0);
    expect(original.status).toBe("Cancelled");
    expect(original.recovery).toBe("recovered");
    expect(original.history.length).toBe(before + 1);
    expect(original.history[0]?.text).toContain("Booked online by Test Person");
    expect(recovered).toMatchObject({
      originalId: id,
      name: "Mia Chen",
      status: "Confirmed",
      date: original.date,
      time: original.time,
      staff: original.staff,
    });
    expect(after.waitlist.some((w) => w.name === "Mia Chen")).toBe(false);
    expect(recoveryStats(after).recovered).toBe(1);
    expect(respondToOffer(after, offer?.id ?? 0, "accepted", NOW + 120000).error).toBeTruthy();
  });

  it("moves to the next eligible customer after a decline or an expiry, then returns the slot", () => {
    const { state, id } = cancelled();
    const [mia, sophie, jordan] = eligibleEntries(state, id);
    let next = must(offerSlot(state, id, mia?.id ?? 0, NOW));
    next = must(respondToOffer(next, next.offers.at(-1)?.id ?? 0, "declined", NOW + 1000));
    expect(eligibleEntries(next, id).map((w) => w.name)).toEqual(["Sophie Moore", "Jordan Davis"]);
    next = must(offerSlot(next, id, sophie?.id ?? 0, NOW + 2000));
    // Too late: the offer has run out.
    const late = respondToOffer(next, next.offers.at(-1)?.id ?? 0, "accepted", NOW + 16 * 60000);
    expect(late.error).toMatch(/expired/);
    next = must(expireOffers(next, NOW + 16 * 60000));
    expect(next.offers.map((o) => o.status)).toEqual(["declined", "expired"]);
    expect(find(next, id).recovery).toBe("open");
    next = must(offerSlot(next, id, jordan?.id ?? 0, NOW + 17 * 60000));
    next = must(respondToOffer(next, next.offers.at(-1)?.id ?? 0, "declined", NOW + 18 * 60000));
    // Nobody left: the slot goes back to ordinary availability.
    expect(find(next, id).recovery).toBe("returned");
    expect(times(next, "Signature haircut", shiftDate(TODAY, 13), "Alex Morgan")).toContain(
      "10:00",
    );
    expect(next.appointments.filter((a) => a.originalId === id)).toHaveLength(0);
  });

  it("offers automatically when the business chooses automatic recovery", () => {
    const auto = must(updatePreferences(must(book()), { recoveryMode: "auto" }, NOW));
    const id = auto.activeCustomerId ?? 0;
    const state = must(transitionAppointment(auto, id, "Cancelled", "customer", NOW));
    expect(state.offers.at(-1)).toMatchObject({
      slotId: id,
      customer: "Mia Chen",
      status: "active",
    });
  });
});

describe("journey E — configuration changes reach the booking page", () => {
  const day = shiftDate(TODAY, 13);
  it("applies buffers, staff availability and service settings", () => {
    const booked = must(book());
    expect(times(booked, "Color consultation", day, "Alex Morgan")).toEqual([]); // not assigned to Alex
    const longBuffer = must(
      saveService(
        booked,
        { ...(booked.services[0] ?? initialServices[0]!), buffer: 60 },
        "Signature haircut",
        NOW,
      ),
    );
    // The master specification preserves the buffer already booked; new defaults affect new bookings.
    expect(times(booked, "Signature haircut", day, "Alex Morgan")).toContain("11:00");
    expect(times(longBuffer, "Signature haircut", day, "Alex Morgan")).toContain("11:30");
    const original = find(booked, booked.activeCustomerId!);
    expect(find(longBuffer, original.id).buffer).toBe(original.buffer);
    expect(find(longBuffer, original.id).busyUntil).toBe(original.busyUntil);
    const updated = must(
      bookAppointment(
        longBuffer,
        {
          name: "Buffer policy",
          email: "buffer@example.test",
          service: "Signature haircut",
          staff: "Alex Morgan",
          date: day,
          time: "11:30",
          source: "business",
          verified: true,
        },
        NOW,
      ),
    );
    const latest = updated.appointments.at(-1)!;
    expect(latest.buffer).toBe(60);
    expect(latest.busyUntil! - latest.startsAt!).toBe((45 + 60) * 60000);
    expect(times(updated, "Signature haircut", day, "Alex Morgan")).not.toContain("13:00");
    const alex = booked.staff[0];
    const off = must(saveStaff(booked, { ...alex!, daysOff: [weekday(day)] }, "Alex Morgan", NOW));
    expect(times(off, "Signature haircut", day, "Alex Morgan")).toEqual([]);
    expect(
      slotsFor({
        appointments: off.appointments,
        services: off.services,
        staff: off.staff,
        prefs: off.prefs,
        service: off.services[0]!,
        date: day,
        staffName: "",
        now: zoned(NOW, "Europe/Paris"),
      }).every((s) => s.staff.join() === "Jamie Lee"),
    ).toBe(true);
  });
  it("keeps booked appointments safe when services and staff change", () => {
    const booked = must(book());
    const id = booked.activeCustomerId ?? 0;
    const renamed = must(
      saveService(
        booked,
        { ...booked.services[0]!, name: "Classic cut", duration: 60 },
        "Signature haircut",
        NOW,
      ),
    );
    expect(find(renamed, id)).toMatchObject({ service: "Classic cut", duration: 45 });
    expect(removeStaff(booked, "Alex Morgan", NOW).error).toMatch(/upcoming appointment/);
  });
});

describe("journey F — onboarding", () => {
  it("creates a fresh workspace that the booking page uses", () => {
    const state = must(
      completeOnboarding(
        fresh(),
        {
          business: "North Physio",
          industry: "Health",
          owner: "Sam Rivera",
          timezone: "Europe/London",
          address: "1 High Street",
          service: {
            name: "Assessment",
            duration: 60,
            price: 80,
            location: "In person",
            buffer: 15,
            description: "",
          },
          weekly: {
            ...defaultPreferences.weekly,
            "6": { enabled: false, start: "09:00", end: "18:00" },
          },
          cancellation: 12,
          notice: 4,
          reminder: 48,
          deadline: 6,
          verification: false,
          accent: "#2f7d6b",
          welcome: "Move better.",
        },
        NOW,
      ),
    );
    expect(state).toMatchObject({ business: "North Physio", owner: "Sam Rivera", onboarded: true });
    expect(state.appointments).toEqual([]);
    expect(state.services.map((s) => s.name)).toEqual(["Assessment"]);
    expect(state.prefs).toMatchObject({
      timezone: "Europe/London",
      accent: "#2f7d6b",
      cancellation: 12,
      verification: false,
    });
    const result = bookAppointment(
      state,
      {
        name: "Ada Wong",
        email: "ada@example.com",
        service: "Assessment",
        staff: "",
        date: shiftDate(TODAY, 2),
        time: "09:00",
        source: "customer",
        verified: false,
      },
      NOW,
    );
    expect(find(must(result), result.id ?? 0)).toMatchObject({
      staff: "Sam Rivera",
      status: "Confirmed",
      duration: 60,
    });
  });
});

describe("policy simulator", () => {
  it("describes outcomes without changing any appointment", () => {
    const state = fresh();
    const snapshot = JSON.stringify(state);
    const scenario = { response: "silent", staffDecision: "release", waitlist: "accepts" } as const;
    expect(simulatePolicy(state.prefs, scenario).outcome).toBe("recovered");
    expect(simulatePolicy(state.prefs, { ...scenario, staffDecision: "keep" }).outcome).toBe(
      "kept",
    );
    expect(simulatePolicy(state.prefs, { ...scenario, response: "grace" }).outcome).toBe("kept");
    expect(
      simulatePolicy({ ...state.prefs, manualReview: false, autoRelease: false }, scenario).outcome,
    ).toBe("kept");
    expect(
      simulatePolicy(
        { ...state.prefs, manualReview: false, autoRelease: true },
        { ...scenario, waitlist: "empty" },
      ).outcome,
    ).toBe("returned");
    expect(JSON.stringify(state)).toBe(snapshot);
  });
});

describe("persisted booking buffers", () => {
  it("accepts a nonblank single-character Unicode customer name", () => {
    const state = fresh();
    state.appointments = [];
    const service = state.services[0]!,
      staff = state.staff[0]!,
      date = shiftDate(TODAY, 1);
    const time = times(state, service.name, date, staff.name)[0]!;
    const result = bookAppointment(
      state,
      {
        name: "李",
        email: "unicode@example.test",
        service: service.name,
        staff: staff.name,
        date,
        time,
        source: "business",
        verified: true,
      },
      NOW,
    );
    expect(result.error).toBeUndefined();
    expect(result.state.appointments[0]?.name).toBe("李");
  });
  it("uses the booked buffer even when the service default changes", () => {
    const state = fresh();
    const original = {
      ...state.appointments[0]!,
      date: TODAY,
      time: "10:00",
      duration: 30,
      buffer: 45,
      status: "Confirmed" as const,
    };
    const candidate = {
      date: TODAY,
      time: "11:00",
      duration: 30,
      staff: original.staff,
      service: original.service,
      buffer: 0,
    };
    const services = state.services.map((service) => ({ ...service, buffer: 0 }));
    expect(hasConflict([original], candidate, services)).toBe(true);
    expect(hasConflict([original], { ...candidate, time: "11:15" }, services)).toBe(false);
  });
  it("protects buffers across midnight while allowing an adjacent range", () => {
    const state = fresh();
    const original = {
      ...state.appointments[0]!,
      date: TODAY,
      time: "23:30",
      duration: 30,
      buffer: 60,
      status: "Confirmed" as const,
    };
    const candidate = {
      date: shiftDate(TODAY, 1),
      time: "00:30",
      duration: 30,
      staff: original.staff,
      service: original.service,
      buffer: 0,
    };
    expect(hasConflict([original], candidate, state.services)).toBe(true);
    expect(hasConflict([original], { ...candidate, time: "01:00" }, state.services)).toBe(false);
  });
  it("uses elapsed instants for appointments spanning spring-forward and fall-back", () => {
    const state = fresh(),
      staff = { ...state.staff[0]!, active: true, daysOff: [], timeOff: [] },
      service = { ...state.services[0]!, duration: 30, buffer: 0, capacity: 1 };
    const prefs = {
      ...state.prefs,
      timezone: "Europe/Paris",
      notice: 0,
      slotStep: 30,
      weekly: Object.fromEntries(
        Array.from({ length: 7 }, (_, i) => [
          String(i),
          { enabled: true, start: "00:00", end: "06:00" },
        ]),
      ),
    };
    const slots = (date: string, startsAt: number, buffer: number, now: number) =>
      slotsFor({
        appointments: [
          {
            ...state.appointments[0]!,
            service: service.name,
            staff: staff.name,
            date,
            time: "01:30",
            duration: 120,
            buffer,
            status: "Confirmed",
            startsAt,
            busyUntil: startsAt + (120 + buffer) * 60000,
          },
        ],
        services: [service],
        staff: [staff],
        prefs,
        service,
        date,
        staffName: staff.name,
        now: zoned(now, prefs.timezone),
      }).map((slot) => slot.time);
    const spring = slots("2027-03-28", Date.UTC(2027, 2, 28, 0, 30), 0, Date.UTC(2027, 2, 27, 20));
    expect(spring).not.toContain("03:30");
    expect(spring).toContain("04:30");
    const fall = slots("2027-10-31", Date.UTC(2027, 9, 30, 23, 30), 30, Date.UTC(2027, 9, 30, 20));
    expect(fall).not.toContain("02:30");
    expect(fall).toContain("03:00");
  });
});
