import { useState, type FormEvent } from "react";
import { Link } from "@tanstack/react-router";
import { ShieldCheck } from "lucide-react";
import {
  activityFlags,
  relativeTime,
  reviewFlag,
  setRestriction,
  updatePreferences,
  type Preferences,
} from "@/lib/bookslot";
import { useDemo } from "./provider";
import { DemoNote, NumberField, PageHeader, Tag, Toggle } from "./ui";

export function Trust() {
  const demo = useDemo();
  const { prefs, events, now, today, run } = demo;
  const [email, setEmail] = useState("");
  const [error, setError] = useState("");
  const set = (change: Partial<Preferences>) => run((s, t) => updatePreferences(s, change, t));
  const flags = activityFlags(demo, today);
  const reviewable = events.filter((e) => e.kind === "trust").slice(0, 8);

  function add(list: "restricted" | "allowed", event?: FormEvent) {
    event?.preventDefault();
    const result = run((s, t) => setRestriction(s, email, list, true, t), { quiet: true });
    setError(result.error ?? "");
    if (!result.error) setEmail("");
  }

  if (demo.persistentWorkspace)
    return (
      <>
        <PageHeader
          title="Trust & Safety"
          description="Server-managed booking policies are saved with your workspace."
        />
        <section className="panel settings-panel">
          <h2>Browser-only controls are unavailable here</h2>
          <p className="muted">
            Customer restrictions and activity-review decisions on this page are demonstration
            controls. They are disabled for a database workspace until their server-backed review
            workflow is available.
          </p>
          <ul className="plain-list compact">
            <li>Email verification: {prefs.verification ? "on" : "off"}</li>
            <li>Duplicate booking prevention: {prefs.duplicateDetection ? "on" : "off"}</li>
            <li>Upcoming booking limit: {prefs.maxBookings}</li>
          </ul>
          <Link className="button" to="/settings" search={{ section: "policies" }}>
            Edit saved booking policies
          </Link>
        </section>
      </>
    );

  return (
    <>
      <PageHeader
        title="Trust & Safety"
        description="Booking rules, patterns worth a second look, and the manual decisions your team has made."
      />
      <DemoNote>
        These controls run only in this browser. They demonstrate the experience and are not real
        identity verification, abuse prevention or security enforcement.
      </DemoNote>
      <div className="settings-grid">
        <div className="settings-stack">
          <section className="panel settings-panel">
            <h2>
              <ShieldCheck size={18} aria-hidden="true" /> Booking rules
            </h2>
            <Toggle
              label="Ask customers to verify their email"
              description="A code step during booking (simulated with a visible code)."
              checked={prefs.verification}
              onChange={(verification) => set({ verification })}
            />
            <Toggle
              label="Prevent duplicate bookings"
              description="One customer cannot book the same service twice on the same day."
              checked={prefs.duplicateDetection}
              onChange={(duplicateDetection) => set({ duplicateDetection })}
            />
            <NumberField
              label="Upcoming bookings allowed per customer"
              min={1}
              max={20}
              value={prefs.maxBookings}
              onChange={(maxBookings) => set({ maxBookings })}
              hint="Staff bookings and customers with an exception are not limited."
            />
          </section>

          <section className="panel settings-panel">
            <h2>Manual restrictions and exceptions</h2>
            <form onSubmit={(e) => add("restricted", e)} noValidate>
              <label className="field">
                <span>Customer email</span>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    setError("");
                  }}
                  placeholder="customer@example.com"
                />
              </label>
              {error && (
                <p className="error" role="alert">
                  {error}
                </p>
              )}
              <div className="manage-actions">
                <button className="button" type="submit">
                  Pause online booking
                </button>
                <button className="button" type="button" onClick={() => add("allowed")}>
                  Exempt from limits
                </button>
              </div>
            </form>
            {(["restricted", "allowed"] as const).map((key) => (
              <div key={key}>
                <h3>{key === "restricted" ? "Online booking paused" : "Exempt from limits"}</h3>
                {prefs[key].map((e) => (
                  <div className="setting-row" key={e}>
                    <span>{e}</span>
                    <button
                      className="text-button"
                      onClick={() => run((s, t) => setRestriction(s, e, key, false, t))}
                    >
                      Remove
                    </button>
                  </div>
                ))}
                {!prefs[key].length && <p className="muted">Nobody.</p>}
              </div>
            ))}
          </section>
        </div>

        <div className="settings-stack">
          <section className="panel settings-panel">
            <h2>
              Activity to review{" "}
              <span className="subtle-count">{flags.filter((f) => !f.reviewed).length} open</span>
            </h2>
            <p className="muted">
              Patterns found in your own appointment records. Each one lists exactly what was
              observed; the decision is yours.
            </p>
            {flags.map((flag) => (
              <div className={`flag-card ${flag.reviewed ? "reviewed" : ""}`} key={flag.id}>
                <div className="flag-head">
                  <strong>{flag.reason}</strong>
                  {flag.reviewed && (
                    <Tag tone={flag.reviewed === "dismissed" ? "good" : "bad"}>
                      {flag.reviewed === "dismissed" ? "No action needed" : "Booking paused"}
                    </Tag>
                  )}
                </div>
                <ul className="plain-list compact">
                  {flag.evidence.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
                {flag.reviewed ? (
                  <button
                    className="text-button"
                    onClick={() => {
                      if (flag.reviewed === "restricted")
                        run((s, t) => setRestriction(s, flag.email, "restricted", false, t));
                      run((s, t) => reviewFlag(s, flag.id, null, t));
                    }}
                  >
                    Undo and reopen
                  </button>
                ) : (
                  <div className="manage-actions">
                    <button
                      className="button compact"
                      onClick={() =>
                        run((s, t) => reviewFlag(s, flag.id, "dismissed", t, flag.name), {
                          success: "Marked as reviewed.",
                        })
                      }
                    >
                      No action needed
                    </button>
                    <button
                      className="button compact danger"
                      onClick={() => {
                        run((s, t) => setRestriction(s, flag.email, "restricted", true, t));
                        run((s, t) => reviewFlag(s, flag.id, "restricted", t, flag.name), {
                          success: `Online booking paused for ${flag.name}.`,
                        });
                      }}
                    >
                      Pause online booking
                    </button>
                  </div>
                )}
              </div>
            ))}
            {!flags.length && <p className="muted">Nothing unusual in the current records.</p>}
          </section>

          <section className="panel settings-panel">
            <h2>Review log</h2>
            {reviewable.map((e) => (
              <p className="event-line" key={e.id}>
                {e.text}
                <small>{relativeTime(e.at, now)}</small>
              </p>
            ))}
            {!reviewable.length && (
              <p className="muted">
                Manual reviews, restrictions and record corrections are listed here.
              </p>
            )}
          </section>
        </div>
      </div>
    </>
  );
}
