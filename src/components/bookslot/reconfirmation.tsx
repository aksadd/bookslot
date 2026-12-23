import { Link } from "@tanstack/react-router";
import { ArrowRight, Bell } from "lucide-react";
import { toast } from "sonner";
import {
  formatDate,
  formatTime,
  reconfirmationPhase,
  reminderDue,
  runReleasePolicy,
  runReminders,
  startOf,
  updatePreferences,
  type Appointment,
  type DurableJobState,
  type Preferences,
} from "@/lib/bookslot";
import { useDemo } from "./provider";
import { DemoNote, NumberField, PageHeader, Tag, Toggle } from "./ui";
import { usePreferencesEditor, PreferencesSaveBar } from "./preferences-editor";

const CHANNELS = ["Email", "SMS", "WhatsApp"];
const jobLabels: Record<DurableJobState, string> = {
  queued: "Queued",
  leased: "Being processed",
  retry: "Retry scheduled",
  unknown: "Checking send outcome",
  completed: "Completed",
  obsolete: "Obsolete",
  expired: "Expired",
  dead: "Stopped after failure",
  quarantined: "Needs operator review",
  cancelled: "Cancelled",
};

function persistentReminderLabel(appointment: Appointment) {
  if (appointment.reconfirmedAt) return "Reconfirmation recorded";
  if (appointment.status === "Awaiting reconfirmation") return "Awaiting customer";
  const state = appointment.reconfirmationDelivery?.reminder?.state;
  if (state === "completed")
    return appointment.reminderSentAt ? "Provider acknowledged" : "No send recorded";
  return state ? jobLabels[state] : "No job recorded";
}

export function Reconfirmation() {
  const { persistentWorkspace } = useDemo();
  return persistentWorkspace ? <PersistentReconfirmation /> : <DemoReconfirmation />;
}

function PersistentReconfirmation() {
  const demo = useDemo();
  const editor = usePreferencesEditor();
  const { prefs, set } = editor;
  const reconfirmable = demo.appointments
    .filter(
      (appointment) =>
        appointment.reconfirmationPolicy?.enabled &&
        (appointment.status === "Confirmed" || appointment.status === "Awaiting reconfirmation"),
    )
    .sort((a, b) => startOf(a) - startOf(b));
  const invalidTiming = prefs.deadline >= prefs.reminder;

  return (
    <>
      <PageHeader
        title="Reconfirmation"
        description="Configure durable reminder and deadline policies for new bookings and explicit reschedules."
      >
        <a className="button" href="/services">
          Service overrides <ArrowRight size={15} />
        </a>
      </PageHeader>
      <PreferencesSaveBar editor={editor} blocked={invalidTiming} />
      <div className="settings-grid">
        <div className="settings-stack">
          <section className="panel settings-panel">
            <h2>Workspace policy</h2>
            <NumberField
              label="Send the reminder"
              suffix="hours before"
              min={1}
              max={720}
              disabled={!editor.canEdit || editor.saving}
              value={prefs.reminder}
              onChange={(reminder) => set({ reminder })}
            />
            <NumberField
              label="Reconfirmation deadline"
              suffix="hours before"
              min={1}
              max={720}
              disabled={!editor.canEdit || editor.saving}
              value={prefs.deadline}
              onChange={(deadline) => set({ deadline })}
            />
            <NumberField
              label="Grace period after the deadline"
              suffix="minutes"
              max={1440}
              disabled={!editor.canEdit || editor.saving}
              value={prefs.grace}
              onChange={(grace) => set({ grace })}
            />
            {invalidTiming && (
              <p className="error" role="alert">
                The reminder must be sent before the answer deadline.
              </p>
            )}
            <p className="muted">
              Bookings already created keep their snapshotted policy. Save a change before booking
              or explicitly rescheduling to apply it.
            </p>
          </section>
          <section className="panel settings-panel">
            <h2>Deadline handling</h2>
            <Toggle
              label="Staff review before any release"
              description="Appointments stay booked until a staff member reviews them."
              checked={prefs.manualReview}
              disabled={!editor.canEdit || editor.saving}
              onChange={(manualReview) => set({ manualReview })}
            />
            <Toggle
              label="Release unconfirmed appointments automatically"
              description="Applies only when staff review is off and is captured per appointment."
              checked={prefs.autoRelease}
              disabled={!editor.canEdit || editor.saving}
              onChange={(autoRelease) => set({ autoRelease })}
            />
          </section>
          <section className="panel settings-panel">
            <h2>Configured reminder channels</h2>
            {CHANNELS.map((channel) => (
              <Toggle
                key={channel}
                label={channel}
                checked={prefs.channels.includes(channel)}
                disabled={!editor.canEdit || editor.saving}
                onChange={(on) =>
                  set({
                    channels: on
                      ? [...prefs.channels, channel]
                      : prefs.channels.filter((item) => item !== channel),
                  })
                }
              />
            ))}
            <p className="inset-panel">
              These channels describe delivery intent. The durable worker records a reminder as sent
              only after the configured provider confirms it; this page does not send messages.
            </p>
          </section>
          <section className="panel settings-panel">
            <h2>Waitlist recovery</h2>
            <Toggle
              label="Hold released slots for the waitlist"
              checked={prefs.waitlistRecovery}
              disabled={!editor.canEdit || editor.saving}
              onChange={(waitlistRecovery) => set({ waitlistRecovery })}
            />
            <label className="field">
              <span>Who receives the offer</span>
              <select
                value={prefs.recoveryMode}
                disabled={!editor.canEdit || editor.saving || !prefs.waitlistRecovery}
                onChange={(event) =>
                  set({ recoveryMode: event.target.value === "auto" ? "auto" : "manual" })
                }
              >
                <option value="manual">Staff choose each time</option>
                <option value="auto">Automatically, longest wait first</option>
              </select>
            </label>
            <NumberField
              label="Offer stays open for"
              suffix="minutes"
              min={1}
              max={1440}
              disabled={!editor.canEdit || editor.saving}
              value={prefs.offerMinutes}
              onChange={(offerMinutes) => set({ offerMinutes })}
            />
          </section>
        </div>
        <div className="settings-stack">
          <section className="panel settings-panel">
            <h2>Reconfirmation state in this view</h2>
            <p className="muted">
              This list comes from the signed-in workspace database. “Provider acknowledged” means
              the worker recorded a successful provider response; it does not claim a customer
              opened or read the message.
            </p>
            {reconfirmable.map((appointment) => (
              <div className="setting-row" key={appointment.serverId ?? appointment.id}>
                <span>
                  {appointment.name}
                  <small>
                    {appointment.service} · {formatDate(appointment.date, "medium")} at{" "}
                    {formatTime(appointment.time)}
                  </small>
                </span>
                <Tag tone={appointment.reconfirmedAt ? "good" : "pending"}>
                  {persistentReminderLabel(appointment)}
                </Tag>
                {appointment.reconfirmationDelivery?.reminder?.nextAttemptAt && (
                  <small>
                    Next attempt{" "}
                    {new Date(
                      appointment.reconfirmationDelivery.reminder.nextAttemptAt,
                    ).toLocaleString()}
                  </small>
                )}
                {appointment.reconfirmationDelivery?.deadline && (
                  <small>
                    Deadline job: {jobLabels[appointment.reconfirmationDelivery.deadline.state]}
                  </small>
                )}
              </div>
            ))}
            {!reconfirmable.length && (
              <p className="muted">No current appointments use reconfirmation.</p>
            )}
          </section>
        </div>
      </div>
    </>
  );
}

function DemoReconfirmation() {
  const { prefs, appointments, today, run, select } = useDemo();
  const set = (change: Partial<Preferences>) => run((s, t) => updatePreferences(s, change, t));
  const due = appointments.filter((a) => reminderDue(a, prefs, today));
  const waiting = appointments
    .filter((a) => a.status === "Awaiting reconfirmation")
    .sort((a, b) => startOf(a) - startOf(b));
  const overdue = waiting.filter((a) => reconfirmationPhase(a, prefs, today) === "overdue");
  const automatic = prefs.autoRelease && !prefs.manualReview;
  const outcome = prefs.manualReview
    ? "Nothing is released automatically. Unconfirmed appointments wait for a staff decision."
    : prefs.autoRelease
      ? "Unconfirmed appointments are cancelled once the grace period ends, and the time goes to Slot Rescue."
      : "Unconfirmed appointments simply stay booked.";

  return (
    <>
      <PageHeader
        title="Reconfirmation"
        description="Ask customers to confirm they are coming, and decide what happens when they do not answer."
      >
        <Link className="button" to="/simulator">
          Try the Policy Simulator <ArrowRight size={15} />
        </Link>
      </PageHeader>
      <div className="settings-grid">
        <div className="settings-stack">
          <section className="panel settings-panel">
            <h2>Timing</h2>
            <NumberField
              label="Send the reminder"
              suffix="hours before"
              min={1}
              max={168}
              value={prefs.reminder}
              onChange={(reminder) => set({ reminder })}
            />
            <NumberField
              label="Reconfirmation deadline"
              suffix="hours before"
              max={72}
              value={prefs.deadline}
              onChange={(deadline) => set({ deadline })}
            />
            <NumberField
              label="Grace period after the deadline"
              suffix="minutes"
              max={240}
              value={prefs.grace}
              onChange={(grace) => set({ grace })}
            />
            {prefs.deadline >= prefs.reminder && (
              <p className="error" role="alert">
                The deadline is not after the reminder, so customers would have no time to answer.
                Send the reminder earlier.
              </p>
            )}
          </section>

          <section className="panel settings-panel">
            <h2>When a customer does not answer</h2>
            <Toggle
              label="Staff review before any release"
              description="Unconfirmed appointments appear in “Needs attention” for a decision."
              checked={prefs.manualReview}
              onChange={(manualReview) => set({ manualReview })}
            />
            <Toggle
              label="Release unconfirmed appointments automatically"
              description="Applies only when staff review is off. Disclosed to customers on the booking page."
              checked={prefs.autoRelease}
              onChange={(autoRelease) => set({ autoRelease })}
            />
            <p className="inset-panel">
              <strong>With these settings:</strong> {outcome}
            </p>
          </section>

          <section className="panel settings-panel">
            <h2>Reminder channels</h2>
            {CHANNELS.map((channel) => (
              <Toggle
                key={channel}
                label={channel}
                checked={prefs.channels.includes(channel)}
                onChange={(on) =>
                  set({
                    channels: on
                      ? [...prefs.channels, channel]
                      : prefs.channels.filter((c) => c !== channel),
                  })
                }
              />
            ))}
            <DemoNote>
              Channels are recorded in the appointment history only. No email, SMS or WhatsApp
              message is delivered.
            </DemoNote>
          </section>

          <section className="panel settings-panel">
            <h2>Waitlist recovery</h2>
            <Toggle
              label="Hold released slots for the waitlist"
              description="When off, a cancelled time is immediately bookable again."
              checked={prefs.waitlistRecovery}
              onChange={(waitlistRecovery) => set({ waitlistRecovery })}
            />
            <label className="field">
              <span>Who receives the offer</span>
              <select
                value={prefs.recoveryMode}
                disabled={!prefs.waitlistRecovery}
                onChange={(e) =>
                  set({ recoveryMode: e.target.value === "auto" ? "auto" : "manual" })
                }
              >
                <option value="manual">Staff choose each time</option>
                <option value="auto">Automatically, longest wait first</option>
              </select>
            </label>
            <NumberField
              label="Offer stays open for"
              suffix="minutes"
              min={1}
              max={1440}
              value={prefs.offerMinutes}
              onChange={(offerMinutes) => set({ offerMinutes })}
            />
          </section>
        </div>

        <div className="settings-stack">
          <section className="panel settings-panel">
            <h2>
              Reminders to send <span className="subtle-count">{due.length}</span>
            </h2>
            <p className="muted">
              Confirmed appointments inside the {prefs.reminder}-hour window that have not been
              asked yet.
            </p>
            {due.slice(0, 6).map((a) => (
              <div className="setting-row" key={a.id}>
                <span>
                  {a.name}
                  <small>
                    {a.service} · {formatDate(a.date, "medium")} at {formatTime(a.time)}
                  </small>
                </span>
                <button className="text-button" onClick={() => select(a.id)}>
                  Open
                </button>
              </div>
            ))}
            <button
              className="button primary"
              disabled={!due.length}
              onClick={() => {
                const r = run(runReminders);
                if (!r.error)
                  toast.success(
                    `${r.id ?? 0} simulated reminder${r.id === 1 ? "" : "s"} sent. Customers still need to answer.`,
                  );
              }}
            >
              <Bell size={16} />
              Send due reminders
            </button>
          </section>

          <section className="panel settings-panel">
            <h2>
              Waiting for an answer <span className="subtle-count">{waiting.length}</span>
            </h2>
            <p className="muted">
              A reminder only asks. The appointment is confirmed when the customer answers on their
              appointment page, or when staff record a confirmation.
            </p>
            {waiting.map((a) => {
              const phase = reconfirmationPhase(a, prefs, today);
              return (
                <div className="setting-row" key={a.id}>
                  <span>
                    {a.name}
                    <small>
                      {a.service} · {formatDate(a.date, "medium")} at {formatTime(a.time)}
                    </small>
                  </span>
                  <Tag tone={phase === "awaiting" ? "pending" : "bad"}>
                    {phase === "awaiting"
                      ? "Before deadline"
                      : phase === "grace"
                        ? "Grace period"
                        : "Overdue"}
                  </Tag>
                  <button className="text-button" onClick={() => select(a.id)}>
                    Review
                  </button>
                </div>
              );
            })}
            {!waiting.length && <p className="muted">Nobody is waiting to reconfirm.</p>}
            <button
              className="button"
              disabled={!automatic || !overdue.length}
              onClick={() => {
                const r = run(runReleasePolicy);
                if (!r.error)
                  toast.success(
                    `${r.id ?? 0} unconfirmed appointment${r.id === 1 ? "" : "s"} released under your policy.`,
                  );
              }}
            >
              Apply release policy now
            </button>
            <p className="muted">
              {automatic
                ? `${overdue.length} appointment${overdue.length === 1 ? " is" : "s are"} past the deadline and grace period.`
                : "Automatic release is not active, so overdue appointments are released one by one from their details."}
            </p>
            <DemoNote>
              In this demonstration nothing runs in the background: reminders and releases happen
              when you press these buttons.
            </DemoNote>
          </section>
        </div>
      </div>
    </>
  );
}
