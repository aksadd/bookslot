import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowLeft, ArrowRight, Check, Clock3, MapPin } from "lucide-react";
import { completeOnboarding, defaultPreferences, type OnboardingAnswers } from "@/lib/bookslot";
import { WeeklyHours } from "./availability";
import { ServiceOption } from "./booking";
import { StepView, SuccessCheck } from "./motion";
import { useDemo } from "./provider";
import { TIMEZONES } from "./settings";
import { Brand, DemoNote, Field, NumberField, Toggle } from "./ui";
import { ThemeBoundary } from "@/components/theme-boundary";

const INDUSTRIES = [
  "Hair & beauty",
  "Health & wellness",
  "Consulting & coaching",
  "Education & tutoring",
  "Fitness",
  "Professional services",
  "Creative services",
  "Other",
];
const ACCENTS = ["#5f55b8", "#7c5cbf", "#2f7d6b", "#b45f3c", "#2d6ea8", "#33323d"];
const STEPS = ["Business", "Location", "First service", "Hours", "Policies", "Branding", "Done"];

const initial: OnboardingAnswers = {
  business: "",
  industry: INDUSTRIES[0] ?? "",
  owner: "",
  timezone: "Europe/Paris",
  address: "",
  service: {
    name: "",
    duration: 45,
    price: 50,
    location: "In person",
    buffer: 10,
    description: "",
  },
  weekly: defaultPreferences.weekly,
  cancellation: 24,
  notice: 2,
  reminder: 24,
  deadline: 2,
  verification: true,
  accent: ACCENTS[0] ?? "#5f55b8",
  welcome: "",
};

export function Onboarding() {
  return (
    <ThemeBoundary className="theme-light">
      <OnboardingContent />
    </ThemeBoundary>
  );
}

function OnboardingContent() {
  const { run, hydrated, onboarded, business } = useDemo();
  const [step, setStep] = useState(0);
  const [answers, setAnswers] = useState(initial);
  const [zones, setZones] = useState(TIMEZONES);
  const [error, setError] = useState("");
  const set = (change: Partial<OnboardingAnswers>) => {
    setAnswers((a) => ({ ...a, ...change }));
    setError("");
  };

  useEffect(() => {
    // Suggest the visitor's own time zone.
    const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!local) return;
    setZones((list) => (list.includes(local) ? list : [local, ...list]));
    setAnswers((a) => ({ ...a, timezone: local }));
  }, []);

  function validate() {
    if (step === 0 && (!answers.business.trim() || !answers.owner.trim()))
      return "Enter your business name and your own name.";
    if (step === 2 && !answers.service.name.trim()) return "Give your first service a name.";
    if (step === 3 && !Object.values(answers.weekly).some((d) => d.enabled))
      return "Open at least one day of the week.";
    if (step === 3 && Object.values(answers.weekly).some((d) => d.enabled && d.start >= d.end))
      return "Opening time must be before closing time.";
    if (step === 4 && answers.deadline >= answers.reminder)
      return "Send the reminder earlier than the reconfirmation deadline.";
    return "";
  }

  function next() {
    const problem = validate();
    if (problem) return setError(problem);
    if (step === 5) {
      const result = run(
        (s, t) =>
          completeOnboarding(
            s,
            {
              ...answers,
              welcome: answers.welcome.trim() || `Welcome to ${answers.business.trim()}.`,
            },
            t,
          ),
        { quiet: true },
      );
      if (result.error) return setError(result.error);
    }
    setError("");
    setStep(step + 1);
  }

  return (
    <div
      className="onboarding theme-light"
      data-testid={hydrated ? "onboarding-ready" : "onboarding-loading"}
    >
      <header className="public-header">
        <Link to="/welcome" aria-label="Bookslot home">
          <Brand />
        </Link>
        <nav>
          <Link to="/">Skip to the sample workspace</Link>
        </nav>
      </header>
      <main className="onboarding-main">
        <ol
          className="booking-progress"
          aria-label="Setup steps"
          style={{ "--at": step, "--steps": STEPS.length } as React.CSSProperties}
        >
          {STEPS.map((label, i) => (
            <li
              key={label}
              aria-label={`${i + 1}. ${label}`}
              className={i === step ? "current" : i < step ? "done" : ""}
              aria-current={i === step ? "step" : undefined}
            >
              <b>{i < step ? <Check size={12} aria-hidden="true" /> : i + 1}</b>
              <span>{label}</span>
            </li>
          ))}
        </ol>

        <section className="panel onboarding-card">
          <StepView id={step} index={step} manageFocus>
            {step === 0 && (
              <>
                <h1>Tell us about your business</h1>
                <p className="muted">
                  This appears on your booking page and across your workspace.
                </p>
                <Field label="Business name">
                  <input
                    autoFocus
                    value={answers.business}
                    onChange={(e) => set({ business: e.target.value })}
                    placeholder="For example, North Street Physio"
                  />
                </Field>
                <Field
                  label="Your name"
                  hint="You become the first team member customers can book."
                >
                  <input
                    autoComplete="name"
                    value={answers.owner}
                    onChange={(e) => set({ owner: e.target.value })}
                  />
                </Field>
                <Field label="Industry">
                  <select
                    value={answers.industry}
                    onChange={(e) => set({ industry: e.target.value })}
                  >
                    {INDUSTRIES.map((i) => (
                      <option key={i}>{i}</option>
                    ))}
                  </select>
                </Field>
              </>
            )}
            {step === 1 && (
              <>
                <h1>Where and when do you work?</h1>
                <p className="muted">Appointment times are shown in your business time zone.</p>
                <Field label="Business time zone">
                  <select
                    value={answers.timezone}
                    onChange={(e) => set({ timezone: e.target.value })}
                  >
                    {zones.map((z) => (
                      <option key={z} value={z}>
                        {z.replace("_", " ")}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Address or location" hint="Leave empty if you only work online.">
                  <input
                    autoComplete="street-address"
                    value={answers.address}
                    onChange={(e) => set({ address: e.target.value })}
                    placeholder="Street, city"
                  />
                </Field>
              </>
            )}
            {step === 2 && (
              <>
                <h1>Your first service</h1>
                <p className="muted">
                  You can add more later. Start with what you are booked for most.
                </p>
                <Field label="Service name">
                  <input
                    autoFocus
                    value={answers.service.name}
                    onChange={(e) => set({ service: { ...answers.service, name: e.target.value } })}
                    placeholder="For example, Initial consultation"
                  />
                </Field>
                <Field label="Short description (optional)">
                  <textarea
                    value={answers.service.description}
                    onChange={(e) =>
                      set({ service: { ...answers.service, description: e.target.value } })
                    }
                  />
                </Field>
                <div className="form-row">
                  <NumberField
                    label="Duration"
                    suffix="min"
                    min={5}
                    max={480}
                    value={answers.service.duration}
                    onChange={(duration) => set({ service: { ...answers.service, duration } })}
                  />
                  <NumberField
                    label="Buffer afterwards"
                    suffix="min"
                    max={120}
                    value={answers.service.buffer}
                    onChange={(buffer) => set({ service: { ...answers.service, buffer } })}
                  />
                </div>
                <div className="form-row">
                  <NumberField
                    label="Price shown"
                    suffix="€"
                    max={100000}
                    value={answers.service.price}
                    onChange={(price) => set({ service: { ...answers.service, price } })}
                  />
                  <Field label="Location">
                    <select
                      value={answers.service.location}
                      onChange={(e) =>
                        set({ service: { ...answers.service, location: e.target.value } })
                      }
                    >
                      <option>In person</option>
                      <option>Virtual</option>
                    </select>
                  </Field>
                </div>
              </>
            )}
            {step === 3 && (
              <>
                <h1>Working hours</h1>
                <p className="muted">Customers can only book inside these hours.</p>
                <WeeklyHours
                  weekly={answers.weekly}
                  onChange={(key, hours) => set({ weekly: { ...answers.weekly, [key]: hours } })}
                />
              </>
            )}
            {step === 4 && (
              <>
                <h1>Booking and reconfirmation policies</h1>
                <p className="muted">
                  Customers see these before they book. Sensible defaults are filled in.
                </p>
                <div className="form-row">
                  <NumberField
                    label="Minimum booking notice"
                    suffix="hours"
                    max={168}
                    value={answers.notice}
                    onChange={(notice) => set({ notice })}
                  />
                  <NumberField
                    label="Cancel or reschedule until"
                    suffix="hours before"
                    max={168}
                    value={answers.cancellation}
                    onChange={(cancellation) => set({ cancellation })}
                  />
                </div>
                <div className="form-row">
                  <NumberField
                    label="Ask to reconfirm"
                    suffix="hours before"
                    min={1}
                    max={168}
                    value={answers.reminder}
                    onChange={(reminder) => set({ reminder })}
                  />
                  <NumberField
                    label="Answer needed by"
                    suffix="hours before"
                    max={72}
                    value={answers.deadline}
                    onChange={(deadline) => set({ deadline })}
                  />
                </div>
                <Toggle
                  label="Ask customers to verify their email"
                  description="A short code step during booking (simulated in this demonstration)."
                  checked={answers.verification}
                  onChange={(verification) => set({ verification })}
                />
              </>
            )}
            {step === 5 && (
              <>
                <h1>Make it yours</h1>
                <p className="muted">
                  Pick an accent and a welcome line. You can refine everything later in the Booking
                  Page Studio.
                </p>
                <div className="onboarding-brand">
                  <div>
                    <div className="swatches" role="radiogroup" aria-label="Brand accent">
                      {ACCENTS.map((hex) => (
                        <button
                          key={hex}
                          role="radio"
                          aria-checked={answers.accent === hex}
                          aria-label={`Accent ${hex}`}
                          style={{ background: hex }}
                          className={answers.accent === hex ? "chosen" : ""}
                          onClick={() => set({ accent: hex })}
                        />
                      ))}
                      <label className="swatch-custom">
                        <span className="sr-only">Custom accent colour</span>
                        <input
                          type="color"
                          value={answers.accent}
                          onChange={(e) => set({ accent: e.target.value })}
                        />
                      </label>
                    </div>
                    <Field label="Welcome message">
                      <textarea
                        maxLength={160}
                        value={answers.welcome}
                        onChange={(e) => set({ welcome: e.target.value })}
                        placeholder={`Welcome to ${answers.business.trim() || "your business"}.`}
                      />
                    </Field>
                  </div>
                  <div
                    className="booking-root onboarding-preview"
                    style={{ "--primary": answers.accent } as React.CSSProperties}
                    aria-label="Booking page preview"
                  >
                    <span className="eyebrow">PREVIEW · {answers.industry.toUpperCase()}</span>
                    <h2>{answers.business.trim() || "Your business"}</h2>
                    <p>
                      {answers.welcome.trim() ||
                        `Welcome to ${answers.business.trim() || "your business"}.`}
                    </p>
                    <ul className="business-details">
                      {answers.address && (
                        <li>
                          <MapPin size={15} aria-hidden="true" />
                          <span>{answers.address}</span>
                        </li>
                      )}
                      <li>
                        <Clock3 size={15} aria-hidden="true" />
                        <span>{answers.timezone.replace("_", " ")}</span>
                      </li>
                    </ul>
                    <ServiceOption
                      service={{
                        ...answers.service,
                        name: answers.service.name || "Your service",
                        capacity: 1,
                      }}
                      chosen
                      showPrice
                      onChoose={() => {}}
                    />
                  </div>
                </div>
                <p className="inset-panel">
                  Creating your workspace replaces the {onboarded ? `“${business}”` : "sample"}{" "}
                  workspace in this browser, including its appointments.
                </p>
              </>
            )}
            {step === 6 && (
              <div className="confirmation">
                <SuccessCheck />
                <h1>{answers.business.trim()} is ready</h1>
                <p className="muted">
                  Your booking page is live in this demonstration with “
                  {answers.service.name.trim()}”, your hours and your policies. The workspace is
                  empty and waiting for its first booking.
                </p>
                <div className="confirmation-actions">
                  <Link className="button primary" to="/">
                    Open my workspace <ArrowRight size={16} />
                  </Link>
                  <Link className="button" to="/book">
                    See my booking page
                  </Link>
                  <Link className="button" to="/studio">
                    Customise the page
                  </Link>
                </div>
                <DemoNote>
                  No account was created. Your setup lives in this browser; restore the sample
                  workspace any time from Settings.
                </DemoNote>
              </div>
            )}
          </StepView>

          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          {step < 6 && (
            <div className="booking-actions">
              {step > 0 && (
                <button
                  className="button"
                  onClick={() => {
                    setStep(step - 1);
                    setError("");
                  }}
                >
                  <ArrowLeft size={15} />
                  Back
                </button>
              )}
              <button className="button primary" disabled={!hydrated} onClick={next}>
                {step === 5 ? "Create my workspace" : "Continue"} <ArrowRight size={15} />
              </button>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
