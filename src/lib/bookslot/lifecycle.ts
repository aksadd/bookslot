import type { Appointment, Preferences, ServiceReconfirmationPolicy, Status, Zoned } from "./types";
import { absMinutes } from "./time.ts";

export const transitions: Record<Status, Status[]> = {
  "Pending verification": ["Confirmed", "Cancelled"],
  Confirmed: ["Awaiting reconfirmation", "In progress", "Cancelled", "No-show"],
  "Awaiting reconfirmation": ["Confirmed", "In progress", "Cancelled", "No-show"],
  "In progress": ["Completed", "Cancelled"],
  Completed: [],
  Cancelled: [],
  "No-show": [],
};

export const canTransition = (from: Status, to: Status) => transitions[from].includes(to);

/** Statuses a customer or the business can still reschedule, reconfirm or cancel. */
export const isUpcoming = (status: Status) =>
  status === "Confirmed" ||
  status === "Awaiting reconfirmation" ||
  status === "Pending verification";

export const statusTone = (status: Status) =>
  status === "Confirmed" || status === "Completed"
    ? "good"
    : status === "Cancelled" || status === "No-show"
      ? "bad"
      : status === "In progress"
        ? "active"
        : "pending";

export const startOf = (a: Pick<Appointment, "date" | "time">) => absMinutes(a.date, a.time);

export function effectiveReconfirmationPolicy(
  preferences: Preferences,
  override?: ServiceReconfirmationPolicy,
): ServiceReconfirmationPolicy {
  const workspace: ServiceReconfirmationPolicy = {
    enabled: preferences.reminder > 0 && (preferences.channels?.length ?? 0) > 0,
    reminder: preferences.reminder ?? 0,
    deadline: preferences.deadline ?? 0,
    grace: preferences.grace ?? 0,
    autoRelease: preferences.autoRelease ?? false,
    manualReview: preferences.manualReview ?? true,
    channels: [...(preferences.channels ?? [])],
  };
  if (!override) return workspace;
  if (!override.enabled)
    return {
      enabled: false,
      reminder: override.reminder,
      deadline: override.deadline,
      grace: override.grace,
      autoRelease: false,
      manualReview: true,
      channels: [],
    };
  return { ...workspace, ...override, channels: [...override.channels] };
}

export function isServiceReconfirmationPolicy(
  value: unknown,
): value is ServiceReconfirmationPolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const policy = value as Record<string, unknown>;
  const enabled = policy["enabled"];
  const reminder = policy["reminder"];
  const deadline = policy["deadline"];
  const grace = policy["grace"];
  const autoRelease = policy["autoRelease"];
  const manualReview = policy["manualReview"];
  const channels = policy["channels"];
  if (
    Object.keys(policy).some(
      (key) =>
        ![
          "enabled",
          "reminder",
          "deadline",
          "grace",
          "autoRelease",
          "manualReview",
          "channels",
        ].includes(key),
    ) ||
    typeof enabled !== "boolean" ||
    !Number.isInteger(reminder) ||
    Number(reminder) < 1 ||
    Number(reminder) > 720 ||
    !Number.isInteger(deadline) ||
    Number(deadline) < 1 ||
    Number(deadline) > 720 ||
    Number(deadline) >= Number(reminder) ||
    !Number.isInteger(grace) ||
    Number(grace) < 0 ||
    Number(grace) > 1440 ||
    typeof autoRelease !== "boolean" ||
    typeof manualReview !== "boolean" ||
    !Array.isArray(channels) ||
    channels.length > 3 ||
    new Set(channels).size !== channels.length ||
    channels.some((channel) => !["Email", "SMS", "WhatsApp"].includes(String(channel))) ||
    (enabled && channels.length === 0) ||
    (enabled && autoRelease && !manualReview && Number(grace) >= Number(deadline) * 60)
  )
    return false;
  return true;
}

/** Converts the immutable database wire format into the shared domain policy. */
export function policyFromReconfirmationSnapshot(
  value: unknown,
): ServiceReconfirmationPolicy | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const snapshot = value as Record<string, unknown>;
  const candidate = {
    enabled: snapshot["policyEnabled"],
    reminder: snapshot["reminderHours"],
    deadline: snapshot["deadlineHours"],
    grace: snapshot["graceMinutes"],
    autoRelease: snapshot["autoRelease"],
    manualReview: snapshot["manualReview"],
    channels: snapshot["channels"],
  };
  return isServiceReconfirmationPolicy(candidate) ? candidate : undefined;
}

/** Reminder, deadline and grace moments for one appointment, in wall-clock minutes. */
export function reconfirmationTimeline(
  a: Pick<Appointment, "date" | "time"> &
    Partial<Pick<Appointment, "startsAt" | "reconfirmationPolicy">>,
  prefs: Preferences,
) {
  const start = startOf(a);
  const policy = a.reconfirmationPolicy || effectiveReconfirmationPolicy(prefs);
  const deadlineAt = start - policy.deadline * 60;
  return {
    start,
    reminderAt: start - policy.reminder * 60,
    deadlineAt,
    graceEndsAt: deadlineAt + prefs.grace,
  };
}

export type ReconfirmationPhase = "none" | "awaiting" | "grace" | "overdue";

export function reconfirmationPhase(
  a: Appointment,
  prefs: Preferences,
  now: Zoned,
): ReconfirmationPhase {
  if (a.status !== "Awaiting reconfirmation") return "none";
  const policy = a.reconfirmationPolicy || effectiveReconfirmationPolicy(prefs);
  if (a.startsAt !== undefined && now.instant !== undefined) {
    const deadlineAt = a.startsAt - policy.deadline * 60 * 60000;
    const graceEndsAt = deadlineAt + policy.grace * 60000;
    if (now.instant < deadlineAt) return "awaiting";
    return now.instant < graceEndsAt ? "grace" : "overdue";
  }
  const { deadlineAt, graceEndsAt } = reconfirmationTimeline(a, prefs);
  if (now.abs < deadlineAt) return "awaiting";
  return now.abs < graceEndsAt ? "grace" : "overdue";
}

/** A confirmed appointment inside the reminder window that has not been asked yet. */
export function reminderDue(a: Appointment, prefs: Preferences, now: Zoned) {
  if (a.status !== "Confirmed" || a.reminderSentAt || a.reconfirmedAt) return false;
  const policy = a.reconfirmationPolicy || effectiveReconfirmationPolicy(prefs);
  if (!policy.enabled) return false;
  if (a.startsAt !== undefined && now.instant !== undefined) {
    const reminderAt = a.startsAt - policy.reminder * 60 * 60000;
    return now.instant >= reminderAt && now.instant < a.startsAt;
  }
  const { start, reminderAt } = reconfirmationTimeline(a, prefs);
  return now.abs >= reminderAt && now.abs < start;
}

/** Customers may change a booking themselves only outside the cancellation notice period. */
export function customerCanChange(a: Appointment, prefs: Preferences, now: Zoned) {
  const minutesUntil =
    a.startsAt !== undefined && now.instant !== undefined
      ? (a.startsAt - now.instant) / 60000
      : startOf(a) - now.abs;
  return isUpcoming(a.status) && minutesUntil >= prefs.cancellation * 60;
}
