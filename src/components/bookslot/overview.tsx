import { useState, type CSSProperties } from "react";
import { Link } from "@tanstack/react-router";
import {
  ArrowRight,
  ArrowUpRight,
  Bell,
  CalendarDays,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock3,
  MoreHorizontal,
  RefreshCw,
  ShieldCheck,
  UserRound,
  UsersRound,
} from "lucide-react";
import {
  attendance,
  attentionItems,
  capacityMinutes,
  bookedMinutes,
  dayAppointments,
  dayRange,
  appointmentEndTime,
  formatDate,
  formatDuration,
  formatTime,
  minutes,
  nextAppointment,
  recoveryStats,
  relativeTime,
  runReminders,
  shiftDate,
  startOf,
  toTime,
  transitionAppointment,
  upcomingByDay,
  initialsOf,
  type Appointment,
  type AttentionItem,
} from "@/lib/bookslot";
import { NewAppointmentButton } from "./appointment-form";
import { AnimatedList, AnimatedNumber } from "./motion";
import { useDemo } from "./provider";
import { useAppointmentMutation } from "./use-appointment-mutation";
import { TimeLens } from "./time-lens";
import { Avatar, PageHeader, RescueMark, StatusBadge } from "./ui";
import { useOverviewPage } from "./use-overview-page";
import type { CalendarRecord } from "@/lib/bookslot/calendar-read";

const attentionIcons = {
  clock: Clock3,
  shield: ShieldCheck,
  refresh: RefreshCw,
  bell: Bell,
  user: UserRound,
};

export function Overview() {
  const demo = useDemo();
  const mutate = useAppointmentMutation();
  const { today, now, owner, events, select, run, persistentWorkspace: live } = demo;
  const [weekDetail, setWeekDetail] = useState<string | null>(null);
  const [date, setDate] = useState<string | null>(null);
  const day = date ?? today.date;
  const remote = useOverviewPage(live?.id, live?.eventCursor, day, Math.floor(now / 60000));
  const project = (record: CalendarRecord): Appointment => ({
    ...record,
    serverId: record.id,
    id: live?.localIdFor?.(record.id) || 0,
    initials: initialsOf(record.name),
    email: "",
    notes: "",
    createdAt: 0,
    color: "lavender",
    source: "customer",
    history: [],
  });
  const appointments = live ? (remote.page?.appointments || []).map(project) : demo.appointments;
  const isToday = day === today.date;
  const list = dayAppointments(appointments, day);
  const count = live ? remote.page?.day.count || 0 : list.length;
  const range = dayRange({ ...demo, appointments }, [day]);
  if (live && remote.page?.day.firstMinute !== null && remote.page?.day.firstMinute !== undefined)
    range.start = Math.min(range.start, Math.floor(remote.page.day.firstMinute / 60) * 60);
  if (live && remote.page?.day.lastMinute !== null && remote.page?.day.lastMinute !== undefined)
    range.end = Math.max(range.end, Math.ceil(remote.page.day.lastMinute / 60) * 60);
  const span = range.end - range.start;
  const hours = Array.from({ length: span / 60 + 1 }, (_, i) =>
    formatTime(toTime(range.start + i * 60)).replace(":00", ""),
  );
  const { current, upcoming } = live
    ? {
        current: remote.page?.current ? project(remote.page.current) : undefined,
        upcoming: remote.page?.upcoming ? project(remote.page.upcoming) : undefined,
      }
    : nextAppointment(appointments, today);
  const next = current ?? upcoming;
  const rest = live
    ? (remote.page?.rest || []).map(project)
    : list
        .filter(
          (a) => a.id !== next?.id && (!isToday || minutes(a.time) + a.duration > today.minutes),
        )
        .slice(0, 5);
  const attention = attentionItems(demo, today, now).filter(
    (item) => !live || item.target.type !== "reminders",
  );
  const stats = recoveryStats(demo);
  const attended = live
    ? remote.page?.attendance || { attended: 0, missed: 0, rate: null }
    : attendance(appointments);
  const capacity = capacityMinutes(demo, day);
  const booked = live ? remote.page?.day.bookedMinutes || 0 : bookedMinutes(appointments, day);
  const week = live
    ? (remote.page?.week || []).map((day) => ({
        ...day,
        label: formatDate(day.date, "weekday").slice(0, 2),
      }))
    : upcomingByDay(appointments, today.date);
  const busiest = Math.max(1, ...week.map((d) => d.count));
  const greeting =
    today.minutes < 12 * 60
      ? "Good morning"
      : today.minutes < 18 * 60
        ? "Good afternoon"
        : "Good evening";
  const nowPosition = ((today.minutes - range.start) / span) * 100;

  function act(item: AttentionItem) {
    if (item.target.type === "appointment") select(item.target.id);
    if (item.target.type === "reminders")
      run(runReminders, {
        success: "Simulated reminders sent. Customers still need to reconfirm.",
      });
  }

  if (live && remote.loading)
    return (
      <p className="empty-state" role="status">
        Loading workspace overview…
      </p>
    );
  if (live && remote.error && !remote.page)
    return (
      <div className="empty-state" role="alert">
        <p>{remote.error}</p>
        <button className="button" onClick={remote.retry}>
          Refresh overview
        </button>
      </div>
    );

  return (
    <>
      {live && remote.error && (
        <div className="inset-panel" role="alert">
          Overview refresh failed. Showing the last confirmed figures. {remote.error}{" "}
          <button className="button compact" onClick={remote.retry}>
            Refresh overview
          </button>
        </div>
      )}
      <PageHeader
        eyebrow="YOUR DAY AT A GLANCE"
        title={`${greeting}${owner.trim() ? ", " + owner.split(" ")[0] : ""}`}
        description={
          count
            ? `${count} appointment${count === 1 ? "" : "s"} on ${isToday ? "today’s" : "this day’s"} schedule.`
            : "Nothing is booked for this day yet."
        }
      >
        <Link to="/book" search={live ? { business: live.id } : {}} className="button">
          <ArrowUpRight size={16} />
          View booking page
        </Link>
        <NewAppointmentButton defaults={{ date: day }} />
      </PageHeader>

      <section className="metrics-section" aria-label="Workspace figures">
        <div className="metrics-grid">
          <div className="metric">
            <span>
              Attendance rate{live ? " · all records" : ""}{" "}
              <UsersRound size={15} aria-hidden="true" />
            </span>
            <div>
              <strong>
                {attended.rate === null ? "—" : <AnimatedNumber value={attended.rate} />}
                {attended.rate !== null && <span>%</span>}
              </strong>
            </div>
            <div className="utilization-bar">
              <i style={{ width: `${attended.rate ?? 0}%` }} />
            </div>
            <small>
              {attended.attended} attended · {attended.missed} no-show
              {attended.missed === 1 ? "" : "s"} recorded
            </small>
          </div>
          <div className="metric">
            <span>
              Calendar utilisation <CalendarDays size={15} aria-hidden="true" />
            </span>
            <div>
              <strong>
                <AnimatedNumber
                  value={capacity ? Math.min(100, Math.round((booked / capacity) * 100)) : 0}
                />
                <span>%</span>
              </strong>
            </div>
            <div className="utilization-bar">
              <i style={{ width: `${capacity ? Math.min(100, (booked / capacity) * 100) : 0}%` }} />
            </div>
            <small>
              {formatDuration(booked)} booked of {formatDuration(capacity)} on{" "}
              {isToday ? "today" : formatDate(day, "short")}
            </small>
          </div>
          {!live && (
            <div className="metric">
              <span>
                Recovered appointments <RefreshCw size={15} aria-hidden="true" />
              </span>
              <div>
                <strong>
                  <AnimatedNumber value={stats.recovered} />
                </strong>
              </div>
              <div className="rescue-dots" aria-hidden="true">
                {Array.from({ length: 12 }, (_, i) => (
                  <i className={i < stats.recovered ? "filled" : ""} key={i} />
                ))}
              </div>
              <small>
                {stats.returned} returned to availability · {stats.declined + stats.expired} offers
                not taken
              </small>
            </div>
          )}
          {live && (
            <div className="metric">
              <span>
                Recovered appointments <RefreshCw size={15} aria-hidden="true" />
              </span>
              <strong aria-label="Open Slot Recovery Center for live totals">—</strong>
              <small>Live recovery totals are available in Slot Recovery Center.</small>
            </div>
          )}
          <div className="metric">
            <span>
              Next 7 days <Clock3 size={15} aria-hidden="true" />
            </span>
            <div>
              <strong>
                <AnimatedNumber value={week.reduce((sum, d) => sum + d.count, 0)} />
              </strong>
              <span className="metric-next">appointments</span>
            </div>
            <div
              className="booking-days"
              role="group"
              aria-label={week.map((d) => `${formatDate(d.date, "weekday")} ${d.count}`).join(", ")}
            >
              {week.map((d) => (
                <div
                  key={d.date}
                  tabIndex={0}
                  aria-label={`${formatDate(d.date, "weekday")} · ${d.count} booked`}
                  onMouseEnter={() =>
                    setWeekDetail(`${formatDate(d.date, "weekday")} · ${d.count} booked`)
                  }
                  onMouseLeave={() => setWeekDetail(null)}
                  onFocus={() =>
                    setWeekDetail(`${formatDate(d.date, "weekday")} · ${d.count} booked`)
                  }
                  onBlur={() => setWeekDetail(null)}
                >
                  <i style={{ height: 4 + (d.count / busiest) * 24 }} />
                  <span>{d.label}</span>
                </div>
              ))}
            </div>
            <span className="booking-days-detail">{weekDetail ?? "Booked from today onwards"}</span>
          </div>
        </div>
      </section>

      <div className="day-strip">
        <div>
          <CalendarDays size={17} aria-hidden="true" />
          <strong>{formatDate(day, "full")}</strong>
          {isToday && <span className="today-pill">Today</span>}
          <button
            className="icon-button"
            aria-label="Previous day"
            onClick={() => setDate(shiftDate(day, -1))}
          >
            <ChevronLeft size={17} />
          </button>
          <button
            className="icon-button"
            aria-label="Next day"
            onClick={() => setDate(shiftDate(day, 1))}
          >
            <ChevronRight size={17} />
          </button>
          {!isToday && (
            <button className="text-button" onClick={() => setDate(null)}>
              Back to today
            </button>
          )}
        </div>
        <span>
          <span className="tiny-dot" />
          {demo.prefs.timezone.replace("_", " ")}
        </span>
      </div>

      <div className="overview-grid">
        <div className="overview-primary">
          <section className="next-appointment" aria-label="Next appointment">
            <div className="next-copy">
              <span className="eyebrow">
                <span className="live-dot" />
                {current ? "HAPPENING NOW" : "UP NEXT"}
                {next && !current && (
                  <span className="in-minutes">{countdown(startOf(next) - today.abs)}</span>
                )}
              </span>
              {next ? (
                <>
                  <div className="next-person">
                    <Avatar name={next.initials} color="mint" />
                    <div>
                      <h2>{next.name}</h2>
                      <span>{next.service}</span>
                    </div>
                  </div>
                  <div className="next-meta">
                    <span>
                      <Clock3 size={15} aria-hidden="true" />
                      {next.date === today.date ? "" : `${formatDate(next.date, "medium")} · `}
                      {formatTime(next.time)} –{" "}
                      {formatTime(appointmentEndTime(next, demo.prefs.timezone))}
                    </span>
                    <span className="next-dot">·</span>
                    <span>{next.duration} min</span>
                  </div>
                  <div className="next-staff">
                    <span>with {next.staff}</span>
                    <StatusBadge status={next.status} />
                  </div>
                  <div className="next-actions">
                    {next.status === "In progress" && (
                      <button
                        className="button primary"
                        disabled={
                          !!demo.persistentWorkspace &&
                          (!demo.persistentWorkspace.canWrite || demo.persistentWorkspace.saving)
                        }
                        onClick={() =>
                          mutate(
                            next,
                            { kind: "appointment.status", status: "Completed" },
                            (s, t) => transitionAppointment(s, next.id, "Completed", "business", t),
                            "Appointment completed.",
                          )
                        }
                      >
                        <Check size={16} />
                        Complete
                      </button>
                    )}
                    {(next.status === "Confirmed" || next.status === "Awaiting reconfirmation") &&
                      next.date === today.date && (
                        <button
                          className="button primary"
                          disabled={
                            !!demo.persistentWorkspace &&
                            (!demo.persistentWorkspace.canWrite || demo.persistentWorkspace.saving)
                          }
                          onClick={() =>
                            mutate(
                              next,
                              { kind: "appointment.status", status: "In progress" },
                              (s, t) =>
                                transitionAppointment(s, next.id, "In progress", "business", t),
                              `${next.name} checked in.`,
                            )
                          }
                        >
                          <Check size={16} />
                          Check in
                        </button>
                      )}
                    <button className="button" onClick={() => select(next.id)}>
                      View appointment <ArrowRight size={16} />
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <h2 className="next-empty">Nothing coming up</h2>
                  <p className="muted">New bookings from your booking page will appear here.</p>
                  <div className="next-actions">
                    <Link className="button" to="/book" search={live ? { business: live.id } : {}}>
                      Open booking page <ArrowRight size={16} />
                    </Link>
                  </div>
                </>
              )}
            </div>
            <ClockArt minutesNow={today.minutes} />
          </section>

          <section className="panel rhythm-panel" aria-label="Today's rhythm">
            <div className="section-heading">
              <div>
                <h2>
                  {isToday ? "Today’s rhythm" : "Day rhythm"}{" "}
                  <span className="subtle-count">
                    {count} appointment{count === 1 ? "" : "s"}
                  </span>
                </h2>
                <p>
                  {capacity
                    ? `${formatDuration(Math.max(0, capacity - booked))} of working time still open across the team.`
                    : "Closed on this day."}
                </p>
              </div>
              <Link className="text-button" to="/calendar" search={{ date: day }}>
                Open calendar <ArrowUpRight size={15} />
              </Link>
            </div>
            {live && count > list.length && (
              <p className="muted">
                Showing the first {list.length} appointments. Open the calendar to page through all{" "}
                {count}.
              </p>
            )}
            <div className="rhythm-hours" aria-hidden="true">
              {hours.map((h, i) => (
                <span key={i}>{h}</span>
              ))}
            </div>
            <div
              className="rhythm-track"
              style={{
                background: `repeating-linear-gradient(to right, var(--border) 0, var(--border) 1px, transparent 1px, transparent ${100 / (span / 60)}%)`,
              }}
            >
              <AnimatedList className="rhythm-slots">
                {list.map((a, i) => (
                  <button
                    key={a.id}
                    title={`${a.name} · ${formatTime(a.time)} · ${a.status}`}
                    aria-label={`${a.name}, ${a.service}, ${formatTime(a.time)}, ${a.status}`}
                    onClick={() => select(a.id)}
                    className={`rhythm-slot ${a.status === "Awaiting reconfirmation" || a.status === "Pending verification" ? "peach" : a.status === "Completed" ? "muted-slot" : a.status === "In progress" ? "lavender" : "mint"}`}
                    style={
                      {
                        left: `${((minutes(a.time) - range.start) / span) * 100}%`,
                        width: `${(a.duration / span) * 100}%`,
                        "--i": i,
                      } as CSSProperties
                    }
                  >
                    {a.duration >= 45 && <small>{a.initials}</small>}
                  </button>
                ))}
              </AnimatedList>
              {!list.length && (
                <span className="empty-rhythm">
                  An open day. New bookings appear here as they arrive.
                </span>
              )}
              {isToday && nowPosition >= 0 && nowPosition <= 100 && (
                <div className="rhythm-now" style={{ left: `${nowPosition}%` }}>
                  <span>{formatTime(toTime(today.minutes))}</span>
                  <i />
                </div>
              )}
            </div>
            <div className="rhythm-legend">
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
                <i className="muted-slot" />
                Completed
              </span>
            </div>
          </section>

          <section className="panel agenda-panel">
            <div className="section-heading">
              <div>
                <h2>{isToday ? "The rest of your day" : "Appointments this day"}</h2>
                <p>
                  {rest.length
                    ? "Select an appointment to see its details and history."
                    : "Nothing else is scheduled."}
                </p>
              </div>
              <Link to="/appointments" className="text-button">
                View all <ArrowRight size={15} />
              </Link>
            </div>
            {rest.length > 0 && (
              <div className="agenda-table">
                <div className="agenda-table-head" aria-hidden="true">
                  <span>TIME</span>
                  <span>CUSTOMER & SERVICE</span>
                  <span>STATUS</span>
                  <span />
                </div>
                <AnimatedList>
                  {rest.map((a) => (
                    <button className="agenda-row" key={a.id} onClick={() => select(a.id)}>
                      <div className="agenda-time">
                        <strong>{formatTime(a.time)}</strong>
                        <small>{a.duration} minutes</small>
                      </div>
                      <div className="agenda-person">
                        <Avatar name={a.initials} color={a.color} small />
                        <span>
                          <strong>{a.name}</strong>
                          <small>
                            {a.service} · {a.staff}
                          </small>
                        </span>
                      </div>
                      <StatusBadge status={a.status} />
                      <MoreHorizontal size={18} aria-hidden="true" />
                    </button>
                  ))}
                </AnimatedList>
              </div>
            )}
          </section>

          <section className="panel lens-panel">
            <div className="section-heading">
              <div>
                <h2>Time Lens</h2>
                <p>
                  Busy periods, gaps and staff load for{" "}
                  {isToday ? "today" : formatDate(day, "medium")}, calculated from your calendar.
                </p>
              </div>
            </div>
            <TimeLens date={day} />
          </section>
        </div>

        <div className="overview-secondary">
          <section className="panel attention-panel">
            <div className="section-heading">
              <div>
                <h2>
                  Needs attention{" "}
                  {attention.length > 0 && (
                    <span className="attention-count">{attention.length}</span>
                  )}
                </h2>
                <p>
                  {attention.length
                    ? "Things only you can decide."
                    : live
                      ? "Live recovery and delivery queues have their own views."
                      : "Nothing is waiting on you."}
                </p>
              </div>
            </div>
            <AnimatedList>
              {attention.slice(0, 5).map((item) => {
                const Icon = attentionIcons[item.icon];
                return (
                  <div className="attention-item" key={item.id}>
                    <span className={`attention-icon ${item.tone}`}>
                      <Icon size={18} aria-hidden="true" />
                    </span>
                    <div>
                      <strong>{item.title}</strong>
                      <p>{item.detail}</p>
                      {item.target.type === "link" ? (
                        <Link className="text-button" to={item.target.to}>
                          {item.action} <ArrowRight size={14} />
                        </Link>
                      ) : (
                        <button className="text-button" onClick={() => act(item)}>
                          {item.action} <ArrowRight size={14} />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </AnimatedList>
            {!attention.length && !live && (
              <div className="attention-item">
                <span className="attention-icon mint">
                  <Check size={18} aria-hidden="true" />
                </span>
                <div>
                  <strong>All clear</strong>
                  <p>Reconfirmations, verifications and offers are up to date.</p>
                </div>
              </div>
            )}
            {!attention.length && live && (
              <div className="attention-item">
                <span className="attention-icon lavender">
                  <RefreshCw size={18} aria-hidden="true" />
                </span>
                <div>
                  <strong>Review live recovery status</strong>
                  <p>
                    Waitlist offers and reconfirmation delivery are tracked in their workspace
                    views.
                  </p>
                  <div className="manage-actions">
                    <Link className="text-button" to="/waitlist">
                      Slot Recovery Center <ArrowRight size={14} />
                    </Link>
                    <Link className="text-button" to="/reconfirmation">
                      Reconfirmation <ArrowRight size={14} />
                    </Link>
                  </div>
                </div>
              </div>
            )}
          </section>

          {!live && (
            <section className="recovery-highlight">
              <div className="recovery-top">
                <span className="recovery-icon">
                  <RescueMark
                    waiting={stats.open > 0 && !stats.recovered}
                    pulseKey={stats.recovered}
                  />
                </span>
                <span className="recovery-pill">SLOT RESCUE</span>
              </div>
              <h2>
                {stats.open
                  ? `${stats.open} released slot${stats.open === 1 ? "" : "s"} waiting.`
                  : "No slots waiting."}
              </h2>
              <p>
                {stats.active
                  ? `${stats.active} offer${stats.active === 1 ? " is" : "s are"} out to waiting customers.`
                  : `${demo.waitlist.length} customer${demo.waitlist.length === 1 ? "" : "s"} on the waitlist.`}
              </p>
              <div className="recovery-number">
                <strong>
                  <AnimatedNumber value={stats.recovered} />
                </strong>
                <span>
                  appointment{stats.recovered === 1 ? "" : "s"} recovered
                  <br />
                  <small>{formatDuration(stats.recoveredMinutes)} of time refilled</small>
                </span>
              </div>
              <Link to="/waitlist">
                Open recovery center <ArrowRight size={17} />
              </Link>
            </section>
          )}
          {live && (
            <section className="recovery-highlight">
              <div className="recovery-top">
                <span className="recovery-icon">
                  <RescueMark waiting={false} pulseKey={0} />
                </span>
                <span className="recovery-pill">SLOT RESCUE</span>
              </div>
              <h2>Open recovery status</h2>
              <p>View released times, waitlist matches and offer history in the live queue.</p>
              <Link to="/waitlist">
                Open recovery center <ArrowRight size={17} />
              </Link>
            </section>
          )}

          <section className="panel pulse-panel">
            <div className="section-heading">
              <h2>Booking pulse</h2>
            </div>
            <AnimatedList className="pulse-list">
              {!live &&
                events.slice(0, 5).map((event) => (
                  <div key={event.id}>
                    <span
                      className={`pulse-event-icon ${event.kind === "recovery" ? "lavender" : "mint"}`}
                    >
                      {event.kind === "recovery" ? (
                        <RefreshCw size={13} aria-hidden="true" />
                      ) : event.kind === "reminder" ? (
                        <Bell size={13} aria-hidden="true" />
                      ) : (
                        <Check size={13} aria-hidden="true" />
                      )}
                    </span>
                    <p>
                      {event.text}
                      <small>{relativeTime(event.at, now)}</small>
                    </p>
                  </div>
                ))}
            </AnimatedList>
            {live ? (
              <p className="muted panel-empty">
                Live appointment activity is available in each record's history.
              </p>
            ) : !events.length ? (
              <p className="muted panel-empty">
                Activity from bookings, changes and recoveries appears here.
              </p>
            ) : null}
          </section>
        </div>
      </div>
    </>
  );
}

function countdown(mins: number) {
  if (mins < 60) return `IN ${Math.max(0, mins)} MIN`;
  if (mins < 1440) return `IN ${Math.floor(mins / 60)} H ${mins % 60} MIN`;
  const days = Math.floor(mins / 1440);
  return `IN ${days} DAY${days === 1 ? "" : "S"}`;
}

/** The illustrated clock, with hands that follow the business's local time. */
function ClockArt({ minutesNow }: { minutesNow: number }) {
  return (
    <div className="clock-art" aria-hidden="true">
      <div className="clock-orbit orbit-one" />
      <div className="clock-orbit orbit-two" />
      <div className="clock-face">
        <span className="clock-twelve">12</span>
        <span className="clock-three">3</span>
        <span className="clock-six">6</span>
        <span className="clock-nine">9</span>
        {Array.from({ length: 12 }, (_, i) => (
          <i key={i} style={{ transform: `rotate(${i * 30}deg)` }} />
        ))}
        <div className="clock-hand hour" style={{ transform: `rotate(${minutesNow / 2}deg)` }} />
        <div className="clock-hand minute" style={{ transform: `rotate(${minutesNow * 6}deg)` }} />
        <div className="clock-center" />
      </div>
    </div>
  );
}
