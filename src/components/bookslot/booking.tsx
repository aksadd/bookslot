import { useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent } from "react";
import { Link, useRouterState } from "@tanstack/react-router";
import {
  ArrowLeft,
  ArrowRight,
  CalendarDays,
  CalendarPlus,
  Check,
  Clock3,
  Mail,
  MapPin,
  ShieldCheck,
  Users,
  Video,
} from "lucide-react";
import { toast } from "sonner";
import {
  bookAppointment,
  endTime,
  formatDate,
  formatTime,
  effectiveReconfirmationPolicy,
  joinWaitlist,
  staffFor,
  toICS,
  type Appointment,
  type Preferences,
  type Service,
} from "@/lib/bookslot";
import { StepView, SuccessCheck } from "./motion";
import { useDemo } from "./provider";
import { SlotPicker } from "./slot-picker";
import { Brand, DemoNote, Field, LoadingScreen, StatusBadge } from "./ui";
import { ThemeBoundary, useDeviceDark } from "@/components/theme-boundary";
import { PublicBookingProvider } from "./public-booking-provider";

export const DEMO_CODE = "123456";
const EMAIL = /^\S+@\S+\.\S+$/;

/** Black or white text, whichever reads better on the chosen brand accent. */
function readableOn(hex: string) {
  const value = hex.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(value.slice(i, i + 2), 16) / 255);
  const luminance = 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
  return luminance > 0.6 ? "#1c1a2e" : "#ffffff";
}

export function brandStyle(prefs: Preferences): CSSProperties {
  return {
    "--primary": prefs.accent,
    "--primary-foreground": readableOn(prefs.accent),
  } as CSSProperties;
}

export const themeClass = (prefs: Preferences, deviceDark = false) =>
  prefs.appearance === "Dark" || (prefs.appearance === "Auto" && deviceDark)
    ? "dark"
    : "theme-light";

export function downloadCalendarFile(
  a: Appointment,
  timezone: string,
  business: string,
  location: string,
  reference?: string,
) {
  const url = URL.createObjectURL(
    new Blob([toICS(a, timezone, business, location, undefined, reference)], {
      type: "text/calendar;charset=utf-8",
    }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = "bookslot-appointment.ics";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export function PublicHeader({ business }: { business?: string }) {
  const { live } = useDemo();
  return (
    <header className="public-header">
      <Link to="/welcome" aria-label="Bookslot home">
        <Brand />
      </Link>
      {business && <span className="public-header-business">{business}</span>}
      <nav aria-label="Booking">
        <Link to="/book" search={live ? { business: live.organizationId } : {}}>
          Book
        </Link>
      </nav>
    </header>
  );
}

/** Who the business is and what the customer agrees to. Shared by booking and its Studio preview. */
export function BusinessProfile({ service }: { service?: Service | undefined }) {
  const { business, industry, prefs } = useDemo();
  const reconfirmation = effectiveReconfirmationPolicy(prefs, service?.reconfirmation);
  return (
    <aside className="booking-business">
      <div className="bloom-monogram" aria-hidden="true">
        {business.trim().charAt(0).toLowerCase() || "b"}
        <span>✳</span>
      </div>
      <span className="eyebrow">{industry.toUpperCase()}</span>
      <h1>{business}</h1>
      <p>{prefs.welcome}</p>
      <ul className="business-details">
        {prefs.address && (
          <li>
            <MapPin size={17} aria-hidden="true" />
            <span>{prefs.address}</span>
          </li>
        )}
        {prefs.contact && (
          <li>
            <Mail size={17} aria-hidden="true" />
            <span>
              {prefs.contact}
              {prefs.phone ? ` · ${prefs.phone}` : ""}
            </span>
          </li>
        )}
        <li>
          <Clock3 size={17} aria-hidden="true" />
          <span>Times shown in {prefs.timezone.replace("_", " ")}</span>
        </li>
      </ul>
      <div className="booking-policy">
        <h2>
          <ShieldCheck size={18} aria-hidden="true" />
          Booking policy
        </h2>
        <ul>
          <li>
            Book at least {prefs.notice} hour{prefs.notice === 1 ? "" : "s"} ahead, up to{" "}
            {prefs.advance} days in advance.
          </li>
          <li>
            Reschedule or cancel online until {prefs.cancellation} hours before your appointment.
          </li>
          {reconfirmation.enabled ? (
            <li>
              We may ask you to reconfirm {reconfirmation.reminder} hours before. Please answer at
              least {reconfirmation.deadline} hours before your appointment
              {reconfirmation.autoRelease && !reconfirmation.manualReview
                ? "; unconfirmed appointments may be released to the waitlist after the grace period."
                : "."}
            </li>
          ) : (
            <li>No automated reconfirmation reminders are sent for this service.</li>
          )}
        </ul>
      </div>
    </aside>
  );
}

type Step = "service" | "time" | "details" | "verify" | "review";
const headings: Record<Step, [string, string]> = {
  service: ["What would you like to book?", "Choose a service to see available times."],
  time: ["Pick a specialist and a time", "Only times that are genuinely free are shown."],
  details: ["Your details", "No account needed — just enough to hold your appointment."],
  verify: ["Confirm your email", "A quick check so the business knows the booking is yours."],
  review: ["Check and confirm", "Make sure everything looks right."],
};

type BookingProps = { preview?: boolean; onPreviewStepChange?: (() => void) | undefined };
export function Booking({ preview = false, onPreviewStepChange }: BookingProps) {
  const businessId = useRouterState({
    select: (state) => (state.location.search as Record<string, unknown>)["business"],
  });
  if (!preview && typeof businessId === "string")
    return (
      <PublicBookingProvider key={businessId} id={businessId}>
        <BookingSurface preview={false} />
      </PublicBookingProvider>
    );
  return <BookingSurface preview={preview} onPreviewStepChange={onPreviewStepChange} />;
}
function BookingSurface({ preview, onPreviewStepChange }: BookingProps & { preview: boolean }) {
  const { prefs } = useDemo();
  const deviceDark = useDeviceDark();
  return (
    <ThemeBoundary className={themeClass(prefs, deviceDark)} style={brandStyle(prefs)}>
      <BookingContent
        preview={preview}
        deviceDark={deviceDark}
        onPreviewStepChange={onPreviewStepChange}
      />
    </ThemeBoundary>
  );
}

function BookingContent({
  preview,
  deviceDark,
  onPreviewStepChange,
}: BookingProps & { preview: boolean; deviceDark: boolean }) {
  const demo = useDemo();
  const { business, services, staff, prefs, appointments, run, hydrated, live } = demo;
  const [step, setStep] = useState<Step>("service");
  const previousStep = useRef(step);
  useEffect(() => {
    if (previousStep.current !== step && preview) onPreviewStepChange?.();
    previousStep.current = step;
  }, [step, preview, onPreviewStepChange]);
  const [serviceName, setServiceName] = useState("");
  const [staffName, setStaffName] = useState("");
  const [pick, setPick] = useState({ date: "", time: "" });
  const [details, setDetails] = useState({ name: "", email: "", phone: "", notes: "" });
  const [code, setCode] = useState("");
  const [verified, setVerified] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [error, setError] = useState("");
  const [bookedId, setBookedId] = useState<number | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const confirming = useRef(false);

  const list = useMemo(() => {
    const order = (name: string) => {
      const i = prefs.serviceOrder.indexOf(name);
      return i < 0 ? 999 : i;
    };
    return services
      .filter((s) => s.enabled !== false)
      .sort((a, b) => order(a.name) - order(b.name));
  }, [services, prefs.serviceOrder]);
  const service = list.find((s) => s.name === serviceName);
  const team = staffFor(service, staff);
  const steps: Step[] = prefs.verification
    ? ["service", "time", "details", "verify", "review"]
    : ["service", "time", "details", "review"];
  const index = steps.indexOf(step);
  const booked = appointments.find((a) => a.id === bookedId);
  const go = (to: Step) => {
    setError("");
    setStep(to);
  };

  function next() {
    if (step === "service" && !service) return setError("Choose a service to continue.");
    if (step === "time" && !pick.time)
      return setError("Choose a date and one of the available times.");
    if (step === "details") {
      if (details.name.trim().length < 2) return setError("Enter your full name.");
      if (!EMAIL.test(details.email.trim()))
        return setError("Enter a valid email address, for example name@example.com.");
    }
    if (step === "verify") {
      if (code.trim() !== DEMO_CODE)
        return setError(`That code is not right. For this demonstration, enter ${DEMO_CODE}.`);
      setVerified(true);
    }
    const target = steps[index + 1];
    if (target) go(target);
  }

  async function confirm() {
    if (!service || preview) return;
    if (!accepted) return setError("Please accept the booking policy to continue.");
    if (confirming.current) return;
    confirming.current = true;
    setSubmitting(true);
    const input = {
      ...details,
      service: service.name,
      staff: staffName,
      date: pick.date,
      time: pick.time,
      source: "customer",
      verified: verified || !prefs.verification,
    } as const;
    try {
      const result = live
        ? await live.book(input)
        : run((s, now) => bookAppointment(s, input, now), { quiet: true });
      if (result.error) return setError(result.error);
      setBookedId(result.id ?? null);
      toast.success("Your appointment is booked.");
    } catch {
      setError("The booking request could not be completed. Please try again.");
    } finally {
      confirming.current = false;
      setSubmitting(false);
    }
  }

  function restart() {
    live?.restart();
    setStep("service");
    setServiceName("");
    setStaffName("");
    setPick({ date: "", time: "" });
    setCode("");
    setVerified(false);
    setAccepted(false);
    setBookedId(null);
    setError("");
  }

  function joinList(event: FormEvent) {
    event.preventDefault();
    if (!service || preview) return;
    const result = run(
      (s, now) =>
        joinWaitlist(
          s,
          { name: details.name, email: details.email, service: service.name, staff: staffName },
          now,
        ),
      { quiet: true },
    );
    if (result.error) return setError(result.error);
    setError("");
    setWaiting(false);
    toast.success(`You are on the waitlist for ${service.name}.`);
  }

  // Saved workspace data is read in the browser; wait for it so the page never flashes sample content.
  if (!hydrated && !preview)
    return (
      <div data-testid="booking-loading">
        <LoadingScreen label="Opening the booking page…" />
      </div>
    );

  return (
    <div
      className={`booking-root ${themeClass(prefs, deviceDark)} ${preview ? "is-preview" : ""}`}
      style={brandStyle(prefs)}
      data-testid={hydrated ? "booking-ready" : "booking-loading"}
    >
      {!preview && <PublicHeader business={business} />}
      <main className="booking-layout">
        <BusinessProfile service={service} />
        <section className="booking-card" aria-live="polite">
          {booked ? (
            <Confirmation appointment={booked} service={service} onRestart={restart} />
          ) : (
            <>
              <ol
                className="booking-progress"
                aria-label="Booking steps"
                style={{ "--at": index, "--steps": steps.length } as CSSProperties}
              >
                {steps.map((s, i) => (
                  <li
                    key={s}
                    aria-label={`${i + 1}. ${s}`}
                    className={i === index ? "current" : i < index ? "done" : ""}
                    aria-current={i === index ? "step" : undefined}
                  >
                    <b>{i < index ? <Check size={12} aria-hidden="true" /> : i + 1}</b>
                    <span>
                      {
                        {
                          service: "Service",
                          time: "Time",
                          details: "Details",
                          verify: "Verify",
                          review: "Review",
                        }[s]
                      }
                    </span>
                  </li>
                ))}
              </ol>
              <StepView id={step} index={index} manageFocus={!preview}>
                <div className="booking-step-heading">
                  <h2>{headings[step][0]}</h2>
                  <p>{headings[step][1]}</p>
                </div>

                {step === "service" && (
                  <div
                    className={`service-options ${prefs.presentation}`}
                    role="radiogroup"
                    aria-label="Services"
                  >
                    {list.map((s) => (
                      <ServiceOption
                        key={s.name}
                        service={s}
                        chosen={serviceName === s.name}
                        showPrice={prefs.showPrices}
                        onChoose={() => {
                          setServiceName(s.name);
                          setStaffName("");
                          setPick({ date: "", time: "" });
                          setError("");
                        }}
                      />
                    ))}
                    {!list.length && (
                      <p className="inset-panel">
                        {business} is not taking online bookings right now. Please get in touch with
                        the business directly.
                      </p>
                    )}
                  </div>
                )}

                {step === "time" && service && (
                  <>
                    {team.length > 1 && (
                      <div className="staff-options" role="radiogroup" aria-label="Specialist">
                        <button
                          type="button"
                          role="radio"
                          aria-checked={!staffName}
                          className={!staffName ? "chosen" : ""}
                          onClick={() => {
                            setStaffName("");
                            setPick({ date: "", time: "" });
                          }}
                        >
                          <Users size={16} aria-hidden="true" />
                          <span>
                            Any specialist<small>First available</small>
                          </span>
                        </button>
                        {team.map((member) => (
                          <button
                            type="button"
                            role="radio"
                            key={member.name}
                            aria-checked={staffName === member.name}
                            className={staffName === member.name ? "chosen" : ""}
                            onClick={() => {
                              setStaffName(member.name);
                              setPick({ date: "", time: "" });
                            }}
                          >
                            <span className={`avatar small ${member.color}`} aria-hidden="true">
                              {member.name
                                .split(" ")
                                .map((n) => n[0])
                                .join("")}
                            </span>
                            <span>
                              {member.name}
                              <small>{member.role}</small>
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                    {!team.length && (
                      <p className="inset-panel">
                        No specialist is available for this service right now.
                      </p>
                    )}
                    <SlotPicker
                      service={service}
                      staffName={staffName}
                      date={pick.date}
                      time={pick.time}
                      audience="customer"
                      onChange={(value) => {
                        setPick(value);
                        setError("");
                      }}
                    />
                    <p className="muted booking-footnote">
                      {service.duration} minutes
                      {service.buffer
                        ? ` · ${service.buffer} minutes are kept free afterwards`
                        : ""}{" "}
                      · {service.location}
                    </p>
                    {!preview &&
                      !live &&
                      (waiting ? (
                        <form className="inset-panel waitlist-form" onSubmit={joinList} noValidate>
                          <h3>Join the waitlist for {service.name}</h3>
                          <p className="muted">
                            If a matching appointment is cancelled, you may be offered the time.
                          </p>
                          <div className="form-row">
                            <Field label="Full name">
                              <input
                                value={details.name}
                                autoComplete="name"
                                maxLength={200}
                                dir="auto"
                                onChange={(e) => setDetails({ ...details, name: e.target.value })}
                              />
                            </Field>
                            <Field label="Email address">
                              <input
                                type="email"
                                value={details.email}
                                autoComplete="email"
                                maxLength={320}
                                onChange={(e) => setDetails({ ...details, email: e.target.value })}
                              />
                            </Field>
                          </div>
                          <button className="button" type="submit">
                            Join waitlist
                          </button>
                        </form>
                      ) : (
                        <button
                          type="button"
                          className="text-button"
                          onClick={() => setWaiting(true)}
                        >
                          No time that suits you? Join the waitlist <ArrowRight size={14} />
                        </button>
                      ))}
                  </>
                )}

                {step === "details" && (
                  <>
                    <Field label="Full name">
                      <input
                        autoComplete="name"
                        maxLength={200}
                        dir="auto"
                        value={details.name}
                        onChange={(e) => setDetails({ ...details, name: e.target.value })}
                        placeholder="Your full name"
                      />
                    </Field>
                    <Field
                      label="Email address"
                      hint={
                        live
                          ? "The business will use this to identify your booking. Save your reference on the next screen."
                          : "Used to find and manage your appointment."
                      }
                    >
                      <input
                        type="email"
                        autoComplete="email"
                        maxLength={320}
                        value={details.email}
                        onChange={(e) => {
                          setDetails({ ...details, email: e.target.value });
                          setVerified(false);
                        }}
                        placeholder="name@example.com"
                      />
                    </Field>
                    <Field label="Phone number (optional)">
                      <input
                        type="tel"
                        maxLength={50}
                        autoComplete="tel"
                        value={details.phone}
                        onChange={(e) => setDetails({ ...details, phone: e.target.value })}
                      />
                    </Field>
                    <Field label="Anything we should know? (optional)">
                      <textarea
                        maxLength={4000}
                        dir="auto"
                        value={details.notes}
                        onChange={(e) => setDetails({ ...details, notes: e.target.value })}
                      />
                    </Field>
                  </>
                )}

                {step === "verify" && (
                  <div className="verification-panel">
                    <ShieldCheck size={30} aria-hidden="true" />
                    <p>
                      In the finished product, a 6-digit code would be emailed to{" "}
                      <strong>{details.email}</strong>.
                    </p>
                    <DemoNote>
                      No email is sent in this demonstration. Use the code{" "}
                      <strong>{DEMO_CODE}</strong>.
                    </DemoNote>
                    <Field label="Verification code">
                      <input
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        maxLength={6}
                        value={code}
                        onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
                        placeholder="6 digits"
                      />
                    </Field>
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => {
                        setVerified(false);
                        go("review");
                      }}
                    >
                      Verify later — my booking will stay pending <ArrowRight size={14} />
                    </button>
                  </div>
                )}

                {step === "review" && service && (
                  <>
                    <dl className="booking-summary">
                      <div>
                        <dt>Service</dt>
                        <dd>
                          {service.name} · {service.duration} min
                        </dd>
                      </div>
                      <div>
                        <dt>When</dt>
                        <dd>
                          {formatDate(pick.date, "full")}
                          <br />
                          {formatTime(pick.time)} –{" "}
                          {formatTime(endTime(pick.time, service.duration))}
                        </dd>
                      </div>
                      <div>
                        <dt>With</dt>
                        <dd>{staffName || "First available specialist"}</dd>
                      </div>
                      <div>
                        <dt>Where</dt>
                        <dd>
                          {service.location === "Virtual"
                            ? "Online meeting"
                            : prefs.address || "In person"}
                        </dd>
                      </div>
                      <div>
                        <dt>For</dt>
                        <dd>
                          {details.name}
                          <br />
                          {details.email}
                        </dd>
                      </div>
                      {prefs.showPrices && (
                        <div>
                          <dt>Price</dt>
                          <dd>
                            €{service.price}{" "}
                            <small>shown for information — nothing is charged here</small>
                          </dd>
                        </div>
                      )}
                    </dl>
                    {prefs.verification && !verified && (
                      <p className="inset-panel">
                        Your email is not verified yet, so the booking will be held as{" "}
                        <strong>pending verification</strong>.
                      </p>
                    )}
                    <label className="check-label">
                      <input
                        type="checkbox"
                        checked={accepted}
                        onChange={(e) => {
                          setAccepted(e.target.checked);
                          setError("");
                        }}
                      />
                      <span>
                        I accept the booking policy, including the {prefs.cancellation}-hour
                        cancellation notice.
                      </span>
                    </label>
                  </>
                )}
              </StepView>

              {error && (
                <p className="error" role="alert">
                  {error}
                  {step === "review" && /time/i.test(error) && (
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => {
                        setPick({ date: pick.date, time: "" });
                        go("time");
                      }}
                    >
                      Choose another time
                    </button>
                  )}
                </p>
              )}
              <div className="booking-actions">
                {index > 0 && (
                  <button
                    type="button"
                    className="button"
                    disabled={submitting}
                    onClick={() => go(steps[index - 1] ?? "service")}
                  >
                    <ArrowLeft size={15} />
                    Back
                  </button>
                )}
                {step === "review" ? (
                  <button
                    type="button"
                    className="button primary"
                    disabled={preview || submitting}
                    onClick={() => void confirm()}
                  >
                    {preview
                      ? "Preview only"
                      : submitting
                        ? "Saving appointment…"
                        : "Confirm booking"}{" "}
                    <Check size={15} />
                  </button>
                ) : (
                  <button type="button" className="button primary" onClick={next}>
                    {step === "verify" ? "Verify and continue" : "Continue"}{" "}
                    <ArrowRight size={15} />
                  </button>
                )}
              </div>
            </>
          )}
        </section>
      </main>
      {!preview && (
        <footer className="public-footer">
          <span>
            Scheduling by{" "}
            <Link to="/welcome">
              <Brand />
            </Link>
          </span>
          <span>
            {live
              ? "Your details go to this business. Save your booking reference after you confirm. Only approved test addresses can receive appointment emails during staging."
              : "Demonstration booking page — no payment or message is sent."}
          </span>
        </footer>
      )}
    </div>
  );
}

export function ServiceOption({
  service,
  chosen,
  showPrice,
  onChoose,
}: {
  service: Service;
  chosen: boolean;
  showPrice: boolean;
  onChoose: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={chosen}
      className={`service-option ${chosen ? "chosen" : ""}`}
      onClick={onChoose}
    >
      <span className="service-option-copy">
        <strong>{service.name}</strong>
        {service.description && <span>{service.description}</span>}
        <small>
          <Clock3 size={13} aria-hidden="true" />
          {service.duration} min ·{" "}
          {service.location === "Virtual" ? (
            <>
              <Video size={13} aria-hidden="true" />
              Online
            </>
          ) : (
            "In person"
          )}
        </small>
      </span>
      <span className="service-option-side">
        {showPrice && <strong>€{service.price}</strong>}
        <span className="choice-circle" aria-hidden="true">
          {chosen && <Check size={13} />}
        </span>
      </span>
    </button>
  );
}

function Confirmation({
  appointment: a,
  service,
  onRestart,
}: {
  appointment: Appointment;
  service: Service | undefined;
  onRestart: () => void;
}) {
  const { business, prefs, live } = useDemo();
  const virtual = service?.location === "Virtual";
  return (
    <div className="confirmation">
      <SuccessCheck />
      <h2>
        {a.status === "Pending verification"
          ? `Almost there, ${a.name.split(" ")[0]}`
          : `You’re booked, ${a.name.split(" ")[0]}`}
      </h2>
      <p className="muted">
        {a.status === "Pending verification"
          ? "Your time is held. Verify your email from “My appointment” to confirm it."
          : `${business} looks forward to seeing you.`}
      </p>
      <div className="inset-panel confirmation-details">
        <StatusBadge status={a.status} />
        <h3>{a.service}</h3>
        <p>
          <CalendarDays size={15} aria-hidden="true" />
          {formatDate(a.date, "full")} · {formatTime(a.time)} –{" "}
          {formatTime(endTime(a.time, a.duration))}
        </p>
        <p>
          {virtual ? (
            <Video size={15} aria-hidden="true" />
          ) : (
            <MapPin size={15} aria-hidden="true" />
          )}
          {virtual ? "Online meeting" : prefs.address} · with {a.staff}
        </p>
      </div>
      <div className="confirmation-actions">
        {!live && (
          <Link className="button primary" to="/manage">
            Manage my appointment <ArrowRight size={16} />
          </Link>
        )}
        <button
          className="button"
          onClick={() =>
            downloadCalendarFile(
              a,
              prefs.timezone,
              business,
              virtual ? "Online meeting" : prefs.address,
              live?.reference,
            )
          }
        >
          <CalendarPlus size={16} />
          Add to calendar
        </button>
        {virtual && !live && (
          <Link className="button" to="/meeting" search={{ id: a.id }}>
            <Video size={16} />
            Meeting room
          </Link>
        )}
      </div>
      <button className="text-button" onClick={onRestart}>
        Book another appointment
      </button>
      {live ? (
        <p className="muted" style={{ overflowWrap: "anywhere" }}>
          Booking reference: {live.reference}. Contact {business}
          {prefs.contact ? ` at ${prefs.contact}` : ""} to request a private link for changes.
        </p>
      ) : (
        <Link className="text-button" to="/calendar" search={{ date: a.date }}>
          See it in the business calendar (demo) <ArrowRight size={14} />
        </Link>
      )}
    </div>
  );
}
