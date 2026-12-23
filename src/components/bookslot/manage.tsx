import { useState, type FormEvent } from "react";
import { Link, useRouterState } from "@tanstack/react-router";
import { PersistentManage } from "./persistent-manage";
import {
  ArrowRight,
  CalendarDays,
  CalendarPlus,
  Check,
  ChevronDown,
  Clock3,
  MapPin,
  RefreshCw,
  ShieldCheck,
  Video,
  XCircle,
} from "lucide-react";
import {
  customerCanChange,
  endTime,
  formatDate,
  formatTime,
  isUpcoming,
  joinWaitlist,
  reconfirmAppointment,
  reconfirmationPhase,
  rescheduleAppointment,
  respondToOffer,
  serviceOf,
  startOf,
  transitionAppointment,
  verifyAppointment,
  type Appointment,
} from "@/lib/bookslot";
import { ActivityTimeline } from "./appointment-drawer";
import { DEMO_CODE, PublicHeader, brandStyle, downloadCalendarFile, themeClass } from "./booking";
import { ThemeBoundary, useDeviceDark } from "@/components/theme-boundary";
import { AnimatedList, Collapse } from "./motion";
import { useDemo } from "./provider";
import { SlotPicker } from "./slot-picker";
import { Confirm, DemoNote, Field, LoadingScreen, StatusBadge, Tag } from "./ui";

/** The customer's own view of their appointments. Every action updates the business workspace too. */
export function Manage() {
  const business = useRouterState({
    select: (state) => (state.location.search as Record<string, unknown>)["business"],
  });
  const { prefs } = useDemo();
  const deviceDark = useDeviceDark();
  if (typeof business === "string") return <PersistentManage key={business} id={business} />;
  return (
    <ThemeBoundary className={themeClass(prefs, deviceDark)} style={brandStyle(prefs)}>
      <ManageContent deviceDark={deviceDark} />
    </ThemeBoundary>
  );
}

function ManageContent({ deviceDark }: { deviceDark: boolean }) {
  const demo = useDemo();
  const { appointments, waitlist, offers, activeCustomerId, business, prefs, hydrated, run, now } =
    demo;
  const [lookup, setLookup] = useState("");
  const [query, setQuery] = useState("");
  const [missing, setMissing] = useState(false);
  const active = appointments.find((a) => a.id === activeCustomerId);
  const email = lookup || active?.email || "";
  const mine = appointments
    .filter((a) => a.email === email)
    .sort(
      (a, b) =>
        Number(isUpcoming(b.status)) - Number(isUpcoming(a.status)) || startOf(a) - startOf(b),
    );
  const current = mine.find((a) => a.id === activeCustomerId) ?? mine[0];
  const myOffers = offers.filter((o) => o.email === email && o.status === "active");
  const myWaits = waitlist.filter((w) => w.email === email);
  const choose = (id: number | null) => run((s) => ({ state: { ...s, activeCustomerId: id } }));

  function find(event: FormEvent) {
    event.preventDefault();
    const value = query.trim().toLowerCase();
    const known =
      appointments.some((a) => a.email === value) || waitlist.some((w) => w.email === value);
    setMissing(!known);
    if (known) {
      setLookup(value);
      choose(appointments.find((a) => a.email === value && isUpcoming(a.status))?.id ?? null);
    }
  }

  if (!hydrated) return <LoadingScreen label="Finding your appointment…" />;

  return (
    <div
      className={`booking-root ${themeClass(prefs, deviceDark)}`}
      style={brandStyle(prefs)}
      data-testid="manage-ready"
    >
      <PublicHeader business={business} />
      <main className="manage-main">
        <h1>My appointment</h1>
        <p className="muted">
          Reconfirm, reschedule or cancel — your changes reach {business} straight away.
        </p>

        {!email ? (
          <section className="panel manage-card">
            <form onSubmit={find} noValidate>
              <h2>Find your appointment</h2>
              <Field
                label="The email address you booked with"
                {...(missing
                  ? {
                      error:
                        "No appointment was found for this email. Check the spelling or book a new appointment.",
                    }
                  : {})}
              >
                <input
                  type="email"
                  autoComplete="email"
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setMissing(false);
                  }}
                  placeholder="name@example.com"
                />
              </Field>
              <button className="button primary full" type="submit">
                Find appointment <ArrowRight size={15} />
              </button>
            </form>
            <DemoNote>
              This lookup is a demonstration and not secure account access. Try a sample customer:{" "}
              <button className="text-button" onClick={() => setQuery("demi@example.com")}>
                demi@example.com
              </button>{" "}
              or{" "}
              <button className="text-button" onClick={() => setQuery("candice@example.com")}>
                candice@example.com
              </button>
            </DemoNote>
            <Link className="text-button" to="/book">
              Book a new appointment <ArrowRight size={14} />
            </Link>
          </section>
        ) : (
          <>
            <AnimatedList className="manage-offers">
              {myOffers.map((offer) => {
                const slot = appointments.find((a) => a.id === offer.slotId);
                const left = Math.max(0, Math.ceil((offer.expiresAt - now) / 1000));
                if (!slot) return null;
                return (
                  <section className="panel manage-card offer-card" key={offer.id}>
                    <Tag tone="active">A slot opened up for you</Tag>
                    <h2>
                      {slot.service} · {formatDate(slot.date, "long")} at {formatTime(slot.time)}
                    </h2>
                    <p className="muted">
                      with {slot.staff}. This offer is held for you for another{" "}
                      <strong role="timer">
                        {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}
                      </strong>
                      .
                    </p>
                    <div className="manage-actions">
                      <button
                        className="button primary"
                        onClick={() => {
                          const r = run((s, t) => respondToOffer(s, offer.id, "accepted", t), {
                            success: "The appointment is yours.",
                          });
                          if (!r.error && r.id) choose(r.id);
                        }}
                      >
                        <Check size={16} />
                        Accept this time
                      </button>
                      <button
                        className="button"
                        onClick={() =>
                          run((s, t) => respondToOffer(s, offer.id, "declined", t), {
                            success: "Offer declined. You stay on the waitlist for other times.",
                          })
                        }
                      >
                        No thanks
                      </button>
                    </div>
                  </section>
                );
              })}
            </AnimatedList>

            {mine.length > 1 && (
              <div className="manage-switch" role="group" aria-label="Your appointments">
                {mine.slice(0, 6).map((a) => (
                  <button
                    key={a.id}
                    className={a.id === current?.id ? "chosen" : ""}
                    aria-pressed={a.id === current?.id}
                    onClick={() => choose(a.id)}
                  >
                    <strong>{formatDate(a.date, "medium")}</strong>
                    <small>
                      {a.service} · {a.status}
                    </small>
                  </button>
                ))}
              </div>
            )}

            {current ? (
              <AppointmentCard key={current.id} a={current} />
            ) : (
              <section className="panel manage-card">
                <h2>No appointments yet</h2>
                <p className="muted">{email} is on the waitlist but has no appointment.</p>
              </section>
            )}

            {myWaits.length > 0 && (
              <p className="inset-panel manage-wait">
                <RefreshCw size={15} aria-hidden="true" />
                You are on the waitlist for{" "}
                {myWaits.map((w) => w.service || "any service").join(", ")}. If a matching time
                opens up, the offer appears on this page.
              </p>
            )}
            <div className="manage-foot">
              <button
                className="text-button"
                onClick={() => {
                  setLookup("");
                  setQuery("");
                  choose(null);
                }}
              >
                Use a different email
              </button>
              <Link className="text-button" to="/book">
                Book another appointment <ArrowRight size={14} />
              </Link>
            </div>
          </>
        )}
      </main>
      <footer className="public-footer">
        <span>Demonstration page — no messages or payments are sent.</span>
      </footer>
    </div>
  );
}

function AppointmentCard({ a }: { a: Appointment }) {
  const demo = useDemo();
  const { prefs, today, business, run } = demo;
  const [mode, setMode] = useState<"view" | "reschedule">("view");
  const [pick, setPick] = useState({ date: a.date, time: "" });
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState("");
  const [history, setHistory] = useState(false);
  const service = serviceOf(demo, a);
  const virtual = service.location === "Virtual";
  const changeable = customerCanChange(a, prefs, today);
  const phase = reconfirmationPhase(a, prefs, today);

  return (
    <section className="panel manage-card">
      <StatusBadge status={a.status} />
      <h2>{a.service}</h2>
      <ul className="business-details">
        <li>
          <CalendarDays size={16} aria-hidden="true" />
          <span>{formatDate(a.date, "full")}</span>
        </li>
        <li>
          <Clock3 size={16} aria-hidden="true" />
          <span>
            {formatTime(a.time)} – {formatTime(endTime(a.time, a.duration))} ·{" "}
            {prefs.timezone.replace("_", " ")}
          </span>
        </li>
        <li>
          {virtual ? (
            <Video size={16} aria-hidden="true" />
          ) : (
            <MapPin size={16} aria-hidden="true" />
          )}
          <span>
            {virtual ? "Online meeting" : prefs.address} · with {a.staff}
          </span>
        </li>
      </ul>

      {a.status === "Pending verification" && (
        <form
          className="inset-panel"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (code !== DEMO_CODE)
              return setCodeError(
                `That code is not right. For this demonstration, enter ${DEMO_CODE}.`,
              );
            run((s, t) => verifyAppointment(s, a.id, "customer", t), {
              success: "Email verified. Your appointment is confirmed.",
            });
          }}
        >
          <h3>
            <ShieldCheck size={16} aria-hidden="true" /> Verify your email to confirm
          </h3>
          <Field
            label="Verification code"
            hint={`Demonstration: no email is sent. Use ${DEMO_CODE}.`}
            {...(codeError ? { error: codeError } : {})}
          >
            <input
              inputMode="numeric"
              maxLength={6}
              value={code}
              onChange={(e) => {
                setCode(e.target.value.replace(/\D/g, ""));
                setCodeError("");
              }}
            />
          </Field>
          <button className="button primary" type="submit">
            Verify
          </button>
        </form>
      )}

      {a.status === "Awaiting reconfirmation" && (
        <div className="inset-panel reconfirm-ask">
          <h3>Will you be there?</h3>
          <p className="muted">
            {business} asked you to reconfirm
            {phase === "awaiting"
              ? ` at least ${prefs.deadline} hours before your appointment.`
              : ". The deadline has passed — please answer now."}
          </p>
          <button
            className="button primary"
            onClick={() =>
              run((s, t) => reconfirmAppointment(s, a.id, "customer", t), {
                success: "Thank you — your attendance is confirmed.",
              })
            }
          >
            <Check size={16} />
            Yes, I’ll be there
          </button>
        </div>
      )}
      {a.status === "Confirmed" && a.reconfirmedAt && (
        <p className="inset-panel">
          <Check size={15} aria-hidden="true" /> You have reconfirmed this appointment. Nothing else
          to do.
        </p>
      )}

      {isUpcoming(a.status) && !changeable && (
        <p className="inset-panel">
          Online changes close {prefs.cancellation} hours before the appointment. To change or
          cancel now, contact {business}
          {prefs.contact ? ` at ${prefs.contact}` : " directly"}.
        </p>
      )}

      <div className="manage-actions">
        {changeable && (
          <button
            className="button"
            aria-expanded={mode === "reschedule"}
            onClick={() => setMode(mode === "view" ? "reschedule" : "view")}
          >
            <CalendarDays size={16} />
            Reschedule
          </button>
        )}
        {changeable && (
          <Confirm
            title="Cancel your appointment?"
            description={`Your ${a.service} on ${formatDate(a.date, "long")} will be cancelled and the time offered to someone on the waitlist.`}
            confirmLabel="Cancel appointment"
            onConfirm={() =>
              run((s, t) => transitionAppointment(s, a.id, "Cancelled", "customer", t), {
                success: "Your appointment is cancelled.",
              })
            }
          >
            <button className="button danger">
              <XCircle size={16} />
              Cancel appointment
            </button>
          </Confirm>
        )}
        {(isUpcoming(a.status) || a.status === "In progress") && (
          <button
            className="button"
            onClick={() =>
              downloadCalendarFile(
                a,
                prefs.timezone,
                business,
                virtual ? "Online meeting" : prefs.address,
              )
            }
          >
            <CalendarPlus size={16} />
            Add to calendar
          </button>
        )}
        {virtual && (isUpcoming(a.status) || a.status === "In progress") && (
          <Link className="button" to="/meeting" search={{ id: a.id }}>
            <Video size={16} />
            Open meeting room
          </Link>
        )}
        {a.status === "Cancelled" && (
          <button
            className="button"
            onClick={() =>
              run(
                (s, t) =>
                  joinWaitlist(
                    s,
                    { name: a.name, email: a.email, service: a.service, staff: "" },
                    t,
                  ),
                { success: `You are on the waitlist for ${a.service}.` },
              )
            }
          >
            <RefreshCw size={16} />
            Join the waitlist for {a.service}
          </button>
        )}
        {(a.status === "Cancelled" || a.status === "Completed" || a.status === "No-show") && (
          <Link className="button primary" to="/book">
            Book again <ArrowRight size={16} />
          </Link>
        )}
      </div>

      <Collapse open={mode === "reschedule" && changeable}>
        <div className="inset-panel reschedule-panel">
          <h3>Choose a new time with {a.staff}</h3>
          <SlotPicker
            service={{ ...service, duration: a.duration }}
            staffName={a.staff}
            date={pick.date}
            time={pick.time}
            excludeId={a.id}
            audience="customer"
            onChange={setPick}
          />
          <button
            className="button primary"
            disabled={!pick.time}
            onClick={() => {
              if (
                !run(
                  (s, t) => rescheduleAppointment(s, a.id, pick.date, pick.time, "customer", t),
                  { success: "Your appointment has been moved." },
                ).error
              )
                setMode("view");
            }}
          >
            Confirm new time
          </button>
        </div>
      </Collapse>

      <button
        className="text-button manage-history-toggle"
        aria-expanded={history}
        onClick={() => setHistory((v) => !v)}
      >
        Appointment history <ChevronDown size={15} aria-hidden="true" />
      </button>
      <Collapse open={history}>
        <div className="manage-history">
          <ActivityTimeline history={a.history} />
        </div>
      </Collapse>
    </section>
  );
}
