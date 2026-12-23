import { useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { Check, ChevronLeft, ChevronRight, Clock3, Plus, RefreshCw, Sparkles } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  conflictsWith,
  initialsOf,
  dayRange,
  formatDate,
  formatTime,
  minutes,
  monthCells,
  parseDate,
  shiftDate,
  shiftMonth,
  startOf,
  toTime,
  weekDays,
  workingWindow,
  type Appointment,
  type Staff,
} from "@/lib/bookslot";
import { NewAppointmentButton, NewAppointmentDialog } from "./appointment-form";
import { AnimatedList, Glide } from "./motion";
import { useDemo } from "./provider";
import { TimeLens } from "./time-lens";
import { PageHeader } from "./ui";
import { useCalendarPage } from "./use-calendar-page";

export type CalendarSearch = { view?: string; staff?: string; date?: string };
type View = "Day" | "Week" | "Month";
const PX_PER_MINUTE = 1.3;

const eventTone = (a: Appointment) =>
  a.status === "Awaiting reconfirmation" || a.status === "Pending verification"
    ? "peach"
    : a.status === "In progress"
      ? "lavender"
      : "mint";

export function CalendarView({
  search,
  onChange,
}: {
  search: CalendarSearch;
  onChange: (change: CalendarSearch) => void;
}) {
  const demo = useDemo();
  const { staff, prefs, today, select, selectedId, persistentWorkspace: live } = demo;
  const view: View = search.view === "Week" || search.view === "Month" ? search.view : "Day";
  const date = search.date && /^\d{4}-\d{2}-\d{2}$/.test(search.date) ? search.date : today.date;
  const memberFilter = staff.find((m) =>
    live ? m.id === search.staff || m.name === search.staff : m.name === search.staff,
  );
  const filter = memberFilter?.name || "";
  const remote = useCalendarPage(live?.id, live?.eventCursor, view, date, memberFilter?.id);
  const appointments: Appointment[] = live
    ? (remote.page?.appointments || []).map((record, index) => ({
        ...record,
        serverId: record.id,
        id: live.localIdFor?.(record.id) ?? index + 1,
        initials: initialsOf(record.name),
        email: "",
        notes: "",
        createdAt: 0,
        source: "customer",
        color: "lavender",
        history: [],
      }))
    : demo.appointments;
  const open = (appointment: Appointment) => {
    if (live && appointment.serverId) live.openAppointment?.(appointment.serverId);
    else select(appointment.id);
  };
  const [lens, setLens] = useState(false);
  const [draft, setDraft] = useState<{ date: string; time: string; staff: string } | null>(null);
  // Which way the calendar just moved: a later date slides in from the right, an earlier one from the left, a new view fades in.
  const shown = useRef({ view, date, filter, dir: "forward" });
  if (shown.current.view !== view || shown.current.filter !== filter)
    shown.current = { view, date, filter, dir: "zoom" };
  else if (shown.current.date !== date)
    shown.current = { view, date, filter, dir: date > shown.current.date ? "forward" : "back" };
  const bodyKey = `${view}-${view === "Week" ? weekDays(date)[0] : view === "Month" ? date.slice(0, 7) : date}-${filter}`;

  const team = staff.filter((m) => m.active && (!filter || m.name === filter));
  const visible = appointments.filter(
    (a) =>
      a.status !== "No-show" &&
      (a.status !== "Cancelled" || a.recovery === "open") &&
      (!filter || a.staff === filter),
  );
  const days = view === "Week" ? weekDays(date) : [date];
  const range = dayRange({ ...demo, appointments }, days);
  if (live && remote.page?.days.length) {
    range.start = Math.min(
      range.start,
      Math.floor(Math.min(...remote.page.days.map((day) => day.firstMinute)) / 60) * 60,
    );
    range.end = Math.max(
      range.end,
      Math.ceil(Math.max(...remote.page.days.map((day) => day.lastMinute)) / 60) * 60,
    );
  }
  const rows = Array.from(
    { length: (range.end - range.start) / 60 },
    (_, i) => range.start + i * 60,
  );
  // Day view gives each specialist a lane of their own; week view splits each day column.
  const columns =
    view === "Day"
      ? team.map((member) => ({ key: member.name, date, member: member as Staff | undefined }))
      : days.map((d) => ({ key: d, date: d, member: undefined as Staff | undefined }));

  const title =
    view === "Month"
      ? parseDate(date).toLocaleDateString("en-US", { month: "long", year: "numeric" })
      : view === "Week"
        ? `${formatDate(days[0] ?? date, "short")} – ${formatDate(days[6] ?? date, "short")}, ${(days[6] ?? date).slice(0, 4)}`
        : formatDate(date, "full");

  // Week columns split into one lane per specialist are tight, so events show less text.
  const narrow = view === "Week" && !filter && team.length > 1;

  const move = (direction: number) =>
    onChange({
      date:
        view === "Month"
          ? shiftMonth(date, direction)
          : shiftDate(date, direction * (view === "Week" ? 7 : 1)),
    });

  function eventsFor(column: (typeof columns)[number]) {
    return visible
      .filter((a) => a.date === column.date && (!column.member || a.staff === column.member.name))
      .map((a) => {
        const lane = column.member
          ? 0
          : Math.max(
              0,
              team.findIndex((m) => m.name === a.staff),
            );
        const lanes = column.member ? 1 : Math.max(1, team.length);
        const clash =
          a.status !== "Cancelled" &&
          conflictsWith(
            visible.filter((b) => b.status !== "Cancelled"),
            { ...a },
            [],
            a.id,
          ).length > 0;
        return {
          a,
          clash,
          style: {
            top: (minutes(a.time) - range.start) * PX_PER_MINUTE,
            height: Math.max(34, a.duration * PX_PER_MINUTE - 3),
            left: `calc(${(lane / lanes) * 100}% + 4px)`,
            width: `calc(${100 / lanes}% - 8px)`,
          },
        };
      });
  }

  return (
    <>
      <PageHeader
        title="Calendar"
        description={`Every appointment, by specialist and by day · ${prefs.timezone.replace("_", " ")}`}
      >
        <button className="button" onClick={() => setLens(true)}>
          <Sparkles size={16} />
          Time Lens
        </button>
        <NewAppointmentButton defaults={{ date, staff: filter }} />
      </PageHeader>

      <section className="panel calendar-panel">
        <div className="calendar-toolbar">
          <div>
            <button className="button compact" onClick={() => onChange({ date: today.date })}>
              Today
            </button>
            <button
              className="icon-button"
              aria-label={`Previous ${view.toLowerCase()}`}
              onClick={() => move(-1)}
            >
              <ChevronLeft size={18} />
            </button>
            <button
              className="icon-button"
              aria-label={`Next ${view.toLowerCase()}`}
              onClick={() => move(1)}
            >
              <ChevronRight size={18} />
            </button>
            <h2 aria-live="polite" key={title}>
              {title}
            </h2>
          </div>
          <div>
            <select
              aria-label="Filter by specialist"
              value={live ? memberFilter?.id || "" : filter}
              onChange={(e) => onChange({ staff: e.target.value })}
            >
              <option value="">All specialists</option>
              {staff
                .filter((m) => m.active)
                .map((m) => (
                  <option key={m.id || m.name} value={live ? m.id : m.name}>
                    {m.name}
                  </option>
                ))}
            </select>
            <Glide className="segmented" role="group" aria-label="Calendar view">
              {(["Day", "Week", "Month"] as const).map((v) => (
                <button
                  className={view === v ? "selected" : ""}
                  aria-pressed={view === v}
                  key={v}
                  onClick={() => onChange({ view: v })}
                >
                  {v}
                </button>
              ))}
            </Glide>
          </div>
        </div>

        {live && remote.loading ? (
          <p className="empty-state" role="status">
            Loading calendar…
          </p>
        ) : live && remote.error ? (
          <div className="empty-state" role="alert">
            <p>{remote.error}</p>
            <button className="button" onClick={remote.retry}>
              Refresh calendar
            </button>
          </div>
        ) : view === "Month" ? (
          <div className="month-calendar calendar-body" key={bodyKey} data-dir={shown.current.dir}>
            <div className="month-weekdays" aria-hidden="true">
              {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => (
                <span key={d}>{d}</span>
              ))}
            </div>
            <div className="month-grid">
              {monthCells(date).map((iso) => {
                const list = visible
                  .filter((a) => a.date === iso && a.status !== "Cancelled")
                  .sort((a, b) => startOf(a) - startOf(b));
                const closed = !workingWindow(iso, prefs);
                const count = live
                  ? remote.page?.days.find((day) => day.date === iso)?.count || 0
                  : list.length;
                return (
                  <div
                    key={iso}
                    className={`${iso === today.date ? "is-today" : ""} ${iso.slice(0, 7) !== date.slice(0, 7) ? "outside" : ""} ${closed ? "closed" : ""}`}
                  >
                    <button
                      className="month-date"
                      aria-label={`Open ${formatDate(iso, "long")}, ${count} appointment${count === 1 ? "" : "s"}`}
                      onClick={() => onChange({ view: "Day", date: iso })}
                    >
                      {Number(iso.slice(-2))}
                    </button>
                    {prefs.holidays.includes(iso) && <small className="month-note">Holiday</small>}
                    {list.slice(0, 3).map((a) => (
                      <button
                        className={`month-event ${eventTone(a)}`}
                        key={a.id}
                        onClick={() => open(a)}
                      >
                        {formatTime(a.time).replace(" ", "").toLowerCase()} {a.name}
                      </button>
                    ))}
                    {count > 3 && (
                      <button
                        className="month-more"
                        onClick={() => onChange({ view: "Day", date: iso })}
                      >
                        +{count - 3} more
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ) : !columns.length ? (
          <p className="empty-state">
            No active specialists. Add or activate a team member in Settings.
          </p>
        ) : (
          <div className="calendar-scroll calendar-body" key={bodyKey} data-dir={shown.current.dir}>
            <div
              className="schedule"
              style={{
                gridTemplateColumns: `62px repeat(${columns.length}, minmax(${view === "Week" ? 132 : 220}px, 1fr))`,
              }}
            >
              <div className="schedule-timezone">
                {prefs.timezone.split("/").at(-1)?.replace("_", " ")}
              </div>
              {columns.map((column) => (
                <div
                  className={`schedule-day ${column.date === today.date ? "is-today" : ""}`}
                  key={column.key}
                >
                  {column.member ? (
                    <>
                      <span>{column.member.role}</span>
                      <strong>{column.member.name}</strong>
                    </>
                  ) : (
                    <button
                      onClick={() => onChange({ view: "Day", date: column.date })}
                      aria-label={`Open ${formatDate(column.date, "long")}`}
                    >
                      <span>{formatDate(column.date, "weekday")}</span>
                      <strong>{Number(column.date.slice(-2))}</strong>
                    </button>
                  )}
                  {prefs.holidays.includes(column.date) && <small>Holiday</small>}
                </div>
              ))}
              <div className="schedule-hours" aria-hidden="true">
                {rows.map((m) => (
                  <span key={m} style={{ height: 60 * PX_PER_MINUTE }}>
                    {formatTime(toTime(m)).replace(":00", "")}
                  </span>
                ))}
              </div>
              {columns.map((column) => {
                const window = column.member
                  ? workingWindow(column.date, prefs, column.member)
                  : workingWindow(column.date, prefs);
                return (
                  <div
                    className="schedule-column"
                    key={column.key}
                    style={{ height: rows.length * 60 * PX_PER_MINUTE }}
                  >
                    {rows.map((m) => {
                      const closed = !window || m < window.start - 59 || m >= window.end;
                      const past =
                        column.date < today.date ||
                        (column.date === today.date && m + 60 <= today.minutes);
                      const label = `${formatDate(column.date, "long")} at ${formatTime(toTime(m))}${column.member ? ` with ${column.member.name}` : ""}`;
                      return (
                        <button
                          key={m}
                          className={`schedule-slot ${closed ? "unavailable" : ""}`}
                          style={{ height: 60 * PX_PER_MINUTE }}
                          disabled={closed || past}
                          aria-label={
                            closed
                              ? `${label}, closed`
                              : past
                                ? `${label}, in the past`
                                : `New appointment on ${label}`
                          }
                          onClick={() =>
                            setDraft({
                              date: column.date,
                              time: toTime(m),
                              staff: column.member?.name ?? filter,
                            })
                          }
                        >
                          {!closed && !past && <Plus size={16} aria-hidden="true" />}
                        </button>
                      );
                    })}
                    {column.date === today.date &&
                      today.minutes >= range.start &&
                      today.minutes <= range.end && (
                        <div
                          className="calendar-now"
                          style={{ top: (today.minutes - range.start) * PX_PER_MINUTE }}
                        />
                      )}
                    <AnimatedList className="schedule-events">
                      {eventsFor(column).map(({ a, clash, style }) =>
                        a.status === "Cancelled" ? (
                          <Link
                            key={a.id}
                            to="/waitlist"
                            className="calendar-event held"
                            style={style}
                          >
                            <strong>
                              <RefreshCw size={12} aria-hidden="true" /> Held for waitlist
                            </strong>
                            <span>
                              {formatTime(a.time)} · {a.service}
                            </span>
                          </Link>
                        ) : (
                          <button
                            key={a.id}
                            className={`calendar-event ${eventTone(a)} ${a.status === "Completed" ? "event-completed" : ""} ${clash ? "has-conflict" : ""} ${a.duration < 45 ? "short" : ""} ${narrow ? "narrow" : ""} ${selectedId === a.id ? "is-selected" : ""}`}
                            style={style}
                            onClick={() => open(a)}
                            aria-label={`${a.name}, ${a.service}, ${formatTime(a.time)}, ${a.status}${clash ? ", scheduling conflict" : ""}`}
                          >
                            <strong>
                              {a.status === "Completed" ? (
                                <Check size={12} aria-hidden="true" />
                              ) : a.status === "Awaiting reconfirmation" ||
                                a.status === "Pending verification" ? (
                                <Clock3 size={12} aria-hidden="true" />
                              ) : null}
                              {narrow ? a.name.split(" ")[0] : a.name}
                            </strong>
                            <span>
                              {narrow
                                ? formatTime(a.time).replace(" ", "").toLowerCase()
                                : `${formatTime(a.time)} · ${a.service}`}
                            </span>
                            {a.duration >= 60 && (
                              <small>{narrow ? a.staff.split(" ")[0] : a.status}</small>
                            )}
                            {clash && <small>Overlaps another booking</small>}
                          </button>
                        ),
                      )}
                    </AnimatedList>
                  </div>
                );
              })}
            </div>
          </div>
        )}
        <div className="rhythm-legend calendar-legend">
          <span>
            <i className="mint" />
            Confirmed
          </span>
          <span>
            <i className="lavender" />
            In progress
          </span>
          <span>
            <i className="peach" />
            Awaiting customer
          </span>
          <span>
            <i className="held" />
            Held for waitlist
          </span>
          {view === "Week" && !filter && team.length > 1 && (
            <span>
              Each day is split into lanes: {team.map((m) => m.name.split(" ")[0]).join(", ")}
            </span>
          )}
        </div>
      </section>

      {live && view !== "Month" && !remote.loading && !remote.error && remote.page && (
        <div className="pagination" aria-label="Calendar pages">
          <button className="button" disabled={!remote.hasPrevious} onClick={remote.previous}>
            Previous appointments
          </button>
          <span role="status">
            {appointments.length} on this page · {remote.page.total} appointments in this{" "}
            {view.toLowerCase()}
          </span>
          <button className="button" disabled={!remote.page.nextCursor} onClick={remote.next}>
            Next appointments
          </button>
        </div>
      )}

      <Dialog open={lens} onOpenChange={setLens}>
        <DialogContent className="appointment-dialog">
          <DialogTitle>Time Lens</DialogTitle>
          <DialogDescription>
            {formatDate(date, "full")}
            {filter ? ` · ${filter}` : " · whole team"}
          </DialogDescription>
          <TimeLens date={date} staffName={filter} />
        </DialogContent>
      </Dialog>
      <NewAppointmentDialog
        open={draft !== null}
        onOpenChange={(open) => {
          if (!open) setDraft(null);
        }}
        {...(draft ? { defaults: draft } : {})}
      />
    </>
  );
}
