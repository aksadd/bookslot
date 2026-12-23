import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowLeft, ArrowRight, Check, Clock3, MapPin } from "lucide-react";
import { defaultPreferences } from "@/lib/bookslot/seed";
import { boundedFetch } from "@/lib/bookslot/public-client";
import type { DayHours } from "@/lib/bookslot/types";
import type { WorkspaceCreationResult } from "@/lib/bookslot/workspace-setup";
import { WeeklyHours } from "./availability";
import { StepView, SuccessCheck } from "./motion";
import { TIMEZONES } from "./settings";
import { Brand, Field, NumberField } from "./ui";
import type { OnboardingDraft, WorkspaceOnboardingStep } from "@/server/workspace-onboarding";

const steps: { key: WorkspaceOnboardingStep; label: string; title: string }[] = [
  { key: "business", label: "Business", title: "Tell us about your business" },
  { key: "location", label: "Location", title: "Where do you work?" },
  { key: "service", label: "Service", title: "Add your first service" },
  { key: "hours", label: "Hours", title: "Set your bookable hours" },
  { key: "policies", label: "Policies", title: "Choose booking policies" },
  { key: "branding", label: "Branding", title: "Make your booking page yours" },
];
type Values = {
  business: { name: string; industry: string; owner: string; slug: string };
  location: { timezone: string; address: string; contact: string; phone: string };
  service: {
    name: string;
    duration: number;
    buffer: number;
    price: number;
    location: string;
    description: string;
  };
  hours: { weekly: Record<string, DayHours> };
  policies: { cancellation: number; notice: number; reminder: number; deadline: number };
  branding: { accent: string; welcome: string };
};
const accents = ["#5f55b8", "#7c5cbf", "#2f7d6b", "#b45f3c", "#2d6ea8", "#33323d"];
const industries = [
  "Hair & beauty",
  "Health & wellness",
  "Consulting & coaching",
  "Education & tutoring",
  "Fitness",
  "Professional services",
  "Creative services",
  "Other",
];
const initialValues = (): Values => ({
  business: { name: "", industry: industries[0]!, owner: "", slug: "" },
  location: { timezone: "Africa/Algiers", address: "", contact: "", phone: "" },
  service: {
    name: "",
    duration: 45,
    buffer: 10,
    price: 50,
    location: "In person",
    description: "",
  },
  hours: { weekly: structuredClone(defaultPreferences.weekly) },
  policies: { cancellation: 24, notice: 2, reminder: 24, deadline: 2 },
  branding: { accent: accents[0]!, welcome: "" },
});
class OnboardingResponseError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
  }
}
async function onboardingRequest<T>(url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await boundedFetch(url, body, signal);
  if (!response.headers.get("content-type")?.includes("application/json"))
    throw new OnboardingResponseError(
      "The account setup service is unavailable.",
      response.status,
      "",
    );
  const data = await response.json();
  if (!response.ok) {
    const code = typeof data.error === "string" ? data.error : "";
    const message =
      code === "CONFLICT"
        ? "That booking page slug is already in use. Choose another slug and try again."
        : code === "VERSION_CONFLICT"
          ? "This setup changed in another tab. Reload to continue from the saved step."
          : code === "INVALID"
            ? "Check this step and try again."
            : code === "NOT_FOUND"
              ? "This saved setup is no longer available. Start a fresh setup."
              : code === "EMAIL_VERIFICATION_REQUIRED"
                ? "Verify your account email before saving workspace setup."
                : "The account setup service could not complete this step.";
    throw new OnboardingResponseError(message, response.status, code);
  }
  return data as T;
}

function mergeDraft(current: Values, draft: OnboardingDraft): Values {
  return { ...current, ...draft.data } as Values;
}

/** Account-scoped wizard. Saved steps live in PostgreSQL and never in browser storage. */
export function ServerWorkspaceOnboarding() {
  const [draft, setDraft] = useState<OnboardingDraft | null>(null);
  const [values, setValues] = useState<Values>(initialValues);
  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [created, setCreated] = useState<WorkspaceCreationResult | null>(null);
  const running = useRef(false);
  const active = useRef<AbortController | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    active.current = controller;
    void (async () => {
      try {
        const result = await onboardingRequest<{ draft: OnboardingDraft | null }>(
          "/api/account/onboarding",
          undefined,
          controller.signal,
        );
        const current =
          result.draft ||
          (
            await onboardingRequest<{ draft: OnboardingDraft }>(
              "/api/account/onboarding",
              { startFresh: false },
              controller.signal,
            )
          ).draft;
        if (!mounted.current || controller.signal.aborted) return;
        setDraft(current);
        setValues(mergeDraft(initialValues(), current));
        setStep(Math.min(current.completedStep, steps.length));
      } catch (failure) {
        if (!mounted.current || controller.signal.aborted) return;
        if (failure instanceof OnboardingResponseError && failure.status === 401)
          window.dispatchEvent(new window.Event("bookslot:session-changed"));
        setError(failure instanceof Error ? failure.message : "Saved setup could not be loaded.");
      } finally {
        if (mounted.current && !controller.signal.aborted) setBusy(false);
      }
    })();
    return () => {
      mounted.current = false;
      controller.abort();
    };
  }, []);

  function patch<K extends keyof Values>(key: K, changes: Partial<Values[K]>) {
    setValues((current) => ({ ...current, [key]: { ...current[key], ...changes } }));
    setError("");
  }
  async function startFresh() {
    if (running.current) return;
    if (
      draft &&
      (draft.completedStep > 0 || draft.state === "completed") &&
      !window.confirm(
        "Start a fresh setup? Saved onboarding steps will be discarded. Existing workspaces will stay unchanged.",
      )
    )
      return;
    running.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await onboardingRequest<{ draft: OnboardingDraft }>(
        "/api/account/onboarding",
        {
          startFresh: true,
        },
      );
      setDraft(result.draft);
      setValues(initialValues());
      setStep(0);
      setCreated(null);
      setNotice("A fresh setup is ready. Your existing workspaces were not changed.");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "A fresh setup could not be started.");
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  async function saveStep(event: FormEvent) {
    event.preventDefault();
    if (running.current || !draft || step >= steps.length) return;
    running.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const key = steps[step]!.key;
      const result = await onboardingRequest<{ draft: OnboardingDraft }>(
        "/api/account/onboarding/step",
        {
          draftId: draft.id,
          step,
          expectedVersion: draft.version,
          data: values[key],
        },
      );
      setDraft(result.draft);
      setValues(mergeDraft(values, result.draft));
      setStep(step + 1);
      setNotice("Step saved to your account. You can close this page and resume later.");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "This step could not be saved.");
      if (failure instanceof OnboardingResponseError && failure.status === 401)
        window.dispatchEvent(new window.Event("bookslot:session-changed"));
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  async function finishSetup() {
    if (running.current || !draft || draft.completedStep !== steps.length) return;
    running.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await onboardingRequest<WorkspaceCreationResult>(
        "/api/account/onboarding/complete",
        { draftId: draft.id, expectedVersion: draft.version },
      );
      setCreated(result);
      setDraft({ ...draft, state: "completed", workspaceId: result.id });
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Workspace creation is unconfirmed. Retry to check the same setup.",
      );
      if (failure instanceof OnboardingResponseError && failure.status === 401)
        window.dispatchEvent(new window.Event("bookslot:session-changed"));
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  const completedResult = created;
  const activeStep = steps[step];
  return (
    <div className="onboarding theme-light server-onboarding">
      <header className="public-header">
        <Link to="/welcome" aria-label="Bookslot home">
          <Brand />
        </Link>
        <nav>
          <Link to="/settings" search={{ section: "account" }}>
            Account and workspaces
          </Link>
        </nav>
      </header>
      <main className="onboarding-main">
        {busy && !draft ? (
          <p className="panel onboarding-card" role="status">
            Loading your saved setup…
          </p>
        ) : null}
        {error && !draft ? (
          <section className="panel onboarding-card">
            <h1>Sign in to continue setup</h1>
            <p className="muted">Your progress is attached to your verified Bookslot account.</p>
            <p role="alert" className="error">
              {error}
            </p>
            <Link className="button primary" to="/settings" search={{ section: "account" }}>
              Open account sign in
            </Link>
          </section>
        ) : null}
        {draft && draft.state === "completed" ? (
          <section className="panel onboarding-card confirmation server-onboarding-done">
            <SuccessCheck />
            <h1>{values.business.name || "Your workspace"} is ready for review</h1>
            <p className="muted">
              Your workspace was created once and remains unpublished until you review it. No sample
              appointments or customer records were imported.
            </p>
            <ul className="server-onboarding-checklist" aria-label="First-run checklist">
              <li>
                <Check size={16} aria-hidden="true" /> Your service and first specialist are saved.
              </li>
              <li>
                <Check size={16} aria-hidden="true" /> At least one bookable time window is
                configured.
              </li>
              <li>Review the booking page and workspace settings before publishing.</li>
              <li>The public booking URL stays unavailable until you publish.</li>
            </ul>
            <div className="confirmation-actions">
              <a
                className="button primary"
                href={`/?workspace=${encodeURIComponent(completedResult?.id || draft.workspaceId || "")}`}
              >
                Open workspace <ArrowRight size={16} />
              </a>
              <Link className="button" to="/settings" search={{ section: "account" }}>
                Review account and publication
              </Link>
            </div>
            <button
              className="text-button"
              type="button"
              onClick={() => void startFresh()}
              disabled={busy}
            >
              Start another setup
            </button>
          </section>
        ) : null}
        {draft && draft.state === "in_progress" && step >= steps.length ? (
          <section className="panel onboarding-card">
            <h1>Review before creating</h1>
            <p className="muted">
              This creates one unpublished workspace with one service, one specialist and the saved
              hours. You can safely retry if the response is interrupted.
            </p>
            <div className="server-onboarding-review">
              <strong>{values.business.name}</strong>
              <span>
                {values.service.name} · {values.service.duration} minutes
              </span>
              <span>
                {values.location.timezone} ·{" "}
                {Object.values(values.hours.weekly).filter((day) => day.enabled).length} days open
              </span>
              <span>Booking page: unpublished</span>
            </div>
            <div className="onboarding-actions">
              <button
                className="button"
                type="button"
                onClick={() => setStep(steps.length - 1)}
                disabled={busy}
              >
                <ArrowLeft size={16} /> Review branding
              </button>
              <button
                className="button primary"
                type="button"
                onClick={() => void finishSetup()}
                disabled={busy}
              >
                {busy ? "Creating…" : "Create unpublished workspace"} <ArrowRight size={16} />
              </button>
            </div>
            <button
              className="text-button"
              type="button"
              onClick={() => void startFresh()}
              disabled={busy}
            >
              Start fresh
            </button>
            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
          </section>
        ) : null}
        {draft && draft.state === "in_progress" && activeStep ? (
          <>
            <ol
              className="booking-progress"
              aria-label="Workspace setup steps"
              style={{ "--at": step, "--steps": steps.length } as React.CSSProperties}
            >
              {steps.map((item, index) => (
                <li
                  key={item.key}
                  className={index === step ? "current" : index < step ? "done" : ""}
                  aria-current={index === step ? "step" : undefined}
                >
                  <b>{index < step ? <Check size={12} aria-hidden="true" /> : index + 1}</b>
                  <span>{item.label}</span>
                </li>
              ))}
            </ol>
            <form className="panel onboarding-card" onSubmit={(event) => void saveStep(event)}>
              <StepView id={step} index={step} manageFocus>
                <h1>{activeStep.title}</h1>
                <p className="muted">
                  Step {step + 1} of {steps.length}. Saved progress is private to your verified
                  account.
                </p>
                {step === 0 && (
                  <>
                    <Field label="Business name">
                      <input
                        autoFocus
                        required
                        maxLength={200}
                        value={values.business.name}
                        onChange={(event) => patch("business", { name: event.target.value })}
                      />
                    </Field>
                    <Field
                      label="Your name"
                      hint="You become the first specialist customers can book."
                    >
                      <input
                        autoComplete="name"
                        required
                        maxLength={200}
                        value={values.business.owner}
                        onChange={(event) => patch("business", { owner: event.target.value })}
                      />
                    </Field>
                    <Field label="Industry">
                      <select
                        value={values.business.industry}
                        onChange={(event) => patch("business", { industry: event.target.value })}
                      >
                        {industries.map((industry) => (
                          <option key={industry}>{industry}</option>
                        ))}
                      </select>
                    </Field>
                    <Field
                      label="Booking page slug"
                      hint="Lowercase letters, numbers and hyphens; 3–63 characters."
                    >
                      <input
                        required
                        pattern="[a-z0-9][a-z0-9-]{2,62}"
                        maxLength={63}
                        autoCapitalize="none"
                        value={values.business.slug}
                        onChange={(event) => patch("business", { slug: event.target.value })}
                      />
                    </Field>
                  </>
                )}
                {step === 1 && (
                  <>
                    <Field label="Business time zone">
                      <select
                        value={values.location.timezone}
                        onChange={(event) => patch("location", { timezone: event.target.value })}
                      >
                        {TIMEZONES.map((timezone) => (
                          <option key={timezone}>{timezone}</option>
                        ))}
                      </select>
                    </Field>
                    <Field label="Address or location" hint="Optional for online services.">
                      <input
                        autoComplete="street-address"
                        maxLength={500}
                        value={values.location.address}
                        onChange={(event) => patch("location", { address: event.target.value })}
                      />
                    </Field>
                    <div className="form-row">
                      <Field label="Contact email">
                        <input
                          type="email"
                          autoComplete="email"
                          maxLength={320}
                          value={values.location.contact}
                          onChange={(event) => patch("location", { contact: event.target.value })}
                        />
                      </Field>
                      <Field label="Phone">
                        <input
                          type="tel"
                          autoComplete="tel"
                          maxLength={50}
                          value={values.location.phone}
                          onChange={(event) => patch("location", { phone: event.target.value })}
                        />
                      </Field>
                    </div>
                  </>
                )}
                {step === 2 && (
                  <>
                    <Field label="Service name">
                      <input
                        autoFocus
                        required
                        maxLength={200}
                        value={values.service.name}
                        onChange={(event) => patch("service", { name: event.target.value })}
                      />
                    </Field>
                    <Field label="Short description">
                      <textarea
                        maxLength={1000}
                        value={values.service.description}
                        onChange={(event) => patch("service", { description: event.target.value })}
                      />
                    </Field>
                    <div className="form-row">
                      <NumberField
                        label="Duration"
                        min={5}
                        max={1440}
                        value={values.service.duration}
                        suffix="min"
                        onChange={(duration) => patch("service", { duration })}
                      />
                      <NumberField
                        label="Buffer afterwards"
                        max={1440}
                        value={values.service.buffer}
                        suffix="min"
                        onChange={(buffer) => patch("service", { buffer })}
                      />
                    </div>
                    <div className="form-row">
                      <NumberField
                        label="Price shown"
                        max={1000000}
                        value={values.service.price}
                        suffix="€"
                        onChange={(price) => patch("service", { price })}
                      />
                      <Field label="Service location">
                        <select
                          value={values.service.location}
                          onChange={(event) => patch("service", { location: event.target.value })}
                        >
                          <option>In person</option>
                          <option disabled value="Virtual">
                            Virtual (unavailable)
                          </option>
                        </select>
                      </Field>
                    </div>
                  </>
                )}
                {step === 3 && (
                  <>
                    <p className="muted">
                      At least one day must be open. Customers can only book inside these hours.
                    </p>
                    <WeeklyHours
                      weekly={values.hours.weekly}
                      onChange={(key, hours) =>
                        patch("hours", { weekly: { ...values.hours.weekly, [key]: hours } })
                      }
                      disabled={busy}
                    />
                  </>
                )}
                {step === 4 && (
                  <>
                    <p className="muted">
                      The notice and cancellation windows apply to bookings. Reminder settings are
                      saved for later. This beta does not send appointment reminders.
                    </p>
                    <div className="form-row">
                      <NumberField
                        label="Minimum booking notice"
                        suffix="hours"
                        max={720}
                        value={values.policies.notice}
                        onChange={(notice) => patch("policies", { notice })}
                      />
                      <NumberField
                        label="Cancellation window"
                        suffix="hours before"
                        max={720}
                        value={values.policies.cancellation}
                        onChange={(cancellation) => patch("policies", { cancellation })}
                      />
                    </div>
                    <div className="form-row">
                      <NumberField
                        label="Reconfirmation reminder"
                        suffix="hours before"
                        min={1}
                        max={720}
                        value={values.policies.reminder}
                        onChange={(reminder) => patch("policies", { reminder })}
                      />
                      <NumberField
                        label="Reply deadline"
                        suffix="hours before"
                        max={720}
                        value={values.policies.deadline}
                        onChange={(deadline) => patch("policies", { deadline })}
                      />
                    </div>
                  </>
                )}
                {step === 5 && (
                  <>
                    <p className="muted">
                      Choose an accent and welcome line. You can fine-tune the page before
                      publishing.
                    </p>
                    <div className="onboarding-brand">
                      <div>
                        <div className="swatches" role="radiogroup" aria-label="Brand accent">
                          {accents.map((accent) => (
                            <button
                              key={accent}
                              type="button"
                              role="radio"
                              aria-checked={values.branding.accent === accent}
                              aria-label={`Accent ${accent}`}
                              style={{ background: accent }}
                              className={values.branding.accent === accent ? "chosen" : ""}
                              onClick={() => patch("branding", { accent })}
                            />
                          ))}
                        </div>
                        <Field label="Welcome message">
                          <textarea
                            maxLength={1000}
                            value={values.branding.welcome}
                            onChange={(event) => patch("branding", { welcome: event.target.value })}
                            placeholder={`Welcome to ${values.business.name || "your business"}.`}
                          />
                        </Field>
                      </div>
                      <div
                        className="booking-root onboarding-preview"
                        style={{ "--primary": values.branding.accent } as React.CSSProperties}
                      >
                        <span className="eyebrow">
                          PREVIEW · {values.business.industry.toUpperCase()}
                        </span>
                        <h2>{values.business.name || "Your business"}</h2>
                        <p>
                          {values.branding.welcome.trim() ||
                            `Welcome to ${values.business.name || "your business"}.`}
                        </p>
                        <ul className="business-details">
                          <li>
                            <MapPin size={15} aria-hidden="true" />
                            <span>{values.location.address || values.service.location}</span>
                          </li>
                          <li>
                            <Clock3 size={15} aria-hidden="true" />
                            <span>{values.location.timezone.replaceAll("_", " ")}</span>
                          </li>
                        </ul>
                        <div className="inset-panel">
                          {values.service.name || "Your service"} · {values.service.duration} min ·{" "}
                          {values.service.price} €
                        </div>
                      </div>
                    </div>
                  </>
                )}
              </StepView>
              <div className="onboarding-actions">
                {step > 0 && (
                  <button
                    type="button"
                    className="button"
                    disabled={busy}
                    onClick={() => {
                      setError("");
                      setStep(step - 1);
                    }}
                  >
                    <ArrowLeft size={16} /> Back
                  </button>
                )}
                <button type="submit" className="button primary" disabled={busy}>
                  {busy
                    ? "Saving…"
                    : step === steps.length - 1
                      ? "Save and review"
                      : "Save and continue"}{" "}
                  <ArrowRight size={16} />
                </button>
              </div>
              {error && (
                <p className="error" role="alert">
                  {error}
                </p>
              )}
              {notice && (
                <p className="muted" role="status">
                  {notice}
                </p>
              )}
            </form>
            <button
              type="button"
              className="text-button server-onboarding-restart"
              onClick={() => void startFresh()}
              disabled={busy}
            >
              Start fresh
            </button>
          </>
        ) : null}
      </main>
    </div>
  );
}
