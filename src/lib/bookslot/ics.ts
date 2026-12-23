import type { Appointment } from "./types";
import { endTime } from "./time.ts";

const escape = (text: string) =>
  text
    .replaceAll("\\", "\\\\")
    .replaceAll("\n", "\\n")
    .replaceAll(",", "\\,")
    .replaceAll(";", "\\;");
const stamp = (date: string, time: string) =>
  `${date.replaceAll("-", "")}T${time.replace(":", "")}00`;

/** A calendar file for one appointment, in the business's time zone. */
export function toICS(
  a: Appointment,
  timezone: string,
  business: string,
  location: string,
  createdAt = new Date(),
  reference?: string,
) {
  const created = createdAt.toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const utc = (instant: number) =>
    new Date(instant).toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    reference ? "PRODID:-//Bookslot//Appointments//EN" : "PRODID:-//Bookslot//Demo//EN",
    "BEGIN:VEVENT",
    `UID:${reference ?? a.id}@bookslot.me`,
    `DTSTAMP:${created}`,
    a.startsAt !== undefined
      ? `DTSTART:${utc(a.startsAt)}`
      : `DTSTART;TZID=${timezone}:${stamp(a.date, a.time)}`,
    a.startsAt !== undefined
      ? `DTEND:${utc(a.startsAt + a.duration * 60000)}`
      : `DTEND;TZID=${timezone}:${stamp(a.date, endTime(a.time, a.duration))}`,
    `SUMMARY:${escape(`${a.service} at ${business}`)}`,
    `LOCATION:${escape(location)}`,
    `DESCRIPTION:${escape(`${reference ? "Appointment" : "Demonstration appointment"} with ${a.staff}.`)}`,
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
}
