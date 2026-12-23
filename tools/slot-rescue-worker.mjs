import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { processOutboxBatch } from "../src/server/outbox-worker.ts";
import {
  createAutomaticSlotRescueProcessor,
  createSlotRescueExpiryProcessor,
} from "../src/server/slot-rescue-worker.ts";
import {
  createReconfirmationDeadlineProcessor,
  createReconfirmationReminderProcessor,
} from "../src/server/reconfirmation-worker.ts";
import { runWorkerLoop } from "../src/server/worker-loop.ts";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const databaseUrl = process.env.DATABASE_JOB_WORKER_URL;
const origin = process.env.BOOKSLOT_PUBLIC_ORIGIN;
const tenants = (process.env.BOOKSLOT_SLOT_RESCUE_TENANTS || "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
if (
  !databaseUrl ||
  !origin ||
  tenants.length < 1 ||
  tenants.length > 100 ||
  tenants.some((tenant) => !uuid.test(tenant)) ||
  new Set(tenants.map((tenant) => tenant.toLowerCase())).size !== tenants.length
)
  throw new Error("Slot Rescue worker requires an explicit database, origin and tenant allowlist");

const pool = new Pool({ connectionString: databaseUrl, max: 4, connectionTimeoutMillis: 5000 });
const workerId = randomUUID();
const expiry = createSlotRescueExpiryProcessor(pool);
const reconfirmationDeadline = createReconfirmationDeadlineProcessor(pool);
let automatic;
let reconfirmationReminder;
if (process.env.BOOKSLOT_SLOT_RESCUE_PROVIDER_MODULE) {
  const imported = await import(
    pathToFileURL(resolve(process.env.BOOKSLOT_SLOT_RESCUE_PROVIDER_MODULE)).href
  );
  const provider = imported.slotRescueProvider ?? imported.default;
  let keyring;
  try {
    keyring = JSON.parse(process.env.BOOKSLOT_SLOT_RESCUE_KEYRING || "");
  } catch {
    throw new Error("Slot Rescue capability keyring configuration unavailable");
  }
  const keys = new Map(
    Object.entries(keyring || {}).map(([id, value]) => [
      id,
      Buffer.from(String(value), "base64url"),
    ]),
  );
  automatic = createAutomaticSlotRescueProcessor(pool, provider, {
    origin,
    currentKeyId: process.env.BOOKSLOT_SLOT_RESCUE_CURRENT_KEY_ID || "",
    keys,
  });
}
if (process.env.BOOKSLOT_RECONFIRMATION_PROVIDER_MODULE) {
  const imported = await import(
    pathToFileURL(resolve(process.env.BOOKSLOT_RECONFIRMATION_PROVIDER_MODULE)).href
  );
  const provider = imported.reconfirmationProvider ?? imported.default;
  let keyring;
  try {
    keyring = JSON.parse(process.env.BOOKSLOT_RECONFIRMATION_KEYRING || "");
  } catch {
    throw new Error("Reconfirmation capability keyring configuration unavailable");
  }
  const keys = new Map(
    Object.entries(keyring || {}).map(([id, value]) => [
      id,
      Buffer.from(String(value), "base64url"),
    ]),
  );
  reconfirmationReminder = createReconfirmationReminderProcessor(pool, provider, {
    origin,
    currentKeyId: process.env.BOOKSLOT_RECONFIRMATION_CURRENT_KEY_ID || "",
    keys,
  });
}

const stop = new AbortController();
process.once("SIGINT", () => stop.abort());
process.once("SIGTERM", () => stop.abort());
console.log(
  JSON.stringify({
    event: "slot-rescue.worker.started",
    automaticDelivery: automatic !== undefined,
    reconfirmationDelivery: reconfirmationReminder !== undefined,
    tenantCount: tenants.length,
    workerId,
  }),
);
try {
  await runWorkerLoop(
    async () => {
      const results = [];
      for (const organizationId of tenants) {
        const options = {
          organizationId,
          approvedTenants: tenants,
          workerId,
          batchSize: 4,
          concurrency: 2,
          timeoutMs: 20000,
          signal: stop.signal,
        };
        const expiryResult = await processOutboxBatch(pool, expiry, options);
        const deadlineResult = await processOutboxBatch(pool, reconfirmationDeadline, options);
        const automaticResult = automatic
          ? await processOutboxBatch(pool, automatic, options)
          : null;
        const reminderResult = reconfirmationReminder
          ? await processOutboxBatch(pool, reconfirmationReminder, options)
          : null;
        results.push({
          expiry: expiryResult,
          deadline: deadlineResult,
          automatic: automaticResult,
          reminder: reminderResult,
        });
      }
      return results;
    },
    {
      signal: stop.signal,
      pollIntervalMs: 15000,
      initialBackoffMs: 1000,
      maxBackoffMs: 60000,
      shouldContinueImmediately: (results) =>
        results.some(
          ({ expiry: e, deadline: d, automatic: a, reminder: r }) =>
            e.claimed > 0 ||
            d.claimed > 0 ||
            (a !== null && a.claimed > 0) ||
            (r !== null && r.claimed > 0),
        ),
      onBatch: (results) => {
        for (let i = 0; i < results.length; i++) {
          const { expiry: e, deadline: d, automatic: a, reminder: r } = results[i];
          if (
            e.claimed ||
            e.errors ||
            d.claimed ||
            d.errors ||
            (a && (a.claimed || a.errors)) ||
            (r && (r.claimed || r.errors))
          )
            console.log(
              JSON.stringify({
                event: "slot-rescue.worker.batch",
                organizationId: tenants[i],
                expiry: {
                  claimed: e.claimed,
                  expired: e.expired,
                  obsolete: e.obsolete,
                  errors: e.errors,
                },
                deadline: {
                  claimed: d.claimed,
                  completed: d.completed,
                  obsolete: d.obsolete,
                  errors: d.errors,
                },
                automatic: a
                  ? {
                      claimed: a.claimed,
                      completed: a.completed,
                      retry: a.retry,
                      dead: a.dead,
                      errors: a.errors,
                    }
                  : "provider-disabled",
                reconfirmation: r
                  ? {
                      claimed: r.claimed,
                      completed: r.completed,
                      retry: r.retry,
                      dead: r.dead,
                      errors: r.errors,
                    }
                  : "provider-disabled",
              }),
            );
        }
      },
      onFailure: (_error, retryInMs) =>
        console.error(JSON.stringify({ event: "slot-rescue.worker.poll-failed", retryInMs })),
    },
  );
} finally {
  await pool.end();
  console.log(JSON.stringify({ event: "slot-rescue.worker.stopped" }));
}
