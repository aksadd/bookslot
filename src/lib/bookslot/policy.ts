// Policy Simulator: a pure "what would happen" walk through the configured
// reconfirmation and recovery policy. It never touches real appointments.
import type { Preferences } from "./types";

export type Scenario = {
  response: "on-time" | "grace" | "cancels" | "silent";
  staffDecision: "release" | "keep";
  waitlist: "accepts" | "declines" | "empty";
};

export type PolicyStep = {
  when: string;
  title: string;
  detail: string;
  state: string;
  tone: "good" | "pending" | "bad" | "active";
};
export type PolicyOutcome = {
  steps: PolicyStep[];
  outcome: "kept" | "recovered" | "returned" | "cancelled-unfilled";
  summary: string;
};

const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;

export function simulatePolicy(prefs: Preferences, scenario: Scenario): PolicyOutcome {
  const channels = prefs.channels.length
    ? prefs.channels.join(" and ")
    : "no channel (none selected)";
  const steps: PolicyStep[] = [
    {
      when: "Booking day",
      title: "Appointment booked",
      state: "Confirmed",
      tone: "good",
      detail: `The customer sees the ${plural(prefs.cancellation, "hour")} cancellation notice and the reconfirmation terms before confirming.`,
    },
    {
      when: `${plural(prefs.reminder, "hour")} before`,
      title: "Reminder asks for reconfirmation",
      state: "Awaiting reconfirmation",
      tone: "pending",
      detail: `A simulated reminder goes out by ${channels}. Sending it does not confirm anything — only the customer's answer does.`,
    },
  ];
  const deadline = `${plural(prefs.deadline, "hour")} before`;
  const recovery = (): PolicyOutcome => {
    if (!prefs.waitlistRecovery) {
      steps.push({
        when: "Right away",
        title: "Slot returns to availability",
        state: "Open slot",
        tone: "pending",
        detail: "Waitlist recovery is switched off, so the time is simply bookable again.",
      });
      return {
        steps,
        outcome: "returned",
        summary: "The time is open for ordinary booking again.",
      };
    }
    steps.push({
      when: "Right away",
      title: "Slot held for the waitlist",
      state: "Slot Rescue",
      tone: "active",
      detail:
        prefs.recoveryMode === "auto"
          ? `The longest-waiting eligible customer is offered the slot automatically for ${plural(prefs.offerMinutes, "minute")}.`
          : `The slot appears in the Slot Recovery Center. Staff choose who receives a ${plural(prefs.offerMinutes, "minute")} offer.`,
    });
    if (scenario.waitlist === "accepts") {
      steps.push({
        when: "Within the offer window",
        title: "Waiting customer accepts",
        state: "Recovered",
        tone: "good",
        detail:
          "A new, linked appointment is created. The cancelled original and its history stay on record.",
      });
      return {
        steps,
        outcome: "recovered",
        summary: "The slot is recovered by a waiting customer.",
      };
    }
    steps.push(
      scenario.waitlist === "declines"
        ? {
            when: "Offer window",
            title: "Offer declined or expired",
            state: "Next in line",
            tone: "pending",
            detail:
              "The next eligible waiting customer can be offered the slot. When nobody is left, it returns to availability.",
          }
        : {
            when: "Right away",
            title: "Nobody eligible is waiting",
            state: "No offer",
            tone: "pending",
            detail: "No waiting customer matches this service and specialist.",
          },
    );
    steps.push({
      when: "Afterwards",
      title: "Slot returns to availability",
      state: "Open slot",
      tone: "pending",
      detail: "The time is bookable on the public booking page again.",
    });
    return {
      steps,
      outcome: "returned",
      summary: "Nobody took the slot, so it is open for ordinary booking.",
    };
  };

  if (scenario.response === "on-time") {
    steps.push({
      when: `Before the deadline (${deadline})`,
      title: "Customer reconfirms",
      state: "Confirmed",
      tone: "good",
      detail: "The appointment is protected. No further action is taken.",
    });
    return { steps, outcome: "kept", summary: "The appointment stays booked." };
  }
  if (scenario.response === "cancels") {
    steps.push({
      when: "After the reminder",
      title: "Customer cancels",
      state: "Cancelled",
      tone: "bad",
      detail: `Self-service cancellation is open until ${plural(prefs.cancellation, "hour")} before the appointment. The history is kept.`,
    });
    return recovery();
  }
  steps.push({
    when: deadline,
    title: "Deadline passes without an answer",
    state: "Awaiting reconfirmation",
    tone: "pending",
    detail: `A ${plural(prefs.grace, "minute")} grace period begins. Nothing is released yet.`,
  });
  if (scenario.response === "grace") {
    steps.push({
      when: `Within ${plural(prefs.grace, "minute")}`,
      title: "Customer reconfirms during grace",
      state: "Confirmed",
      tone: "good",
      detail: "A late answer inside the grace period still protects the appointment.",
    });
    return { steps, outcome: "kept", summary: "The appointment stays booked." };
  }
  if (prefs.manualReview) {
    steps.push({
      when: "Grace period ends",
      title: "Staff review required",
      state: "Needs review",
      tone: "pending",
      detail:
        "Manual review is on, so nothing is released automatically. The appointment appears in the attention inbox.",
    });
    if (scenario.staffDecision === "keep") {
      steps.push({
        when: "Staff decision",
        title: "Staff keep the appointment",
        state: "Awaiting reconfirmation",
        tone: "pending",
        detail: "The booking stays in place, for example after a phone call.",
      });
      return { steps, outcome: "kept", summary: "Staff kept the appointment after review." };
    }
    steps.push({
      when: "Staff decision",
      title: "Staff release the slot",
      state: "Cancelled",
      tone: "bad",
      detail: "The release and its reason are written to the appointment history.",
    });
    return recovery();
  }
  if (!prefs.autoRelease) {
    steps.push({
      when: "Grace period ends",
      title: "Appointment retained",
      state: "Awaiting reconfirmation",
      tone: "pending",
      detail: "Automatic release is off and no review is required, so the booking simply stays.",
    });
    return { steps, outcome: "kept", summary: "Nothing is released under the current policy." };
  }
  steps.push({
    when: "Grace period ends",
    title: "Slot released automatically",
    state: "Cancelled",
    tone: "bad",
    detail:
      "Under the disclosed policy the unconfirmed appointment is cancelled and its history kept.",
  });
  return recovery();
}
