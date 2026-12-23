import type { Zoned, Appointment } from "./types";

export const minutes = (time: string) => {
  const [h, m] = time.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};

export const toTime = (total: number) =>
  `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;

export const formatTime = (time: string) => {
  const total = minutes(time);
  const hour = Math.floor(total / 60) % 24;
  return `${hour % 12 || 12}:${String(total % 60).padStart(2, "0")} ${hour >= 12 ? "PM" : "AM"}`;
};

export const endTime = (time: string, duration: number) => toTime(minutes(time) + duration);
export const appointmentEndTime = (
  appointment: Pick<Appointment, "time" | "duration" | "startsAt">,
  timezone: string,
) =>
  appointment.startsAt !== undefined
    ? toTime(zoned(appointment.startsAt + appointment.duration * 60000, timezone).minutes)
    : endTime(appointment.time, appointment.duration);

export function isoDate(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** Noon avoids daylight-saving edges when only the calendar day matters. */
export const parseDate = (date: string) => new Date(`${date}T12:00:00`);

export function shiftDate(date: string, days: number) {
  const d = parseDate(date);
  d.setDate(d.getDate() + days);
  return isoDate(d);
}

/** First day of the month `months` away, so 31 Jan + 1 month never skips February. */
export function shiftMonth(date: string, months: number) {
  const d = parseDate(date);
  d.setDate(1);
  d.setMonth(d.getMonth() + months);
  return isoDate(d);
}

export const weekday = (date: string) => parseDate(date).getDay();

/** Weeks start on Monday. */
export const weekStart = (date: string) => shiftDate(date, -((weekday(date) + 6) % 7));
export const weekDays = (date: string) =>
  Array.from({ length: 7 }, (_, i) => shiftDate(weekStart(date), i));

/** Six Monday-first weeks covering the month of `date`. */
export function monthCells(date: string) {
  const first = `${date.slice(0, 7)}-01`;
  const start = weekStart(first);
  return Array.from({ length: 42 }, (_, i) => shiftDate(start, i));
}

export function dayNumber(date: string) {
  const [y, m, d] = date.split("-").map(Number);
  return Math.round(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1) / 86400000);
}

export const dayDiff = (from: string, to: string) => dayNumber(to) - dayNumber(from);

/** Minutes since the epoch on the business's wall clock; comparable across days. */
export const absMinutes = (date: string, time: string) => dayNumber(date) * 1440 + minutes(time);

export function formatDate(
  date: string,
  style: "full" | "long" | "medium" | "short" | "weekday" = "medium",
) {
  const options: Record<typeof style, Intl.DateTimeFormatOptions> = {
    full: { weekday: "long", month: "long", day: "numeric", year: "numeric" },
    long: { weekday: "long", month: "long", day: "numeric" },
    medium: { weekday: "short", month: "short", day: "numeric" },
    short: { month: "short", day: "numeric" },
    weekday: { weekday: "short" },
  };
  return parseDate(date).toLocaleDateString("en-US", options[style]);
}

const wallClockFormatters = new Map<string, Intl.DateTimeFormat>();
const wallClockOptions: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
};
const localWallClockFormatter = new Intl.DateTimeFormat("en-CA", wallClockOptions);
function wallClockFormatter(timezone: string) {
  const cached = wallClockFormatters.get(timezone);
  if (cached) {
    wallClockFormatters.delete(timezone);
    wallClockFormatters.set(timezone, cached);
    return cached;
  }
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, ...wallClockOptions });
  } catch {
    return localWallClockFormatter;
  }
  wallClockFormatters.set(timezone, formatter);
  if (wallClockFormatters.size > 64)
    wallClockFormatters.delete(wallClockFormatters.keys().next().value!);
  return formatter;
}

/** The current date and time on the business's wall clock. */
export function zoned(nowMs: number, timezone: string): Zoned {
  const parts = wallClockFormatter(timezone).formatToParts(new Date(nowMs));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "0";
  const date = `${get("year")}-${get("month")}-${get("day")}`;
  const mins = (Number(get("hour")) % 24) * 60 + Number(get("minute"));
  return { date, minutes: mins, abs: dayNumber(date) * 1440 + mins, instant: nowMs };
}

export function relativeTime(at: number, now: number) {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 45) return "Just now";
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? "Yesterday" : `${days} days ago`;
}

export function formatDuration(total: number) {
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (!h) return `${m} min`;
  return m ? `${h} h ${m} min` : `${h} h`;
}

export const initialsOf = (name: string) =>
  name
    .trim()
    .split(/\s+/u)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => Array.from(part)[0] ?? "")
    .join("")
    .toUpperCase();
