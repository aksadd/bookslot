/** Resolve local scheduling intent without silently normalizing DST gaps or folds. */
export function wallTimeInstants(date: string, time: string, timezone: string): number[] {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))
    throw new Error("Invalid local date/time");
  const wall = Date.parse(`${date}T${time}:00Z`);
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 10) !== date)
    throw new Error("Invalid local date");
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const localEpoch = (instant: number) => {
    const parts = formatter.formatToParts(instant);
    const get = (kind: string) => Number(parts.find((p) => p.type === kind)?.value);
    return Date.UTC(
      get("year"),
      get("month") - 1,
      get("day"),
      get("hour"),
      get("minute"),
      get("second"),
    );
  };
  const offsets = new Set<number>();
  // Sample both sides of the transition, including half-hour DST changes.
  for (let hours = -36; hours <= 36; hours += 6) {
    const sample = wall + hours * 3_600_000;
    offsets.add(localEpoch(sample) - sample);
  }
  return [...offsets]
    .map((offset) => wall - offset)
    .filter((instant) => localEpoch(instant) === wall)
    .sort((a, b) => a - b);
}

export function requireUnambiguousInstant(date: string, time: string, timezone: string): number {
  const instants = wallTimeInstants(date, time, timezone);
  if (instants.length !== 1)
    throw new Error(instants.length ? "Ambiguous local time" : "Nonexistent local time");
  return instants[0]!;
}
