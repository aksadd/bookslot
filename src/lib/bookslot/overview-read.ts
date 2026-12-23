import type { CalendarRecord } from "./calendar-read.ts";
export type OverviewPage = {
  date: string;
  revision: string;
  attendance: { attended: number; missed: number; rate: number | null };
  day: {
    count: number;
    bookedMinutes: number;
    firstMinute: number | null;
    lastMinute: number | null;
  };
  week: { date: string; count: number }[];
  appointments: CalendarRecord[];
  rest: CalendarRecord[];
  current: CalendarRecord | null;
  upcoming: CalendarRecord | null;
};
