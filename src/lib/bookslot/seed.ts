import type {
  Activity,
  Appointment,
  DemoState,
  Preferences,
  Service,
  Staff,
  Status,
  Zoned,
} from "./types";
import { initialsOf, minutes, shiftDate, weekday } from "./time.ts";

export const STORAGE_VERSION = 3;

export const initialServices: Service[] = [
  {
    name: "Signature haircut",
    duration: 45,
    price: 65,
    description: "A considered cut, tailored to you. Includes consultation and styling.",
    location: "In person",
    capacity: 1,
    buffer: 10,
    enabled: true,
    staff: ["Alex Morgan", "Jamie Lee"],
  },
  {
    name: "Color consultation",
    duration: 30,
    price: 35,
    description: "Find your next shade with our color specialists.",
    location: "In person",
    capacity: 1,
    buffer: 5,
    enabled: true,
    staff: ["Jamie Lee"],
  },
  {
    name: "Cut & color",
    duration: 90,
    price: 140,
    description: "A complete refresh, from your first consultation to the finishing touch.",
    location: "In person",
    capacity: 1,
    buffer: 15,
    enabled: true,
    staff: ["Alex Morgan", "Jamie Lee"],
  },
  {
    name: "Virtual style consultation",
    duration: 30,
    price: 25,
    description: "Expert advice from wherever you feel at home.",
    location: "Virtual",
    capacity: 1,
    buffer: 5,
    enabled: true,
    staff: ["Alex Morgan", "Jamie Lee"],
  },
];

export const initialStaff: Staff[] = [
  {
    name: "Alex Morgan",
    role: "Owner · Senior stylist",
    color: "lavender",
    active: true,
    daysOff: [],
    timeOff: [],
  },
  {
    name: "Jamie Lee",
    role: "Color specialist",
    color: "peach",
    active: true,
    daysOff: [],
    timeOff: [],
  },
];

export const defaultPreferences: Preferences = {
  timezone: "Europe/Paris",
  address: "24 Rue des Fleurs, Paris",
  contact: "hello@studiobloom.example",
  phone: "",
  accent: "#5f55b8",
  welcome: "A little time, just for you.",
  appearance: "Light",
  presentation: "cards",
  showPrices: true,
  notice: 2,
  advance: 60,
  cancellation: 24,
  slotStep: 30,
  reminder: 24,
  deadline: 2,
  grace: 15,
  autoRelease: false,
  manualReview: true,
  waitlistRecovery: true,
  recoveryMode: "manual",
  offerMinutes: 15,
  verification: true,
  duplicateDetection: true,
  maxBookings: 3,
  channels: ["Email"],
  weekly: Object.fromEntries(
    Array.from({ length: 7 }, (_, i) => [
      String(i),
      { enabled: i !== 0, start: "09:00", end: "18:00" },
    ]),
  ),
  holidays: [],
  restricted: [],
  allowed: [],
  serviceOrder: [],
};

const emailOf = (name: string) => `${name.toLowerCase().split(" ")[0]}@example.com`;
const HOUR = 3600000;

/** Sample workspace built around the business's current day, so nothing is hardcoded to a date. */
export function seedState(now: Zoned, nowMs: number): DemoState {
  const open = (date: string) => defaultPreferences.weekly[String(weekday(date))]?.enabled === true;
  // Walk forwards or backwards over working days only.
  const workday = (offset: number) => {
    let date = now.date;
    while (!open(date)) date = shiftDate(date, 1);
    for (let i = 0; i < Math.abs(offset); i++) {
      do date = shiftDate(date, Math.sign(offset));
      while (!open(date));
    }
    return date;
  };
  let seq = 0;
  const appointments: Appointment[] = [];

  function add(
    day: number,
    time: string,
    name: string,
    service: string,
    staff: string,
    status: Status,
    notes = "",
    extra: Partial<Appointment> = {},
  ) {
    const svc = initialServices.find((s) => s.name === service);
    const date = workday(day);
    const duration = svc?.duration ?? 30;
    let actual = status;
    // Today's appointments follow the real clock so the demo always feels current.
    if (date === now.date && (status === "Confirmed" || status === "Awaiting reconfirmation")) {
      const start = minutes(time);
      if (start + duration <= now.minutes) actual = "Completed";
      else if (start <= now.minutes) actual = "In progress";
    }
    const createdAt = nowMs - (Math.max(day, 0) + 4 + (seq % 5)) * 24 * HOUR;
    const history: Activity[] = [
      { at: createdAt, kind: "created", text: `Booked online by ${name}`, actor: "customer" },
    ];
    if (status === "Awaiting reconfirmation")
      history.push({
        at: nowMs - 20 * HOUR,
        kind: "reminder",
        text: "Reminder sent by Email (simulated) asking the customer to reconfirm",
        actor: "system",
      });
    if (actual === "In progress" || actual === "Completed")
      history.push({ at: nowMs - HOUR, kind: "status", text: "Checked in", actor: "business" });
    if (actual === "Completed")
      history.push({
        at: nowMs - HOUR / 2,
        kind: "status",
        text: "Appointment completed",
        actor: "business",
      });
    if (actual === "No-show")
      history.push({
        at: nowMs - 40 * HOUR,
        kind: "status",
        text: "Marked as a no-show by staff",
        actor: "business",
      });
    if (actual === "Cancelled")
      history.push({
        at: nowMs - 3 * HOUR,
        kind: "status",
        text: `Cancelled by ${name}`,
        actor: "customer",
      });
    appointments.push({
      id: ++seq,
      name,
      initials: initialsOf(name),
      email: emailOf(name),
      service,
      staff,
      date,
      time,
      duration,
      status: actual,
      color: staff === "Jamie Lee" ? "peach" : seq % 3 === 0 ? "mint" : "lavender",
      notes,
      createdAt,
      source: "sample",
      history,
      ...(status === "Awaiting reconfirmation" ? { reminderSentAt: nowMs - 20 * HOUR } : {}),
      ...extra,
    });
  }

  // Today
  add(
    0,
    "09:00",
    "Olivia Rhye",
    "Signature haircut",
    "Alex Morgan",
    "Confirmed",
    "Prefers a natural finish.",
  );
  add(
    0,
    "10:00",
    "Phoenix Baker",
    "Color consultation",
    "Jamie Lee",
    "Confirmed",
    "First visit. Discuss warm tones.",
  );
  add(
    0,
    "10:30",
    "Lana Steiner",
    "Cut & color",
    "Alex Morgan",
    "Confirmed",
    "Returning customer. Patch test completed.",
  );
  add(
    0,
    "12:30",
    "Demi Wilkinson",
    "Signature haircut",
    "Alex Morgan",
    "Confirmed",
    "A little shorter this time. Keep the fringe.",
  );
  add(0, "13:30", "Drew Cano", "Color consultation", "Jamie Lee", "Awaiting reconfirmation");
  add(
    0,
    "14:30",
    "Natali Craig",
    "Signature haircut",
    "Alex Morgan",
    "Confirmed",
    "Prefers a quiet appointment.",
  );
  add(0, "15:30", "Andi Lane", "Cut & color", "Jamie Lee", "Awaiting reconfirmation");
  add(0, "17:00", "Kate Morrison", "Signature haircut", "Alex Morgan", "Confirmed");
  // Recent history
  add(-1, "09:30", "Candice Wu", "Signature haircut", "Alex Morgan", "Completed");
  add(-1, "11:00", "Orlando Diggs", "Cut & color", "Jamie Lee", "Completed");
  add(-1, "15:00", "Demi Wilkinson", "Color consultation", "Jamie Lee", "Completed");
  add(-2, "10:00", "Koray Okumus", "Signature haircut", "Alex Morgan", "No-show");
  add(-2, "14:00", "Natali Craig", "Virtual style consultation", "Alex Morgan", "Completed");
  add(-3, "11:30", "Zahir Mays", "Signature haircut", "Jamie Lee", "Cancelled", "", {
    recovery: "returned",
  });
  add(-5, "16:00", "Olivia Rhye", "Cut & color", "Alex Morgan", "Completed");
  add(-6, "13:00", "Kate Morrison", "Color consultation", "Jamie Lee", "Completed");
  // Coming up
  add(1, "09:30", "Candice Wu", "Cut & color", "Alex Morgan", "Awaiting reconfirmation");
  add(1, "11:00", "Orlando Diggs", "Signature haircut", "Jamie Lee", "Confirmed");
  add(
    1,
    "14:00",
    "Lana Steiner",
    "Virtual style consultation",
    "Alex Morgan",
    "Confirmed",
    "Wants advice before a wedding.",
  );
  add(2, "10:00", "Phoenix Baker", "Cut & color", "Jamie Lee", "Confirmed");
  add(2, "11:00", "Zahir Mays", "Signature haircut", "Alex Morgan", "Cancelled", "", {
    recovery: "open",
  });
  add(2, "15:00", "Drew Cano", "Signature haircut", "Alex Morgan", "Confirmed");
  add(3, "13:00", "Koray Okumus", "Color consultation", "Jamie Lee", "Pending verification");
  add(3, "16:00", "Olivia Rhye", "Signature haircut", "Alex Morgan", "Confirmed");
  add(5, "10:30", "Kate Morrison", "Cut & color", "Alex Morgan", "Confirmed");
  add(5, "14:00", "Andi Lane", "Virtual style consultation", "Jamie Lee", "Confirmed");
  add(8, "09:00", "Natali Craig", "Signature haircut", "Jamie Lee", "Confirmed");
  add(12, "11:00", "Demi Wilkinson", "Cut & color", "Alex Morgan", "Confirmed");

  const waitlist = [
    ["Mia Chen", "Signature haircut", ""],
    ["Sophie Moore", "Signature haircut", "Alex Morgan"],
    ["Jordan Davis", "", ""],
    ["Emma Wilson", "Color consultation", ""],
  ].map(([name, service, staff], i) => ({
    id: ++seq,
    name: name ?? "",
    email: emailOf(name ?? ""),
    service: service ?? "",
    staff: staff ?? "",
    joinedAt: nowMs - (30 - i * 6) * HOUR,
  }));

  const events = [
    {
      text: "Zahir Mays cancelled Signature haircut — slot held for the waitlist",
      kind: "recovery" as const,
      at: nowMs - 3 * HOUR,
    },
    {
      text: "Reminder sent to Candice Wu (simulated)",
      kind: "reminder" as const,
      at: nowMs - 20 * HOUR,
    },
    {
      text: "Sample workspace ready. Bookings and messages are simulated.",
      kind: "config" as const,
      at: nowMs - 26 * HOUR,
    },
  ].map((event) => ({ ...event, id: ++seq }));

  return {
    version: STORAGE_VERSION,
    seq,
    business: "Studio Bloom",
    industry: "Hair & beauty",
    owner: "Alex Morgan",
    onboarded: false,
    prefs: defaultPreferences,
    services: initialServices,
    staff: initialStaff,
    appointments,
    waitlist,
    offers: [],
    events,
    customers: {
      "natali@example.com": {
        notes: "Prefers quiet appointments early in the afternoon.",
        channel: "Email",
      },
    },
    reviewedFlags: {},
    activeCustomerId: null,
  };
}
