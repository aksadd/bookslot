import { randomUUID } from "node:crypto";
import { effectiveReconfirmationPolicy } from "../lib/bookslot/lifecycle.ts";
import type { Preferences, ServiceReconfirmationPolicy } from "../lib/bookslot/types.ts";
import type { TransactionConnection } from "./transaction.ts";

/** Persist an immutable timing/action snapshot and the reminder event in the booking transaction. */
export async function scheduleReconfirmationReminder(
  connection: TransactionConnection,
  organizationId: string,
  appointmentId: string,
  version: number,
  operationId: string,
  preferences: Preferences,
  override?: ServiceReconfirmationPolicy,
) {
  const policy = effectiveReconfirmationPolicy(preferences, override);
  const snapshot = {
    policyVersion: 1,
    policyEnabled: policy.enabled,
    reminderHours: policy.reminder,
    deadlineHours: policy.deadline,
    graceMinutes: policy.grace,
    autoRelease: policy.autoRelease,
    manualReview: policy.manualReview,
    waitlistRecovery: preferences.waitlistRecovery,
    recoveryMode: preferences.recoveryMode,
    channels: [...policy.channels],
    timezone: preferences.timezone,
  };
  await connection.query(
    `UPDATE appointments SET reconfirmation_policy_snapshot=$3,reconfirmation_reminder_sent_at=NULL,
      reconfirmation_deadline_processed_at=NULL WHERE organization_id=$1 AND id=$2`,
    [organizationId, appointmentId, JSON.stringify(snapshot)],
  );
  if (!policy.enabled || policy.channels.length === 0 || policy.reminder <= 0) return;
  await connection.query(
    "INSERT INTO outbox(id,organization_id,kind,aggregate_id,payload) VALUES($1,$2,$3,$4,$5)",
    [
      randomUUID(),
      organizationId,
      `appointment.reconfirmation.reminder.v${version}`,
      appointmentId,
      JSON.stringify({ version, operationId }),
    ],
  );
}
