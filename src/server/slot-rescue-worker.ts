import { createHash, createHmac } from "node:crypto";
import { rows } from "./booking-contract.ts";
import type { OutboxProcessor, OutboxReference, OutboxResult } from "./outbox-worker.ts";
import { inOutboxTransaction } from "./outbox-worker.ts";
import type { TransactionConnection, TransactionPool } from "./transaction.ts";

export type SlotRescueMessage = Readonly<{
  kind: "slot-rescue-offer";
  to: string;
  customerName: string;
  offerUrl: string;
  offerId: string;
  service: string;
  staff: string;
  date: string;
  time: string;
  timezone: string;
  expiresAt: number;
}>;
export type SlotRescueProviderResult = OutboxResult;
/** The provider must support stable idempotency keys and outcome reconciliation. */
export type SlotRescueProvider = {
  ready: true;
  supportsIdempotency: true;
  send: (
    message: SlotRescueMessage,
    input: { idempotencyKey: string; signal: AbortSignal },
  ) => Promise<SlotRescueProviderResult>;
  reconcile: (input: {
    idempotencyKey: string;
    signal: AbortSignal;
  }) => Promise<SlotRescueProviderResult>;
};

type WorkerConfig = {
  origin: string;
  currentKeyId: string;
  keys: ReadonlyMap<string, Buffer>;
  clock?: () => number;
};
const safeConfig = (configuration: WorkerConfig) => {
  const origin = new URL(configuration.origin);
  if (
    origin.origin !== configuration.origin ||
    (origin.protocol !== "https:" &&
      !["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)) ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(configuration.currentKeyId) ||
    !configuration.keys.has(configuration.currentKeyId) ||
    [...configuration.keys].some(
      ([id, key]) => !/^[A-Za-z0-9_-]{1,64}$/.test(id) || key.length !== 32,
    )
  )
    throw new Error("Slot Rescue worker configuration unavailable");
  return { origin: origin.origin, clock: configuration.clock ?? Date.now };
};
const capability = (key: Buffer, organizationId: string, eventId: string) =>
  createHmac("sha256", key)
    .update(`bookslot-slot-rescue-v1\0${organizationId}\0${eventId}`)
    .digest("base64url");
const tokenHash = (value: string) => createHash("sha256").update(value).digest("hex");

async function rescueEventValid(
  connection: TransactionConnection,
  event: OutboxReference,
  now: number,
) {
  if (!event.version) return false;
  const [result] = await rows<{ valid: boolean }>(
    connection,
    "SELECT bookslot_slot_rescue_event_valid_v2($1,$2,$3,$4,$5) AS valid",
    [event.organizationId, event.outboxId, event.aggregateId, event.version, new Date(now)],
  );
  return result?.valid === true;
}

/** Auto issues offers only when a real approved provider adapter is installed. */
export function createAutomaticSlotRescueProcessor(
  pool: TransactionPool,
  provider: SlotRescueProvider,
  configuration: WorkerConfig,
): OutboxProcessor {
  const { origin, clock } = safeConfig(configuration);
  if (provider?.ready !== true || provider.supportsIdempotency !== true)
    throw new Error("Slot Rescue provider is not ready");
  return {
    ready: true,
    supportsIdempotency: true,
    consumer: "slot-rescue-automatic",
    eventKinds: ["slot-rescue.release"],
    eventKindPrefixes: ["slot-rescue.advance."],
    validate: async (connection, event) =>
      (await rescueEventValid(connection, event, clock())) ? "ready" : "obsolete",
    execute: async (event, { idempotencyKey, signal }) => {
      if (!event.version) return { status: "permanent" };
      try {
        const keyIdRows = await inOutboxTransaction(
          pool,
          event.organizationId,
          "worker",
          (connection) =>
            rows<{ key_id: string | null }>(
              connection,
              "SELECT bookslot_slot_rescue_key_for_event($1,$2) AS key_id",
              [event.organizationId, event.outboxId],
            ),
        );
        const keyId = keyIdRows[0]?.key_id ?? configuration.currentKeyId;
        const key = configuration.keys.get(keyId);
        if (!key) return { status: "retryable", retryAfterMs: 60000 };
        const token = capability(key, event.organizationId, event.outboxId);
        const [offer] = await inOutboxTransaction(
          pool,
          event.organizationId,
          "worker",
          (connection) =>
            rows<{
              result_state: string;
              offer_id: string | null;
              expires_at: Date | null;
              customer_email: string | null;
              customer_name: string | null;
              slot_date: string | null;
              slot_time: string | null;
              slot_timezone: string | null;
              service_name: string | null;
              staff_name: string | null;
              capability_key_id: string | null;
            }>(connection, "SELECT * FROM bookslot_slot_rescue_issue_v3($1,$2,$3,$4,$5,$6,$7)", [
              event.organizationId,
              event.outboxId,
              event.aggregateId,
              event.version,
              tokenHash(token),
              keyId,
              new Date(clock()),
            ]),
        );
        if (!offer || offer.result_state !== "ready") return { status: "completed" };
        if (
          !offer.offer_id ||
          !offer.expires_at ||
          !offer.customer_email ||
          !offer.customer_name ||
          !offer.slot_date ||
          !offer.slot_time ||
          !offer.slot_timezone ||
          !offer.service_name ||
          !offer.staff_name ||
          offer.capability_key_id !== keyId
        )
          return { status: "permanent" };
        const url = new URL("/waitlist/offer", origin);
        url.hash = new URLSearchParams({
          workspace: event.organizationId,
          offer: offer.offer_id,
          token,
        }).toString();
        const result = await provider.send(
          {
            kind: "slot-rescue-offer",
            to: offer.customer_email,
            customerName: offer.customer_name,
            offerUrl: url.toString(),
            offerId: offer.offer_id,
            service: offer.service_name,
            staff: offer.staff_name,
            date: offer.slot_date,
            time: offer.slot_time,
            timezone: offer.slot_timezone,
            expiresAt: offer.expires_at.getTime(),
          },
          { idempotencyKey, signal },
        );
        if (result.status === "permanent") {
          try {
            await inOutboxTransaction(pool, event.organizationId, "worker", (connection) =>
              connection.query("SELECT bookslot_slot_rescue_delivery_failed($1,$2,$3)", [
                event.organizationId,
                event.outboxId,
                new Date(clock()),
              ]),
            );
          } catch (error) {
            console.error(
              JSON.stringify({
                event: "slot-rescue.delivery-failure-resolution",
                code:
                  error && typeof error === "object" && "code" in error
                    ? String(error.code).slice(0, 32)
                    : "DATABASE",
                constraint:
                  error && typeof error === "object" && "constraint" in error
                    ? String(error.constraint).slice(0, 80)
                    : undefined,
              }),
            );
            throw error;
          }
        }
        return result;
      } catch (error) {
        console.error(
          JSON.stringify({
            event: "slot-rescue.execute-failed",
            code:
              error && typeof error === "object" && "code" in error
                ? String(error.code).slice(0, 32)
                : "PROCESSOR",
            constraint:
              error && typeof error === "object" && "constraint" in error
                ? String(error.constraint).slice(0, 80)
                : undefined,
          }),
        );
        throw error;
      }
    },
    reconcile: (event, input) => provider.reconcile(input),
  };
}

export function createSlotRescueExpiryProcessor(
  pool: TransactionPool,
  configuration: Pick<WorkerConfig, "clock"> = {},
): OutboxProcessor {
  const clock = configuration.clock ?? Date.now;
  return {
    ready: true,
    supportsIdempotency: true,
    consumer: "slot-rescue-expiry",
    eventKinds: ["slot-rescue.expire"],
    schedule: async (connection, event) => {
      if (!event.version) return null;
      const [schedule] = await rows<{ due_at: Date; expires_at: Date }>(
        connection,
        "SELECT * FROM bookslot_slot_rescue_expiry_schedule($1,$2,$3,$4)",
        [event.organizationId, event.outboxId, event.aggregateId, event.version],
      );
      if (!schedule) return null;
      return { dueAt: schedule.due_at.getTime(), expiresAt: schedule.expires_at.getTime() };
    },
    validate: async (connection, event) => {
      if (!event.version) return "obsolete";
      const [result] = await rows<{ due: boolean }>(
        connection,
        "SELECT bookslot_slot_rescue_expiry_valid($1,$2,$3,$4,$5) AS due",
        [event.organizationId, event.outboxId, event.aggregateId, event.version, new Date(clock())],
      );
      return result?.due === true ? "ready" : "obsolete";
    },
    execute: async (event) => {
      if (!event.version) return { status: "permanent" };
      await inOutboxTransaction(pool, event.organizationId, "worker", (connection) =>
        connection.query("SELECT bookslot_slot_rescue_expire($1,$2,$3,$4,$5)", [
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
