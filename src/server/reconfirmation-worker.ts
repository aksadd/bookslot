import { createHash, createHmac } from "node:crypto";
import { rows } from "./booking-contract.ts";
import type { OutboxProcessor, OutboxReference, OutboxResult } from "./outbox-worker.ts";
import { inOutboxTransaction } from "./outbox-worker.ts";
import type { TransactionConnection, TransactionPool } from "./transaction.ts";

export type ReconfirmationMessage = Readonly<{
  kind: "appointment-reconfirmation";
  to: string;
  customerName: string;
  confirmationUrl: string;
  service: string;
  staff: string;
  date: string;
  time: string;
  timezone: string;
  channels: readonly string[];
}>;
export type ReconfirmationProvider = {
  ready: true;
  supportsIdempotency: true;
  send: (
    message: ReconfirmationMessage,
    input: { idempotencyKey: string; signal: AbortSignal },
  ) => Promise<OutboxResult>;
  reconcile: (input: { idempotencyKey: string; signal: AbortSignal }) => Promise<OutboxResult>;
};
type Configuration = {
  origin: string;
  currentKeyId: string;
  keys: ReadonlyMap<string, Buffer>;
  clock?: () => number;
};
const safeConfiguration = (input: Configuration) => {
  const origin = new URL(input.origin);
  if (
    origin.origin !== input.origin ||
    (origin.protocol !== "https:" &&
      !["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)) ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(input.currentKeyId) ||
    !input.keys.has(input.currentKeyId) ||
    [...input.keys].some(([id, key]) => !/^[A-Za-z0-9_-]{1,64}$/.test(id) || key.length !== 32)
  )
    throw new Error("Reconfirmation worker configuration unavailable");
  return { origin: origin.origin, clock: input.clock ?? Date.now };
};
const capability = (key: Buffer, organizationId: string, eventId: string) =>
  createHmac("sha256", key)
    .update(`bookslot-reconfirmation-v1\0${organizationId}\0${eventId}`)
    .digest("base64url");
const tokenHash = (value: string) => createHash("sha256").update(value).digest("hex");

async function valid(
  connection: TransactionConnection,
  event: OutboxReference,
  kind: "reminder" | "deadline",
  now: number,
) {
  if (!event.version) return false;
  const [result] = await rows<{ valid: boolean }>(
    connection,
    "SELECT bookslot_reconfirmation_valid($1,$2,$3,$4,$5,$6) AS valid",
    [event.organizationId, event.outboxId, event.aggregateId, event.version, kind, new Date(now)],
  );
  return result?.valid === true;
}

export function createReconfirmationReminderProcessor(
  pool: TransactionPool,
  provider: ReconfirmationProvider,
  configuration: Configuration,
): OutboxProcessor {
  const { origin, clock } = safeConfiguration(configuration);
  if (provider?.ready !== true || provider.supportsIdempotency !== true)
    throw new Error("Reconfirmation provider is not ready");
  const markSent = async (event: OutboxReference) => {
    if (!event.version) return false;
    const [result] = await inOutboxTransaction(pool, event.organizationId, "worker", (connection) =>
      rows<{ bookslot_reconfirmation_reminder_sent: boolean }>(
        connection,
        "SELECT bookslot_reconfirmation_reminder_sent($1,$2,$3,$4,$5)",
        [event.organizationId, event.outboxId, event.aggregateId, event.version, new Date(clock())],
      ),
    );
    return result?.bookslot_reconfirmation_reminder_sent === true;
  };
  const reconcile = async (
    event: OutboxReference,
    input: { idempotencyKey: string; signal: AbortSignal },
  ) => {
    const result = await provider.reconcile(input);
    if (result.status === "completed") await markSent(event);
    return result;
  };
  return {
    ready: true,
    supportsIdempotency: true,
    consumer: "appointment-reconfirmation-reminder",
    eventKinds: [],
    eventKindPrefixes: ["appointment.reconfirmation.reminder.v"],
    schedule: async (connection, event) => {
      if (!event.version) return null;
      const [schedule] = await rows<{ due_at: Date; expires_at: Date }>(
        connection,
        "SELECT * FROM bookslot_reconfirmation_schedule($1,$2,$3,$4,'reminder')",
        [event.organizationId, event.outboxId, event.aggregateId, event.version],
      );
      return schedule
        ? { dueAt: schedule.due_at.getTime(), expiresAt: schedule.expires_at.getTime() }
        : null;
    },
    validate: async (connection, event) =>
      (await valid(connection, event, "reminder", clock())) ? "ready" : "obsolete",
    execute: async (event, input) => {
      if (!event.version) return { status: "permanent" };
      const keyRows = await inOutboxTransaction(
        pool,
        event.organizationId,
        "worker",
        (connection) =>
          rows<{ key_id: string | null }>(
            connection,
            "SELECT bookslot_reconfirmation_key_for_event($1,$2) AS key_id",
            [event.organizationId, event.outboxId],
          ),
      );
      const keyId = keyRows[0]?.key_id ?? configuration.currentKeyId;
      const key = configuration.keys.get(keyId);
      if (!key) return { status: "retryable", retryAfterMs: 60000 };
      const token = capability(key, event.organizationId, event.outboxId);
      const [prepared] = await inOutboxTransaction(
        pool,
        event.organizationId,
        "worker",
        (connection) =>
          rows<{
            result_state: string;
            customer_email: string | null;
            customer_name: string | null;
            service_name: string | null;
            staff_name: string | null;
            local_date: string | null;
            local_time: string | null;
            timezone: string | null;
            channels: string[] | null;
          }>(
            connection,
            `SELECT result_state,customer_email,customer_name,appointment_id,appointment_version,
              service_name,staff_name,to_char(local_date,'YYYY-MM-DD') AS local_date,
              to_char(local_time,'HH24:MI') AS local_time,timezone,channels
             FROM bookslot_reconfirmation_prepare_reminder_v2($1,$2,$3,$4,$5,$6,$7)`,
            [
              event.organizationId,
              event.outboxId,
              event.aggregateId,
              event.version,
              tokenHash(token),
              keyId,
              new Date(clock()),
            ],
          ),
      );
      if (!prepared || prepared.result_state !== "ready") return { status: "completed" };
      if (
        !prepared.customer_email ||
        !prepared.customer_name ||
        !prepared.service_name ||
        !prepared.staff_name ||
        !prepared.local_date ||
        !prepared.local_time ||
        !prepared.timezone ||
        !Array.isArray(prepared.channels) ||
        prepared.channels.length === 0 ||
        prepared.channels.some((channel) => !["Email", "SMS", "WhatsApp"].includes(channel))
      )
        return { status: "permanent" };
      const url = new URL("/manage", origin);
      url.searchParams.set("business", event.organizationId);
      url.hash = new URLSearchParams({ cap: token }).toString();
      const result = await provider.send(
        {
          kind: "appointment-reconfirmation",
          to: prepared.customer_email,
          customerName: prepared.customer_name,
          confirmationUrl: url.toString(),
          service: prepared.service_name,
          staff: prepared.staff_name,
          date: prepared.local_date,
          time: prepared.local_time.slice(0, 5),
          timezone: prepared.timezone,
          channels: prepared.channels,
        },
        input,
      );
      if (result.status === "completed") await markSent(event);
      return result;
    },
    reconcile,
  };
}

export function createReconfirmationDeadlineProcessor(
  pool: TransactionPool,
  configuration: { clock?: () => number } = {},
): OutboxProcessor {
  const clock = configuration.clock ?? Date.now;
  return {
    ready: true,
    supportsIdempotency: true,
    consumer: "appointment-reconfirmation-deadline",
    eventKinds: [],
    eventKindPrefixes: ["appointment.reconfirmation.deadline.v"],
    schedule: async (connection, event) => {
      if (!event.version) return null;
      const [schedule] = await rows<{ due_at: Date; expires_at: Date }>(
        connection,
        "SELECT * FROM bookslot_reconfirmation_schedule($1,$2,$3,$4,'deadline')",
        [event.organizationId, event.outboxId, event.aggregateId, event.version],
      );
      return schedule
        ? { dueAt: schedule.due_at.getTime(), expiresAt: schedule.expires_at.getTime() }
        : null;
    },
    validate: async (connection, event) =>
      (await valid(connection, event, "deadline", clock())) ? "ready" : "obsolete",
    execute: async (event) => {
      if (!event.version) return { status: "permanent" };
      await inOutboxTransaction(pool, event.organizationId, "worker", (connection) =>
        connection.query("SELECT bookslot_reconfirmation_deadline($1,$2,$3,$4,$5)", [
          event.organizationId,
          event.outboxId,
          event.aggregateId,
          event.version,
          new Date(clock()),
        ]),
      );
      return { status: "completed" };
    },
    reconcile: async () => ({ status: "absent" }),
  };
}
