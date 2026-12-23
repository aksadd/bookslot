import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  ArrowRight,
  Bell,
  CalendarDays,
  Check,
  CircleCheck,
  Link2,
  Mail,
  MapPin,
  PencilLine,
  RefreshCw,
  ShieldCheck,
  UserRound,
  Video,
  XCircle,
} from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  correctAttendance,
  appointmentEndTime,
  effectiveReconfirmationPolicy,
  formatDate,
  formatTime,
  isUpcoming,
  reconfirmAppointment,
  reconfirmationPhase,
  reconfirmationTimeline,
  releaseAfterReview,
  rescheduleAppointment,
  saveNotes,
  sendReminder,
  serviceOf,
  startOf,
  toTime,
  transitionAppointment,
  verifyAppointment,
  type Activity,
  type Appointment,
} from "@/lib/bookslot";
import { AnimatedList, Collapse } from "./motion";
import { useDemo } from "./provider";
import { SlotPicker } from "./slot-picker";
import { Confirm, StatusBadge } from "./ui";
import { useAppointmentMutation } from "./use-appointment-mutation";
import { ManagementLinkControls } from "./management-link-controls";

const icons: Record<Activity["kind"], typeof Check> = {
  created: CircleCheck,
  status: Check,
  reminder: Bell,
  reconfirmed: CircleCheck,
  rescheduled: CalendarDays,
  verification: ShieldCheck,
  recovery: RefreshCw,
  correction: PencilLine,
  note: PencilLine,
};

const stamp = (at: number) =>
  new Date(at).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

export function ActivityTimeline({ history }: { history: Activity[] }) {
  return (
    <AnimatedList as="ol" className="history">
      {history.map((item, i) => {
        const Icon = icons[item.kind];
        return (
          <li key={i}>
            <Icon size={16} aria-hidden="true" />
            <span>
              {item.text}
              <small>
                {stamp(item.at)} ·{" "}
                {item.actor === "system"
                  ? "Bookslot"
                  : item.actor === "business"
                    ? "Staff"
                    : "Customer"}
              </small>
            </span>
          </li>
        );
      })}
    </AnimatedList>
  );
}

/** Business-side appointment details: one place for every lifecycle action. */
export function AppointmentDrawer() {
  const demo = useDemo();
  const mutate = useAppointmentMutation();
  const canWrite = !demo.persistentWorkspace || demo.persistentWorkspace.canWrite === true;
  const saving = demo.persistentWorkspace?.saving === true;
  const { selectedId, select, appointments, prefs, today, run, business } = demo;
  const a = appointments.find((x) => x.id === selectedId);
  const [rescheduling, setRescheduling] = useState(false);
  const [pick, setPick] = useState({ date: "", time: "" });
  const [notes, setNotes] = useState("");

  useEffect(() => {
    setRescheduling(false);
    setPick({ date: a?.date ?? "", time: "" });
    setNotes(a?.notes ?? "");
    // Reset only when a different appointment is opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, a?.serverId]);

  return (
    <Dialog
      open={!!a}
      onOpenChange={(open) => {
        if (!open) select(null);
      }}
    >
      <DialogContent className="appointment-dialog appointment-drawer">
        {a && details(a)}
      </DialogContent>
    </Dialog>
  );

  function details(a: Appointment) {
    const service = serviceOf(demo, a);
    const policy = a.reconfirmationPolicy || effectiveReconfirmationPolicy(prefs);
    const phase = reconfirmationPhase(a, prefs, today);
    const timeline = reconfirmationTimeline(a, prefs);
    const started =
      a.startsAt !== undefined && today.instant !== undefined
        ? a.startsAt <= today.instant
        : startOf(a) <= today.abs;
    const original =
      a.originalId !== undefined
        ? appointments.find((x) => (x.serverId ?? x.id) === a.originalId)
        : undefined;
    const successor = appointments.find((x) => x.originalId === (a.serverId ?? a.id));
    const move = (
      to: Parameters<typeof transitionAppointment>[2],
      success: string,
      reason?: string,
    ) => {
      if (to === "Confirmed" || to === "Pending verification" || to === "Awaiting reconfirmation")
        return;
      return mutate(
        a,
        { kind: "appointment.status", status: to, ...(reason ? { reason } : {}) },
        (s, now) => transitionAppointment(s, a.id, to, "business", now, reason),
        success,
      );
    };

    return (
      <>
        <span className="eyebrow">APPOINTMENT #{a.id}</span>
        <DialogTitle>{a.name}</DialogTitle>
        <DialogDescription>
          {a.service} · {a.duration} minutes
        </DialogDescription>
        <StatusBadge status={a.status} />

        {a.reminderSentAt && a.status === "Awaiting reconfirmation" && (
          <p className="inset-panel">
            {demo.persistentWorkspace
              ? "The notification provider acknowledged the reminder request"
              : "A simulated reminder was recorded"}{" "}
            at {stamp(a.reminderSentAt)}. Customer confirmation is still pending.
          </p>
        )}
        {a.reconfirmedAt && (
          <p className="inset-panel">
            Attendance confirmation recorded at {stamp(a.reconfirmedAt)}.
          </p>
        )}

        <dl className="detail-grid">
          <div>
            <CalendarDays size={18} aria-hidden="true" />
            <dt>{formatDate(a.date, "full")}</dt>
            <dd>
              {formatTime(a.time)} – {formatTime(appointmentEndTime(a, prefs.timezone))}
              {a.timezone && a.timezone !== prefs.timezone && (
                <small>
                  Shown in {prefs.timezone}; originally booked in {a.timezone}.
                </small>
              )}
            </dd>
          </div>
          <div>
            <UserRound size={18} aria-hidden="true" />
            <dt>Specialist</dt>
            <dd>{a.staff}</dd>
          </div>
          <div>
            <Mail size={18} aria-hidden="true" />
            <dt>Contact</dt>
            <dd>
              {a.email}
              {a.phone ? ` · ${a.phone}` : ""}
            </dd>
          </div>
          <div>
            <MapPin size={18} aria-hidden="true" />
            <dt>Location</dt>
            <dd>
              {service.location === "Virtual" ? "Virtual meeting" : `${business} · In person`}
            </dd>
          </div>
        </dl>

        {phase !== "none" && (
          <p className="inset-panel">
            <strong>Waiting for the customer to reconfirm.</strong>{" "}
            {phase === "awaiting" &&
              `Deadline ${formatTime(toTime(((timeline.deadlineAt % 1440) + 1440) % 1440))}, then a ${policy.grace}-minute grace period.`}
            {phase === "grace" &&
              `The deadline has passed; the ${policy.grace}-minute grace period is running.`}
            {phase === "overdue" &&
              (policy.manualReview
                ? "Deadline and grace period have passed. Your policy asks staff to review before releasing."
                : "Deadline and grace period have passed.")}
          </p>
        )}
        {original && (
          <button className="link-row" onClick={() => select(original.id)}>
            <Link2 size={16} aria-hidden="true" />
            <span>
              Recovered by Slot Rescue from #{original.id}, released by {original.name}
            </span>
            <ArrowRight size={15} aria-hidden="true" />
          </button>
        )}
        {successor && (
          <button className="link-row" onClick={() => select(successor.id)}>
            <Link2 size={16} aria-hidden="true" />
            <span>
              This slot was recovered by {successor.name} (#{successor.id})
            </span>
            <ArrowRight size={15} aria-hidden="true" />
          </button>
        )}
        {a.status === "Cancelled" && !successor && (
          <p className="inset-panel">
            {a.recovery === "open"
              ? "This slot is held for the waitlist. "
              : "This slot is back in ordinary availability. "}
            {a.recovery === "open" && (
              <Link className="text-button" to="/waitlist" onClick={() => select(null)}>
                Open Slot Rescue <ArrowRight size={14} />
              </Link>
            )}
          </p>
        )}

        <div className="drawer-actions">
          {a.status === "Pending verification" && (
            <button
              className="button primary"
              disabled={!canWrite || saving}
              onClick={() =>
                mutate(
                  a,
                  { kind: "appointment.verify" },
                  (s, now) => verifyAppointment(s, a.id, "business", now),
                  "Marked as verified. Appointment confirmed.",
                )
              }
            >
              <ShieldCheck size={16} />
              Mark as verified
            </button>
          )}
          {(a.status === "Confirmed" || a.status === "Awaiting reconfirmation") &&
            a.date <= today.date && (
              <button
                className="button primary"
                disabled={!canWrite || saving}
                onClick={() => move("In progress", `${a.name} checked in.`)}
              >
                <Check size={16} />
                Check in
              </button>
            )}
          {a.status === "In progress" && (
            <button
              className="button primary"
              disabled={!canWrite || saving}
              onClick={() => move("Completed", "Appointment completed.")}
            >
              <Check size={16} />
              Complete appointment
            </button>
          )}
          {a.status === "Awaiting reconfirmation" && (
            <button
              className="button"
              disabled={!canWrite || saving}
              onClick={() =>
                mutate(
                  a,
                  { kind: "appointment.reconfirm" },
                  (s, now) => reconfirmAppointment(s, a.id, "business", now),
                  "Confirmation recorded.",
                )
              }
            >
              <CircleCheck size={16} />
              Record customer’s confirmation
            </button>
          )}
          {(a.status === "Confirmed" || a.status === "Awaiting reconfirmation") && !started && (
            <button
              className="button"
              disabled={!!demo.persistentWorkspace}
              title={demo.persistentWorkspace ? "Reminder delivery is not configured." : undefined}
              onClick={() =>
                run((s, now) => sendReminder(s, a.id, now), {
                  success:
                    "Simulated reminder sent. The appointment now waits for the customer’s answer.",
                })
              }
            >
              <Bell size={16} />
              {a.reminderSentAt ? "Resend reminder" : "Send reminder"}
            </button>
          )}
          {!demo.persistentWorkspace &&
            service.location === "Virtual" &&
            a.status !== "Cancelled" &&
            a.status !== "No-show" && (
              <Link
                className="button"
                to="/meeting"
                search={{ id: a.id }}
                onClick={() => select(null)}
              >
                <Video size={16} />
                Open meeting room
              </Link>
            )}
          {isUpcoming(a.status) && (
            <button
              className="button"
              aria-expanded={rescheduling}
              disabled={!canWrite || saving}
              onClick={() => setRescheduling((v) => !v)}
            >
              <CalendarDays size={16} />
              Reschedule
            </button>
          )}
          {(a.status === "Confirmed" || a.status === "Awaiting reconfirmation") && started && (
            <Confirm
              title="Record a no-show?"
              description={`${a.name} will be marked as not attending. You can correct this later from the appointment.`}
              confirmLabel="Record no-show"
              onConfirm={() => move("No-show", "No-show recorded.")}
            >
              <button className="button" disabled={!canWrite || saving}>
                Record no-show
              </button>
            </Confirm>
          )}
          {(phase === "grace" || phase === "overdue") && (
            <Confirm
              title="Release this slot?"
              description="The appointment is cancelled because no reconfirmation arrived, and the time is held for your waitlist. The history is kept."
              confirmLabel="Release slot"
              onConfirm={() =>
                run((s, now) => releaseAfterReview(s, a.id, now), {
                  success: "Slot released after review.",
                })
              }
            >
              <button
                className="button danger"
                disabled={!!demo.persistentWorkspace}
                title={
                  demo.persistentWorkspace ? "Automated recovery is not configured." : undefined
                }
              >
                <RefreshCw size={16} />
                Release unconfirmed slot
              </button>
            </Confirm>
          )}
          {(isUpcoming(a.status) || a.status === "In progress") && (
            <Confirm
              title="Cancel this appointment?"
              description={
                demo.persistentWorkspace
                  ? `${a.name}'s ${a.service} will be cancelled. The time becomes available again and the appointment history is kept.`
                  : `${a.name}'s ${a.service} will be cancelled. Future slots are held for your waitlist; the appointment history is kept.`
              }
              confirmLabel="Cancel appointment"
              onConfirm={() => move("Cancelled", "Appointment cancelled.")}
            >
              <button className="button danger" disabled={!canWrite || saving}>
                <XCircle size={16} />
                Cancel appointment
              </button>
            </Confirm>
          )}
          {(a.status === "Completed" || a.status === "No-show") && (
            <button
              className="button"
              disabled={!canWrite || saving}
              onClick={() =>
                mutate(
                  a,
                  {
                    kind: "appointment.attendance",
                    status: a.status === "Completed" ? "No-show" : "Completed",
                  },
                  (s, now) =>
                    correctAttendance(
                      s,
                      a.id,
                      a.status === "Completed" ? "No-show" : "Completed",
                      now,
                    ),
                  "Attendance record corrected.",
                )
              }
            >
              <PencilLine size={16} />
              Correct to {a.status === "Completed" ? "no-show" : "attended"}
            </button>
          )}
        </div>

        <Collapse open={rescheduling}>
          <div className="inset-panel reschedule-panel">
            <h3>Choose a new time with {a.staff}</h3>
            <SlotPicker
              service={{ ...service, duration: a.duration, buffer: a.buffer ?? service.buffer }}
              staffName={a.staff}
              date={pick.date}
              time={pick.time}
              excludeId={a.id}
              audience="business"
              onChange={setPick}
            />
            <button
              className="button primary"
              disabled={!pick.time || !canWrite || saving}
              onClick={async () => {
                if (
                  !(
                    await mutate(
                      a,
                      { kind: "appointment.reschedule", date: pick.date, time: pick.time },
                      (s, now) =>
                        rescheduleAppointment(s, a.id, pick.date, pick.time, "business", now),
                      "Appointment rescheduled.",
                    )
                  ).error
                )
                  setRescheduling(false);
              }}
            >
              Save new time
            </button>
          </div>
        </Collapse>

        <h3>Activity</h3>
        {demo.persistentWorkspace && canWrite && isUpcoming(a.status) && (
          <ManagementLinkControls key={a.serverId} appointment={a} />
        )}
        {demo.persistentWorkspace?.historyPage?.loading ? (
          <p role="status">Loading activity…</p>
        ) : (
          <ActivityTimeline history={a.history} />
        )}
        {demo.persistentWorkspace?.historyPage && (
          <div className="dialog-actions">
            {demo.persistentWorkspace.historyPage.error && (
              <div role="alert">
                <p>{demo.persistentWorkspace.historyPage.error}</p>
                <button className="button" onClick={demo.persistentWorkspace.historyPage.retry}>
                  Refresh activity
                </button>
              </div>
            )}
            <button
              className="button compact"
              disabled={
                demo.persistentWorkspace.historyPage.loading ||
                !demo.persistentWorkspace.historyPage.hasPrevious
              }
              onClick={demo.persistentWorkspace.historyPage.previous}
            >
              Newer activity
            </button>
            <button
              className="button compact"
              disabled={
                demo.persistentWorkspace.historyPage.loading ||
                !demo.persistentWorkspace.historyPage.hasNext
              }
              onClick={demo.persistentWorkspace.historyPage.next}
            >
              Older activity
            </button>
          </div>
        )}

        <label className="field">
          <span>Internal notes</span>
          <textarea
            maxLength={4000}
            disabled={!canWrite || saving}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Visible to your team only"
          />
        </label>
        <button
          className="button compact"
          disabled={notes.trim() === a.notes || !canWrite || saving}
          onClick={() =>
            mutate(
              a,
              { kind: "appointment.notes", notes },
              (s, now) => saveNotes(s, a.id, notes, now),
              "Note saved.",
            )
          }
        >
          Save note
        </button>
      </>
    );
  }
}
