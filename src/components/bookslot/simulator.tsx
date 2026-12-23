import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import { simulatePolicy, type Scenario } from "@/lib/bookslot";
import { Glide } from "./motion";
import { useDemo } from "./provider";
import { DemoNote, PageHeader, Tag } from "./ui";

const responses: [Scenario["response"], string, string][] = [
  ["on-time", "Confirms on time", "Answers before the deadline."],
  ["grace", "Confirms during the grace period", "Answers late, but inside the grace period."],
  ["cancels", "Cancels", "Cancels from their appointment page."],
  ["silent", "Does not respond", "Never answers the reminder."],
];
const waitlists: [Scenario["waitlist"], string][] = [
  ["accepts", "A waiting customer accepts"],
  ["declines", "Offers are declined or expire"],
  ["empty", "Nobody eligible is waiting"],
];
const outcomes = {
  kept: ["good", "Appointment kept"],
  recovered: ["good", "Slot recovered"],
  returned: ["pending", "Slot back in availability"],
  "cancelled-unfilled": ["bad", "Slot unfilled"],
} as const;

export function PolicySimulator() {
  const { prefs } = useDemo();
  const [scenario, setScenario] = useState<Scenario>({
    response: "silent",
    staffDecision: "release",
    waitlist: "accepts",
  });
  const result = simulatePolicy(prefs, scenario);
  const released = result.steps.some((s) => s.state === "Cancelled");
  const needsStaff = scenario.response === "silent" && prefs.manualReview;
  const [tone, label] = outcomes[result.outcome];

  return (
    <>
      <PageHeader
        title="Policy Simulator"
        description="See what your current reconfirmation and recovery settings would do in different situations. Nothing here touches real appointments."
      >
        <Link className="button" to="/reconfirmation">
          Change the policy <ArrowRight size={15} />
        </Link>
      </PageHeader>
      <div className="simulator-layout">
        <section className="panel settings-panel">
          <h2>What if the customer…</h2>
          <div className="choice-list" role="radiogroup" aria-label="Customer response">
            {responses.map(([value, title, detail]) => (
              <button
                key={value}
                role="radio"
                aria-checked={scenario.response === value}
                className={scenario.response === value ? "chosen" : ""}
                onClick={() => setScenario({ ...scenario, response: value })}
              >
                <strong>{title}</strong>
                <small>{detail}</small>
              </button>
            ))}
          </div>
          {needsStaff && (
            <>
              <h3>…and after review, staff</h3>
              <Glide className="segmented" role="group" aria-label="Staff decision">
                <button
                  aria-pressed={scenario.staffDecision === "release"}
                  className={scenario.staffDecision === "release" ? "selected" : ""}
                  onClick={() => setScenario({ ...scenario, staffDecision: "release" })}
                >
                  Release the slot
                </button>
                <button
                  aria-pressed={scenario.staffDecision === "keep"}
                  className={scenario.staffDecision === "keep" ? "selected" : ""}
                  onClick={() => setScenario({ ...scenario, staffDecision: "keep" })}
                >
                  Keep the appointment
                </button>
              </Glide>
            </>
          )}
          {released && prefs.waitlistRecovery && (
            <>
              <h3>…and on the waitlist</h3>
              <div className="choice-list" role="radiogroup" aria-label="Waitlist outcome">
                {waitlists.map(([value, title]) => (
                  <button
                    key={value}
                    role="radio"
                    aria-checked={scenario.waitlist === value}
                    className={scenario.waitlist === value ? "chosen" : ""}
                    onClick={() => setScenario({ ...scenario, waitlist: value })}
                  >
                    <strong>{title}</strong>
                  </button>
                ))}
              </div>
            </>
          )}
          <h3>Policy in use</h3>
          <ul className="plain-list compact">
            <li>
              Reminder {prefs.reminder} h before · deadline {prefs.deadline} h before · grace{" "}
              {prefs.grace} min
            </li>
            <li>
              Staff review: {prefs.manualReview ? "on" : "off"} · automatic release:{" "}
              {prefs.autoRelease ? "on" : "off"}
            </li>
            <li>
              Waitlist recovery:{" "}
              {prefs.waitlistRecovery
                ? `${prefs.recoveryMode === "auto" ? "automatic" : "staff choose"}, ${prefs.offerMinutes} min offers`
                : "off"}
            </li>
          </ul>
          <DemoNote>
            A hypothetical walk-through. To act on appointments, use Reconfirmation or the Slot
            Recovery Center.
          </DemoNote>
        </section>

        <section className="panel simulator-result" aria-live="polite">
          <div className="section-heading">
            <div>
              <h2>What happens</h2>
              <p>{result.summary}</p>
            </div>
            <Tag tone={tone}>{label}</Tag>
          </div>
          <ol className="simulator-timeline">
            {result.steps.map((step, i) => (
              <li key={`${i}-${step.title}`} style={{ animationDelay: `${i * 60}ms` }}>
                <span className="timeline-number" aria-hidden="true">
                  {i + 1}
                </span>
                <div>
                  <small>{step.when}</small>
                  <h3>{step.title}</h3>
                  <p>{step.detail}</p>
                  <Tag tone={step.tone}>{step.state}</Tag>
                </div>
              </li>
            ))}
          </ol>
        </section>
      </div>
    </>
  );
}
