import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import {
  formatDate,
  formatTime,
  monthCells,
  parseDate,
  shiftDate,
  shiftMonth,
  slotsFor,
  zoned,
  type Service,
  type Slot,
} from "@/lib/bookslot";
import { useDirection } from "./motion";
import { useDemo } from "./provider";

type Props = {
  service: Service;
  /** A specialist's name, or '' for anyone available. */
  staffName: string;
  date: string;
  time: string;
  onChange: (value: { date: string; time: string; slot?: Slot }) => void;
  /** Ignore this appointment's own slot when rescheduling. */
  excludeId?: number;
  /** Staff may book at short notice; customers follow the minimum notice. */
  audience: "customer" | "business";
  remote?: {
    key: string;
    timezone: string;
    advance: number;
    load: (month: string, signal?: AbortSignal) => Promise<Record<string, Slot[]>>;
  };
};

/** Month calendar plus the bookable times for the chosen day. Shared by every booking surface. */
export function SlotPicker({
  service,
  staffName,
  date,
  time,
  onChange,
  excludeId,
  audience,
  remote: managed,
}: Props) {
  const {
    appointments,
    services,
    staff,
    prefs,
    today: workspaceToday,
    live,
    persistentWorkspace,
  } = useDemo();
  const today = managed ? zoned(Date.now(), managed.timezone) : workspaceToday;
  const [month, setMonth] = useState(date || today.date);
  const rules = useMemo(
    () => (audience === "business" ? { ...prefs, notice: 0 } : prefs),
    [prefs, audience],
  );
  const input = useMemo(
    () => ({
      appointments,
      services,
      staff,
      prefs: rules,
      service,
      staffName,
      now: today,
      ...(excludeId === undefined ? {} : { excludeId }),
    }),
    [appointments, services, staff, rules, service, staffName, today, excludeId],
  );
  const cells = useMemo(() => monthCells(month), [month]);
  const [remote, setRemote] = useState<{
    key: string;
    days: Record<string, Slot[]>;
    error: string;
    loading: boolean;
  }>({ key: "", days: {}, error: "", loading: false });
  const monthKey = month.slice(0, 7);
  const requestKey = `${managed?.key || live?.organizationId || persistentWorkspace?.id || ""}|${live?.revision || persistentWorkspace?.lastSync || 0}|${service.name}|${staffName}|${monthKey}|${excludeId || ""}`;
  const managedLoad = useMemo(
    () =>
      managed
        ? (_service: string, _staff: string, month: string, signal?: AbortSignal) =>
            managed.load(month, signal)
        : undefined,
    [managed],
  );
  const loadAvailability = managedLoad || live?.availability || persistentWorkspace?.availability;
  const remoteEnabled = !!loadAvailability;
  useEffect(() => {
    if (!loadAvailability) return;
    const controller = new AbortController();
    setRemote({ key: requestKey, days: {}, error: "", loading: true });
    loadAvailability(service.name, staffName, monthKey, controller.signal, excludeId)
      .then((days) => {
        if (!controller.signal.aborted)
          setRemote({ key: requestKey, days, error: "", loading: false });
      })
      .catch((failure) => {
        if (!controller.signal.aborted)
          setRemote({
            key: requestKey,
            days: {},
            error: failure instanceof Error ? failure.message : "Availability is unavailable.",
            loading: false,
          });
      });
    return () => controller.abort();
  }, [loadAvailability, service.name, staffName, monthKey, requestKey, excludeId]);
  const loading = remoteEnabled && (remote.key !== requestKey || remote.loading);
  const remoteDays = remote.key === requestKey ? remote.days : {};
  const open = useMemo(
    () =>
      remoteEnabled
        ? new Set(Object.keys(remoteDays).filter((day) => remoteDays[day]!.length > 0))
        : new Set(cells.filter((d) => slotsFor({ ...input, date: d }).length > 0)),
    [remoteEnabled, remoteDays, cells, input],
  );
  const slots = useMemo(
    () => (remoteEnabled ? remoteDays[date] || [] : date ? slotsFor({ ...input, date }) : []),
    [remoteEnabled, remoteDays, input, date],
  );
  const lastDay = shiftDate(today.date, managed?.advance ?? prefs.advance);
  const direction = useDirection(month.slice(0, 7));
  const canGoBack = month.slice(0, 7) > today.date.slice(0, 7);
  const canGoForward = month.slice(0, 7) < lastDay.slice(0, 7);

  return (
    <div className="slot-picker">
      <div className="mini-calendar">
        <div className="mini-calendar-head">
          <strong aria-live="polite">
            {parseDate(month).toLocaleDateString("en-US", { month: "long", year: "numeric" })}
          </strong>
          <div>
            <button
              type="button"
              className="icon-button"
              aria-label="Previous month"
              disabled={!canGoBack}
              onClick={() => setMonth(shiftMonth(month, -1))}
            >
              <ChevronLeft size={17} />
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label="Next month"
              disabled={!canGoForward}
              onClick={() => setMonth(shiftMonth(month, 1))}
            >
              <ChevronRight size={17} />
            </button>
          </div>
        </div>
        <div
          className="mini-calendar-grid"
          role="group"
          aria-label="Choose a date"
          data-dir={direction}
        >
          {["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"].map((d) => (
            <span key={d} className="mini-weekday" aria-hidden="true">
              {d}
            </span>
          ))}
          <div className="mini-days" key={month.slice(0, 7)}>
            {cells.map((d) => {
              const outside = d.slice(0, 7) !== month.slice(0, 7);
              if (outside) return <span key={d} />;
              return (
                <button
                  type="button"
                  key={d}
                  disabled={!open.has(d)}
                  aria-pressed={d === date}
                  aria-label={`${formatDate(d, "long")}${open.has(d) ? "" : ", no availability"}`}
                  className={`mini-day ${d === date ? "chosen" : ""} ${d === today.date ? "is-today" : ""}`}
                  onClick={() => onChange({ date: d, time: "" })}
                >
                  {Number(d.slice(-2))}
                </button>
              );
            })}
          </div>
        </div>
      </div>
      <div className="slot-times">
        {loading && <p role="status">Checking server availability…</p>}
        {live && remote.key === requestKey && remote.error && (
          <p className="error" role="alert">
            {remote.error}
          </p>
        )}
        <strong>{date ? formatDate(date, "long") : "Choose a date"}</strong>
        {date && slots.length > 0 && (
          <div
            className="time-options"
            role="group"
            aria-label="Available times"
            key={`${date}-${staffName}`}
          >
            {slots.map((slot, i) => (
              <button
                type="button"
                key={slot.time}
                aria-pressed={time === slot.time}
                className={time === slot.time ? "chosen" : ""}
                style={{ "--i": i } as CSSProperties}
                onClick={() => onChange({ date, time: slot.time, slot })}
              >
                {formatTime(slot.time)}
              </button>
            ))}
          </div>
        )}
        {date && !slots.length && !loading && !remote.error && (
          <p className="muted">
            No times are free on this day. Days with availability are highlighted in the calendar.
          </p>
        )}
        {!date && <p className="muted">Highlighted days have free times.</p>}
        <small className="muted">Times shown in {prefs.timezone.replace("_", " ")}</small>
      </div>
    </div>
  );
}
