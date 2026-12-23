import type { Appointment } from "./types.ts";

export type CalendarRecord = Pick<
  Appointment,
  | "name"
  | "date"
  | "time"
  | "duration"
  | "status"
  | "service"
  | "staff"
  | "buffer"
  | "startsAt"
  | "busyUntil"
  | "timezone"
  | "version"
> & { id: string };
export type CalendarPage = {
  from: string;
  until: string;
  timezone: string;
  revision: string;
  total: number;
  days: {
    date: string;
    count: number;
    bookedMinutes: number;
    firstMinute: number;
    lastMinute: number;
  }[];
  appointments: CalendarRecord[];
  nextCursor: string | null;
};
