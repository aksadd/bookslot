import { createHash, randomUUID } from "node:crypto";
import { rows } from "./booking-contract.ts";
import { isRecord, onlyKeys } from "./request-guard.ts";
import {
  inTenantTransaction,
  type TransactionConnection,
  type TransactionPool,
} from "./transaction.ts";

const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const consumerName = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z][a-z0-9.-]{0,79}$/.test(value);
type ErrorCode =
  | "transient"
  | "timeout"
  | "permanent"
  | "attempts-exhausted"
  | "outcome-unresolved"
  | "event-malformed"
  | "event-mutated"
  | "state-obsolete"
  | "expired"
  | "lease-expired"
  | "processor-failed";
type State =
  | "queued"
  | "leased"
  | "retry"
  | "unknown"
  | "completed"
  | "obsolete"
  | "expired"
  | "dead"
  | "quarantined"
  | "cancelled";
export type OutboxReference = Readonly<{
  organizationId: string;
  outboxId: string;
  aggregateId: string;
  kind: string;
  createdAt: number;
  version?: number;
  operationId?: string;
}>;
type Source = {
  id: string;
  aggregate_id: string;
  kind: string;
  created_at: Date;
  payload: unknown;
};
type Job = {
  id: string;
  organization_id: string;
  outbox_id: string;
  aggregate_id: string;
  event_kind: string;
  event_created_at: Date;
  event_version: number | null;
  operation_id: string | null;
  consumer: string;
  attempts: number;
  attempt_generation: number;
  fence: string;
  lease_token: string;
  leased_until: Date;
  expires_at: Date;
};
export type OutboxResult = {
  status: "completed" | "absent" | "retryable" | "permanent" | "unknown";
  reference?: string;
  retryAfterMs?: number;
};
/** Install only reviewed adapters. Acknowledgement is not a claim of email delivery or customer confirmation. */
export type OutboxProcessor = {
  ready: true;
  supportsIdempotency: true;
  consumer: string;
  eventKinds: readonly string[];
  /** Optional fixed prefixes for versioned event kinds. */
  eventKindPrefixes?: readonly string[];
  /** Database-only current tenant/feature/policy/consent checks; no provider calls here. */
  validate: (
    connection: TransactionConnection,
    event: OutboxReference,
  ) => Promise<"ready" | "obsolete" | "defer">;
  /** Optional durable due time for scheduled consumers such as offer expiry. */
  schedule?: (
    connection: TransactionConnection,
    event: OutboxReference,
  ) => Promise<{ dueAt: number; expiresAt: number } | null>;
  execute: (
    event: OutboxReference,
    input: { idempotencyKey: string; signal: AbortSignal },
  ) => Promise<OutboxResult>;
  reconcile: (
    event: OutboxReference,
    input: { idempotencyKey: string; signal: AbortSignal },
  ) => Promise<OutboxResult>;
};
export class OutboxUnavailable extends Error {
  constructor() {
    super("Outbox worker unavailable");
    this.name = "OutboxUnavailable";
  }
}
const dateAt = (now: number) => {
  if (!Number.isFinite(now) || !Number.isFinite(new Date(now).getTime()))
    throw new OutboxUnavailable();
  return new Date(now);
};

export async function inOutboxTransaction<T>(
  pool: TransactionPool,
  organizationId: string,
  purpose: "worker" | "operator",
  work: (connection: TransactionConnection) => Promise<T>,
) {
  if (!uuid(organizationId)) throw new OutboxUnavailable();
  return inTenantTransaction(pool, organizationId.toLowerCase(), async (connection) => {
    await connection.query("SELECT set_config('bookslot.job_role',$1,true)", [purpose]);
    return work(connection);
  });
}
export function outboxReference(organizationId: string, source: Source): OutboxReference {
  if (
    !uuid(organizationId) ||
    !uuid(source.id) ||
    !uuid(source.aggregate_id) ||
    typeof source.kind !== "string" ||
    source.kind.length < 1 ||
    source.kind.length > 200 ||
    !(source.created_at instanceof Date) ||
    !Number.isFinite(source.created_at.getTime()) ||
    !isRecord(source.payload) ||
    !onlyKeys(source.payload, ["version", "operationId"]) ||
    (source.payload["version"] !== undefined &&
      (!Number.isSafeInteger(source.payload["version"]) ||
        Number(source.payload["version"]) < 1 ||
        Number(source.payload["version"]) > 2147483647)) ||
    (source.payload["operationId"] !== undefined && !uuid(source.payload["operationId"]))
  )
    throw new OutboxUnavailable();
  return Object.freeze({
    organizationId: organizationId.toLowerCase(),
    outboxId: source.id.toLowerCase(),
    aggregateId: source.aggregate_id.toLowerCase(),
    kind: source.kind,
    createdAt: source.created_at.getTime(),
    ...(source.payload["version"] !== undefined
      ? { version: Number(source.payload["version"]) }
      : {}),
    ...(source.payload["operationId"] !== undefined
      ? { operationId: (source.payload["operationId"] as string).toLowerCase() }
      : {}),
  });
}
function matches(job: Job, event: OutboxReference) {
  return (
    job.organization_id === event.organizationId &&
    job.outbox_id === event.outboxId &&
    job.aggregate_id === event.aggregateId &&
    job.event_kind === event.kind &&
    job.event_created_at.getTime() === event.createdAt &&
    job.event_version === (event.version ?? null) &&
    job.operation_id === (event.operationId ?? null)
  );
}
async function paused(connection: TransactionConnection, organizationId: string) {
  // Missing global control is a stop, never implicit permission to send.
  const [global] = await rows<{ paused: boolean }>(
    connection,
    "SELECT paused FROM outbox_worker_control WHERE singleton=true",
  );
  const [tenant] = await rows<{ paused: boolean }>(
    connection,
    "SELECT paused FROM outbox_tenant_control WHERE organization_id=$1",
    [organizationId],
  );
  return !global || global.paused || tenant?.paused === true;
}
async function heartbeat(
  connection: TransactionConnection,
  organizationId: string,
  workerId: string,
  now: Date,
  state: "paused" | "running" | "stopped",
) {
  await connection.query(
    `INSERT INTO outbox_worker_heartbeats(organization_id,worker_id,seen_at,state) VALUES($1,$2,$3,$4)
    ON CONFLICT(organization_id,worker_id) DO UPDATE SET seen_at=excluded.seen_at,state=excluded.state WHERE outbox_worker_heartbeats.role_name=current_user`,
    [organizationId, workerId, now, state],
  );
}
/** Explicit scheduling uses the same transaction as its planner; no payload copy or network side effects. */
export async function scheduleOutboxReference(
  connection: TransactionConnection,
  event: OutboxReference,
  consumer: string,
  input: { dueAt: number; expiresAt: number; now?: number },
) {
  if (
    !consumerName(consumer) ||
    !uuid(event.organizationId) ||
    !uuid(event.outboxId) ||
    !uuid(event.aggregateId) ||
    typeof event.kind !== "string" ||
    event.kind.length < 1 ||
    event.kind.length > 200 ||
    !Number.isFinite(event.createdAt) ||
    (event.version !== undefined &&
      (!Number.isSafeInteger(event.version) || event.version < 1 || event.version > 2147483647)) ||
    (event.operationId !== undefined && !uuid(event.operationId)) ||
    !Number.isFinite(input.dueAt) ||
    !Number.isFinite(input.expiresAt) ||
    input.expiresAt <= input.dueAt ||
    input.expiresAt - input.dueAt > 7 * 86400000
  )
    throw new OutboxUnavailable();
  const now = dateAt(input.now ?? Date.now());
  const result = await rows<{ id: string }>(
    connection,
    `INSERT INTO outbox_jobs(organization_id,outbox_id,consumer,event_kind,aggregate_id,event_version,operation_id,event_created_at,due_at,expires_at,next_attempt_at,created_at,updated_at)
    SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$9,$11,$11 FROM outbox WHERE organization_id=$1 AND id=$2
    ON CONFLICT(organization_id,outbox_id,consumer) DO NOTHING RETURNING id`,
    [
      event.organizationId,
      event.outboxId,
      consumer,
      event.kind,
      event.aggregateId,
      event.version ?? null,
      event.operationId ?? null,
      dateAt(event.createdAt),
      dateAt(input.dueAt),
      dateAt(input.expiresAt),
      now,
    ],
  );
  return { scheduled: result.length === 1 };
}
async function bounded(
  work: (signal: AbortSignal) => Promise<OutboxResult>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<OutboxResult> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    if (signal?.aborted) return { status: "unknown" };
    const result = await Promise.race([
      work(controller.signal),
      new Promise<OutboxResult>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve({ status: "unknown" });
        }, timeoutMs);
      }),
    ]);
    if (
      !isRecord(result) ||
      !onlyKeys(result, ["status", "reference", "retryAfterMs"]) ||
      !["completed", "absent", "retryable", "permanent", "unknown"].includes(
        String(result["status"]),
      ) ||
      (result["reference"] !== undefined &&
        (typeof result["reference"] !== "string" || result["reference"].length > 200)) ||
      (result["retryAfterMs"] !== undefined &&
        (!Number.isInteger(result["retryAfterMs"]) ||
          Number(result["retryAfterMs"]) < 0 ||
          Number(result["retryAfterMs"]) > 3600000))
    )
      return { status: "unknown" };
    return result as OutboxResult;
  } catch {
    return { status: "unknown" };
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    controller.abort();
  }
}

export async function processOutboxBatch(
  pool: TransactionPool,
  processor: OutboxProcessor,
  options: {
    organizationId: string;
    approvedTenants: readonly string[];
    workerId: string;
    batchSize?: number;
    concurrency?: number;
    timeoutMs?: number;
    clock?: () => number;
    signal?: AbortSignal;
  },
) {
  const batch = options.batchSize ?? 4,
    concurrency = options.concurrency ?? 2,
    timeout = options.timeoutMs ?? 20000,
    clock = options.clock ?? Date.now;
  if (
    processor.ready !== true ||
    processor.supportsIdempotency !== true ||
    !consumerName(processor.consumer) ||
    !Array.isArray(processor.eventKinds) ||
    processor.eventKinds.length + (processor.eventKindPrefixes?.length ?? 0) < 1 ||
    processor.eventKinds.length + (processor.eventKindPrefixes?.length ?? 0) > 50 ||
    processor.eventKinds.some(
      (kind) => typeof kind !== "string" || kind.length < 1 || kind.length > 200,
    ) ||
    new Set(processor.eventKinds).size !== processor.eventKinds.length ||
    (processor.eventKindPrefixes !== undefined &&
      (!Array.isArray(processor.eventKindPrefixes) ||
        processor.eventKindPrefixes.some(
          (prefix) =>
            typeof prefix !== "string" ||
            prefix.length < 1 ||
            prefix.length > 200 ||
            !/^[a-z][a-z0-9.-]*$/.test(prefix),
        ) ||
        new Set(processor.eventKindPrefixes).size !== processor.eventKindPrefixes.length)) ||
    !uuid(options.organizationId) ||
    !uuid(options.workerId) ||
    !Array.isArray(options.approvedTenants) ||
    !options.approvedTenants.length ||
    options.approvedTenants.length > 100 ||
    options.approvedTenants.some((id) => !uuid(id)) ||
    !options.approvedTenants
      .map((id) => id.toLowerCase())
      .includes(options.organizationId.toLowerCase()) ||
    !Number.isInteger(batch) ||
    batch < 1 ||
    batch > 4 ||
    !Number.isInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > 4 ||
    !Number.isInteger(timeout) ||
    timeout < 1 ||
    timeout > 20000 ||
    typeof processor.validate !== "function" ||
    typeof processor.execute !== "function" ||
    typeof processor.reconcile !== "function"
  )
    throw new OutboxUnavailable();
  const counts = {
    seeded: 0,
    claimed: 0,
    completed: 0,
    obsolete: 0,
    expired: 0,
    retry: 0,
    unknown: 0,
    dead: 0,
    quarantined: 0,
    stale: 0,
    errors: 0,
    paused: false,
    stopped: false,
    heartbeat: false,
  };
  if (options.signal?.aborted) return { ...counts, stopped: true };
  const organizationId = options.organizationId.toLowerCase(),
    now = dateAt(clock()),
    lease = randomUUID();
  const jobs = await inOutboxTransaction(pool, organizationId, "worker", async (connection) => {
    if (await paused(connection, organizationId)) {
      counts.paused = true;
      await heartbeat(connection, organizationId, options.workerId, now, "paused");
      counts.heartbeat = true;
      return [];
    }
    await heartbeat(connection, organizationId, options.workerId, now, "running");
    counts.heartbeat = true;
    const source = await rows<Source>(
      connection,
      `SELECT o.id,o.aggregate_id,o.kind,o.created_at,o.payload FROM outbox o
      WHERE o.organization_id=$1 AND o.processed_at IS NULL
      AND (o.kind=ANY($2::text[]) OR EXISTS(SELECT 1 FROM unnest($3::text[]) p WHERE left(o.kind,length(p))=p))
      AND NOT EXISTS(SELECT 1 FROM outbox_jobs j WHERE j.organization_id=o.organization_id AND j.outbox_id=o.id AND j.consumer=$4)
      ORDER BY o.created_at,o.id LIMIT $5`,
      [
        organizationId,
        [...processor.eventKinds],
        [...(processor.eventKindPrefixes ?? [])],
        processor.consumer,
        batch,
      ],
    );
    for (const event of source) {
      let reference: OutboxReference | null = null;
      try {
        reference = outboxReference(organizationId, event);
      } catch {
        /* Quarantine malformed references without exposing content. */
      }
      if (reference) {
        const timing = processor.schedule
          ? await processor.schedule(connection, reference)
          : {
              dueAt: reference.createdAt,
              expiresAt: reference.createdAt + 7 * 86400000,
            };
        if (!timing) continue;
        if (
          (
            await scheduleOutboxReference(connection, reference, processor.consumer, {
              dueAt: timing.dueAt,
              expiresAt: timing.expiresAt,
              now: now.getTime(),
            })
          ).scheduled
        )
          counts.seeded++;
      } else {
        const inserted = await rows(
          connection,
          `INSERT INTO outbox_jobs(organization_id,outbox_id,consumer,event_kind,aggregate_id,event_created_at,due_at,expires_at,next_attempt_at,state,last_error_code,finished_at,created_at,updated_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$7::timestamptz+interval '7 days',$7,'quarantined','event-malformed',$7,$7,$7)
          ON CONFLICT(organization_id,outbox_id,consumer) DO NOTHING RETURNING id`,
          [
            organizationId,
            event.id,
            processor.consumer,
            event.kind,
            event.aggregate_id,
            event.created_at,
            now,
          ],
        );
        if (inserted.length) {
          counts.seeded++;
          counts.quarantined++;
        }
      }
    }
    const retired = await rows<{
      id: string;
      attempts: number;
      fence: string;
      state: "expired" | "quarantined";
    }>(
      connection,
      `WITH due AS (SELECT id FROM outbox_jobs WHERE organization_id=$1 AND consumer=$2
      AND state IN ('queued','retry','unknown','leased') AND (expires_at<=$3 OR (attempts>=5 AND (state<>'leased' OR leased_until<=$3))) ORDER BY next_attempt_at,id FOR UPDATE SKIP LOCKED LIMIT 100)
      UPDATE outbox_jobs j SET state=CASE WHEN expires_at<=$3 THEN 'expired' ELSE 'quarantined' END,last_error_code=CASE WHEN expires_at<=$3 THEN 'expired' ELSE 'outcome-unresolved' END,
      updated_at=$3,finished_at=$3,lease_token=NULL,leased_until=NULL FROM due WHERE j.organization_id=$1 AND j.id=due.id RETURNING j.id,j.attempts,j.fence,j.state`,
      [organizationId, processor.consumer, now],
    );
    for (const job of retired) {
      counts[job.state]++;
      await connection.query(
        "UPDATE outbox_job_attempts SET state=$5,finished_at=$4,error_code=$6 WHERE organization_id=$1 AND job_id=$2 AND fence=$3 AND state='leased'",
        [
          organizationId,
          job.id,
          job.fence,
          now,
          job.state,
          job.state === "expired" ? "expired" : "outcome-unresolved",
        ],
      );
    }
    const claimed = await rows<Job>(
      connection,
      `WITH due AS (SELECT id FROM outbox_jobs WHERE organization_id=$1 AND consumer=$2 AND attempts<5 AND expires_at>$3 AND
      ((state IN ('queued','retry','unknown') AND next_attempt_at<=$3) OR (state='leased' AND leased_until<=$3)) ORDER BY next_attempt_at,id FOR UPDATE SKIP LOCKED LIMIT $4)
      UPDATE outbox_jobs j SET state='leased',attempts=j.attempts+1,fence=j.fence+1,lease_token=$5,leased_until=$3::timestamptz+interval '300 seconds',updated_at=$3
      FROM due WHERE j.organization_id=$1 AND j.id=due.id RETURNING j.*`,
      [organizationId, processor.consumer, now, batch, lease],
    );
    for (const job of claimed) {
      await connection.query(
        "UPDATE outbox_job_attempts SET state='unknown',finished_at=$3,error_code='lease-expired' WHERE organization_id=$1 AND job_id=$2 AND state='leased'",
        [organizationId, job.id, now],
      );
      await connection.query(
        "INSERT INTO outbox_job_attempts(organization_id,job_id,attempt_generation,attempt,fence,started_at,state) VALUES($1,$2,$3,$4,$5,$6,'leased')",
        [organizationId, job.id, job.attempt_generation, job.attempts, job.fence, now],
      );
    }
    counts.claimed = claimed.length;
    return claimed;
  });
  async function preflight(job: Job) {
    return inOutboxTransaction(pool, organizationId, "worker", async (connection) => {
      const at = dateAt(clock());
      const current = await rows(
        connection,
        "SELECT id FROM outbox_jobs WHERE organization_id=$1 AND id=$2 AND lease_token=$3 AND fence=$4 AND state='leased' AND leased_until>$5 FOR UPDATE",
        [organizationId, job.id, job.lease_token, job.fence, at],
      );
      if (!current.length) return { state: "stale" as const };
      if (job.expires_at.getTime() <= at.getTime()) return { state: "expired" as const };
      if (options.signal?.aborted || (await paused(connection, organizationId)))
        return { state: "paused" as const };
      const [source] = await rows<Source>(
        connection,
        "SELECT id,aggregate_id,kind,created_at,payload FROM outbox WHERE organization_id=$1 AND id=$2",
        [organizationId, job.outbox_id],
      );
      let event: OutboxReference;
      try {
        if (!source) throw new OutboxUnavailable();
        event = outboxReference(organizationId, source);
      } catch {
        return { state: "malformed" as const };
      }
      if (!matches(job, event)) return { state: "mutated" as const };
      const state = await processor.validate(connection, event);
      return state === "ready"
        ? { state: "ready" as const, event }
        : state === "obsolete"
          ? { state: "obsolete" as const }
          : { state: "paused" as const };
    });
  }
  async function finish(job: Job, state: State, error: ErrorCode | null, result?: OutboxResult) {
    const at = dateAt(clock()),
      terminal = ["completed", "obsolete", "expired", "dead", "quarantined"].includes(state);
    const delay = Math.max(
      result?.retryAfterMs ?? 0,
      Math.min(3600000, 30000 * 2 ** (job.attempts - 1) + Math.floor(Math.random() * 10000)),
    );
    const reference = result?.reference
      ? createHash("sha256").update(result.reference).digest("hex")
      : null;
    const updated = await inOutboxTransaction(
      pool,
      organizationId,
      "worker",
      async (connection) => {
        const changed = await rows(
          connection,
          `UPDATE outbox_jobs SET state=$6,last_error_code=$7,receipt_hash=$8,updated_at=$5,finished_at=CASE WHEN $9 THEN $5 ELSE NULL END,next_attempt_at=$10,lease_token=NULL,leased_until=NULL
        WHERE organization_id=$1 AND id=$2 AND lease_token=$3 AND fence=$4 AND state='leased' AND leased_until>$5 RETURNING id`,
          [
            organizationId,
            job.id,
            job.lease_token,
            job.fence,
            at,
            state,
            error,
            reference,
            terminal,
            new Date(at.getTime() + delay),
          ],
        );
        if (changed.length)
          await connection.query(
            "UPDATE outbox_job_attempts SET state=$5,finished_at=$6,error_code=$7 WHERE organization_id=$1 AND job_id=$2 AND attempt=$3 AND fence=$4 AND state='leased'",
            [organizationId, job.id, job.attempts, job.fence, state, at, error],
          );
        return changed.length === 1;
      },
    );
    if (!updated) counts.stale++;
    else if (state !== "queued" && state !== "leased" && state !== "cancelled") counts[state]++;
  }
  async function execute(job: Job) {
    try {
      let check = await preflight(job);
      if (check.state === "stale") {
        counts.stale++;
        return;
      }
      if (check.state !== "ready") {
        if (check.state === "paused") {
          counts.paused = true;
          await finish(job, "retry", "transient");
        } else
          await finish(
            job,
            check.state === "expired"
              ? "expired"
              : check.state === "obsolete"
                ? "obsolete"
                : "quarantined",
            check.state === "expired"
              ? "expired"
              : check.state === "obsolete"
                ? "state-obsolete"
                : check.state === "mutated"
                  ? "event-mutated"
                  : "event-malformed",
          );
        return;
      }
      const key = `bookslot-job:${job.id}`;
      let result: OutboxResult =
        job.attempts > 1
          ? await bounded(
              (signal) => processor.reconcile(check.event!, { idempotencyKey: key, signal }),
              timeout,
              options.signal,
            )
          : { status: "absent" };
      if (result.status === "absent") {
        check = await preflight(job);
        if (check.state === "stale") {
          counts.stale++;
          return;
        }
        if (check.state !== "ready") {
          if (check.state === "paused") counts.paused = true;
          await finish(
            job,
            check.state === "obsolete"
              ? "obsolete"
              : check.state === "expired"
                ? "expired"
                : check.state === "paused"
                  ? "retry"
                  : "quarantined",
            check.state === "obsolete"
              ? "state-obsolete"
              : check.state === "expired"
                ? "expired"
                : check.state === "paused"
                  ? "transient"
                  : "event-mutated",
          );
          return;
        }
        result = await bounded(
          (signal) => processor.execute(check.event!, { idempotencyKey: key, signal }),
          timeout,
          options.signal,
        );
      }
      if (result.status === "completed") await finish(job, "completed", null, result);
      else if (result.status === "permanent") await finish(job, "dead", "permanent", result);
      else if (result.status === "retryable")
        await finish(
          job,
          job.attempts >= 5 ? "dead" : "retry",
          job.attempts >= 5 ? "attempts-exhausted" : "transient",
          result,
        );
      else
        await finish(
          job,
          job.attempts >= 5 ? "quarantined" : "unknown",
          job.attempts >= 5 ? "outcome-unresolved" : "timeout",
          result,
        );
    } catch {
      counts.errors++; /* Lease remains durable; a later owner must reconcile before executing again. */
    }
  }
  let index = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
      while (index < jobs.length) {
        const job = jobs[index++]!;
        await execute(job);
      }
    }),
  );
  if (counts.heartbeat) {
    try {
      await inOutboxTransaction(pool, organizationId, "worker", (connection) =>
        heartbeat(
          connection,
          organizationId,
          options.workerId,
          dateAt(clock()),
          options.signal?.aborted ? "stopped" : counts.paused ? "paused" : "running",
        ),
      );
    } catch {
      counts.errors++;
      counts.heartbeat = false;
    }
  }
  counts.stopped = options.signal?.aborted === true;
  return counts;
}
