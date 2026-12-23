import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { inTenantTransaction } from "../src/server/transaction.ts";
import {
  inOutboxTransaction,
  outboxReference,
  processOutboxBatch,
  scheduleOutboxReference,
  OutboxUnavailable,
} from "../src/server/outbox-worker.ts";

try {
  process.loadEnvFile(".env.test-jobs.local");
} catch (error) {
  if (error.code !== "ENOENT") throw new Error("Unable to load job worker test configuration");
}
test(
  "durable outbox: restricted PostgreSQL leases, pause, scheduling, quarantine and reconciliation",
  { skip: !process.env.DATABASE_TEST_URL && "Dedicated disposable PostgreSQL required" },
  async (t) => {
    assert.ok(
      process.env.BOOKSLOT_TEST_JOB_WORKER_URL,
      "Provision the separate restricted job worker role",
    );
    const runtimeURL = new URL(process.env.DATABASE_TEST_URL),
      workerURL = new URL(process.env.BOOKSLOT_TEST_JOB_WORKER_URL);
    assert.equal(runtimeURL.host, workerURL.host);
    assert.equal(runtimeURL.pathname, workerURL.pathname);
    assert.match(workerURL.username, /^bookslot_jobs_[a-f0-9]+$/);
    assert.notEqual(runtimeURL.username, workerURL.username);
    assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(workerURL.hostname));
    assert.notEqual(workerURL.port, "5432");
    const owner = new Pool({ connectionString: process.env.DATABASE_TEST_MIGRATOR_URL, max: 2 }),
      runtime = new Pool({ connectionString: runtimeURL.toString(), max: 2 }),
      worker = new Pool({ connectionString: workerURL.toString(), max: 4 });
    const tenants = [randomUUID(), randomUUID()],
      workerId = randomUUID();
    let now = Date.now(),
      initialPause = true;
    const options = {
      organizationId: tenants[0],
      approvedTenants: [tenants[0]],
      workerId,
      clock: () => now,
      batchSize: 4,
      timeoutMs: 2000,
    };
    const op = (work, tenant = tenants[0]) => inOutboxTransaction(owner, tenant, "operator", work);
    const inspect = (work, tenant = tenants[0]) =>
      inOutboxTransaction(worker, tenant, "worker", work);
    const pause = async (value) =>
      op((c) =>
        c.query("UPDATE outbox_worker_control SET paused=$1,updated_at=$2 WHERE singleton=true", [
          value,
          new Date(now),
        ]),
      );
    const event = async (kind, payload = {}, tenant = tenants[0]) => {
      const id = randomUUID(),
        aggregate = randomUUID();
      await inTenantTransaction(owner, tenant, (c) =>
        c.query(
          "INSERT INTO outbox(id,organization_id,kind,aggregate_id,payload,created_at) VALUES($1,$2,$3,$4,$5,$6)",
          [id, tenant, kind, aggregate, JSON.stringify(payload), new Date(now)],
        ),
      );
      return { id, aggregate_id: aggregate, kind, payload, created_at: new Date(now) };
    };
    const processor = (
      consumer,
      kind,
      execute,
      reconcile = async () => ({ status: "unknown" }),
      validate = async () => "ready",
    ) => ({
      ready: true,
      supportsIdempotency: true,
      consumer,
      eventKinds: [kind],
      execute,
      reconcile,
      validate,
    });
    const row = async (id) =>
      (
        await inspect((c) =>
          c.query("SELECT * FROM outbox_jobs WHERE organization_id=$1 AND outbox_id=$2", [
            tenants[0],
            id,
          ]),
        )
      ).rows[0];
    try {
      for (const tenant of tenants)
        await owner.query(
          "INSERT INTO organizations(id,slug,name,timezone,preferences) VALUES($1,$2,'Quarantined synthetic outbox worker fixture','UTC','{}')",
          [tenant, `jobs-${tenant}`],
        );
      initialPause = (
        await op((c) => c.query("SELECT paused FROM outbox_worker_control WHERE singleton=true"))
      ).rows[0].paused;
      await t.test(
        "global and tenant stops are enforced; worker and runtime cannot forge each other's privileges",
        async () => {
          await pause(true);
          let executions = 0;
          const e = await event("jobs.pause"),
            p = processor("pause-probe", "jobs.pause", async () => {
              executions++;
              return { status: "completed" };
            });
          const stopped = await processOutboxBatch(worker, p, options);
          assert.equal(stopped.paused, true);
          assert.equal(stopped.claimed, 0);
          assert.equal(executions, 0);
          await assert.rejects(
            inTenantTransaction(runtime, tenants[0], async (c) => {
              await c.query("SELECT set_config('bookslot.job_role','worker',true)");
              return c.query("SELECT id FROM outbox_jobs");
            }),
            (e) => e.code === "42501",
          );
          await assert.rejects(
            inspect((c) => c.query('SELECT id FROM "user"')),
            (e) => e.code === "42501",
          );
          await assert.rejects(
            inspect((c) => c.query("UPDATE outbox_worker_control SET paused=false")),
            (e) => e.code === "42501",
          );
          await assert.rejects(
            inspect((c) =>
              c.query(
                "INSERT INTO outbox(id,organization_id,kind,aggregate_id,payload) VALUES($1,$2,'jobs.forbidden',$3,'{}')",
                [randomUUID(), tenants[0], randomUUID()],
              ),
            ),
            (e) => e.code === "42501",
          );
          await pause(false);
          await op((c) =>
            c.query("INSERT INTO outbox_tenant_control(organization_id,paused) VALUES($1,true)", [
              tenants[0],
            ]),
          );
          assert.equal((await processOutboxBatch(worker, p, options)).paused, true);
          assert.equal(executions, 0);
          await op((c) =>
            c.query("UPDATE outbox_tenant_control SET paused=false WHERE organization_id=$1", [
              tenants[0],
            ]),
          );
          assert.equal((await processOutboxBatch(worker, p, options)).completed, 1);
          assert.equal(executions, 1);
          assert.equal((await row(e.id)).state, "completed");
          assert.equal(
            (
              await inspect((c) =>
                c.query("SELECT id FROM outbox_jobs WHERE organization_id=$1", [tenants[1]]),
              )
            ).rows.length,
            0,
          );
          await assert.rejects(
            processOutboxBatch(worker, p, { ...options, organizationId: tenants[1] }),
            OutboxUnavailable,
          );
        },
      );
      await t.test(
        "concurrent workers consume one committed event once; source payload and completion receipts remain immutable",
        async () => {
          const e = await event("jobs.once", { version: 2, operationId: randomUUID() });
          let calls = 0;
          const p = processor("once-probe", "jobs.once", async (ref, input) => {
            calls++;
            assert.equal(ref.outboxId, e.id);
            assert.equal(ref.version, 2);
            assert.ok(Object.isFrozen(ref));
            assert.ok(input.idempotencyKey.startsWith("bookslot-job:"));
            return { status: "completed", reference: "SYNTHETIC-PRIVATE-PROVIDER-RECEIPT" };
          });
          const result = await Promise.all(
            Array.from({ length: 8 }, () => processOutboxBatch(worker, p, options)),
          );
          assert.equal(
            result.reduce((sum, r) => sum + r.completed, 0),
            1,
          );
          assert.equal(
            result.reduce((sum, r) => sum + r.errors, 0),
            0,
          );
          assert.equal(calls, 1);
          const job = await row(e.id);
          assert.equal(job.state, "completed");
          assert.equal(job.attempts, 1);
          assert.match(job.receipt_hash, /^[a-f0-9]{64}$/);
          assert.ok(!JSON.stringify(job).includes("SYNTHETIC-PRIVATE-PROVIDER-RECEIPT"));
          assert.equal((await processOutboxBatch(worker, p, options)).claimed, 0);
          assert.equal(calls, 1);
          const source = (
            await inTenantTransaction(owner, tenants[0], (c) =>
              c.query(
                "SELECT payload,processed_at FROM outbox WHERE organization_id=$1 AND id=$2",
                [tenants[0], e.id],
              ),
            )
          ).rows[0];
          assert.deepEqual(source.payload, e.payload);
          assert.equal(
            source.processed_at,
            null,
            "Per-consumer completion must not falsely finish other consumers",
          );
          const attempts = (
            await inspect((c) =>
              c.query("SELECT * FROM outbox_job_attempts WHERE organization_id=$1 AND job_id=$2", [
                tenants[0],
                job.id,
              ]),
            )
          ).rows;
          assert.equal(attempts.length, 1);
          assert.equal(attempts[0].state, "completed");
        },
      );
      await t.test(
        "scheduled jobs do not execute early; duplicate schedule and source rollback cannot create duplicate work",
        async () => {
          const e = await event("jobs.scheduled"),
            ref = outboxReference(tenants[0], e),
            due = now + 3600000;
          assert.equal(
            (
              await inspect((c) =>
                scheduleOutboxReference(c, ref, "scheduled-probe", {
                  dueAt: due,
                  expiresAt: due + 86400000,
                  now,
                }),
              )
            ).scheduled,
            true,
          );
          assert.equal(
            (
              await inspect((c) =>
                scheduleOutboxReference(c, ref, "scheduled-probe", {
                  dueAt: due + 60000,
                  expiresAt: due + 86400000,
                  now,
                }),
              )
            ).scheduled,
            false,
          );
          let calls = 0;
          const p = processor("scheduled-probe", "jobs.scheduled", async () => {
            calls++;
            return { status: "completed" };
          });
          assert.equal((await processOutboxBatch(worker, p, options)).claimed, 0);
          assert.equal(calls, 0);
          now = due - 1;
          assert.equal((await processOutboxBatch(worker, p, options)).claimed, 0);
          now = due;
          assert.equal((await processOutboxBatch(worker, p, options)).completed, 1);
          assert.equal(calls, 1);
          const rolled = randomUUID();
          await assert.rejects(
            inTenantTransaction(owner, tenants[0], async (c) => {
              await c.query(
                "INSERT INTO outbox(id,organization_id,kind,aggregate_id,payload) VALUES($1,$2,'jobs.scheduled',$3,'{}')",
                [rolled, tenants[0], randomUUID()],
              );
              throw new Error("Controlled rollback");
            }),
          );
          assert.equal((await processOutboxBatch(worker, p, options)).seeded, 0);
        },
      );
      await t.test(
        "expired leases are fenced; unknown execution is reconciled without a second send",
        async () => {
          const e = await event("jobs.lease");
          let executions = 0,
            reconciles = 0,
            release,
            started;
          const entered = new Promise((resolve) => {
            started = resolve;
          });
          let delivered = false;
          const p = processor(
            "lease-probe",
            "jobs.lease",
            async () => {
              executions++;
              started();
              await new Promise((resolve) => {
                release = () => {
                  delivered = true;
                  resolve();
                };
              });
              return { status: "completed" };
            },
            async () => {
              reconciles++;
              return { status: delivered ? "completed" : "unknown" };
            },
          );
          const first = processOutboxBatch(worker, p, options);
          await entered;
          now += 301000;
          const recovered = await processOutboxBatch(worker, p, options);
          assert.equal(recovered.unknown, 1);
          assert.equal(executions, 1);
          assert.equal(reconciles, 1);
          release();
          const stale = await first;
          assert.equal(stale.stale, 1);
          assert.equal(stale.completed, 0);
          now += 120000;
          const reconciled = await processOutboxBatch(worker, p, options);
          assert.equal(reconciled.completed, 1);
          assert.equal(executions, 1);
          assert.equal(reconciles, 2);
          const job = await row(e.id);
          assert.equal(job.state, "completed");
          assert.equal(job.attempts, 3);
          const attempts = (
            await inspect((c) =>
              c.query(
                "SELECT state,error_code FROM outbox_job_attempts WHERE organization_id=$1 AND job_id=$2 ORDER BY attempt",
                [tenants[0], job.id],
              ),
            )
          ).rows;
          assert.deepEqual(
            attempts.map((a) => a.state),
            ["unknown", "unknown", "completed"],
          );
          assert.equal(attempts[0].error_code, "lease-expired");
        },
      );
      await t.test(
        "pause is rechecked after reconciliation; malformed or changed events and obsolete state never dispatch",
        async () => {
          await event("jobs.recheck");
          let executes = 0;
          const p = processor(
            "recheck-probe",
            "jobs.recheck",
            async () => {
              executes++;
              return { status: "unknown" };
            },
            async () => {
              await pause(true);
              return { status: "absent" };
            },
          );
          assert.equal((await processOutboxBatch(worker, p, options)).unknown, 1);
          now += 60000;
          const stopped = await processOutboxBatch(worker, p, options);
          assert.equal(stopped.retry, 1);
          assert.equal(stopped.paused, true);
          assert.equal(
            (
              await inspect((c) =>
                c.query(
                  "SELECT state FROM outbox_worker_heartbeats WHERE organization_id=$1 AND worker_id=$2",
                  [tenants[0], workerId],
                ),
              )
            ).rows[0].state,
            "paused",
          );
          assert.equal(executes, 1);
          await pause(false);
          const malformed = await event("jobs.bad", { notes: "PRIVATE SOURCE CONTENT" });
          const noSend = () => assert.fail("Invalid or obsolete event dispatched");
          assert.equal(
            (
              await processOutboxBatch(
                worker,
                processor("malformed-probe", "jobs.bad", noSend),
                options,
              )
            ).quarantined,
            1,
          );
          assert.equal((await row(malformed.id)).last_error_code, "event-malformed");
          const obsolete = await event("jobs.obsolete");
          assert.equal(
            (
              await processOutboxBatch(
                worker,
                processor(
                  "obsolete-probe",
                  "jobs.obsolete",
                  noSend,
                  undefined,
                  async () => "obsolete",
                ),
                options,
              )
            ).obsolete,
            1,
          );
          assert.equal((await row(obsolete.id)).state, "obsolete");
          const changed = await event("jobs.changed", { version: 1 });
          let changedOnce = false;
          const changedProcessor = processor(
            "changed-probe",
            "jobs.changed",
            noSend,
            undefined,
            async () => {
              if (!changedOnce) {
                changedOnce = true;
                await inTenantTransaction(owner, tenants[0], (c) =>
                  c.query(
                    "UPDATE outbox SET payload='{\"version\":2}' WHERE organization_id=$1 AND id=$2",
                    [tenants[0], changed.id],
                  ),
                );
              }
              return "ready";
            },
          );
          assert.equal(
            (await processOutboxBatch(worker, changedProcessor, options)).quarantined,
            1,
          );
          assert.equal((await row(changed.id)).last_error_code, "event-mutated");
        },
      );
      await t.test(
        "bounded attempts dead-letter known failures and quarantine unresolved outcomes; shutdown aborts in-flight work",
        async () => {
          const retryEvent = await event("jobs.retry");
          let sends = 0;
          const p = processor(
            "retry-probe",
            "jobs.retry",
            async () => {
              sends++;
              return { status: "retryable", retryAfterMs: 1000 };
            },
            async () => ({ status: "absent" }),
          );
          for (let n = 0; n < 5; n++) {
            const r = await processOutboxBatch(worker, p, options);
            assert.equal(n === 4 ? r.dead : r.retry, 1);
            now += 3600001;
          }
          assert.equal((await row(retryEvent.id)).state, "dead");
          assert.equal(sends, 5);
          assert.equal((await processOutboxBatch(worker, p, options)).claimed, 0);
          const uncertain = await event("jobs.unknown");
          let first = 0,
            lookups = 0;
          const unresolved = processor(
            "unknown-probe",
            "jobs.unknown",
            async () => {
              first++;
              return { status: "unknown" };
            },
            async () => {
              lookups++;
              return { status: "unknown" };
            },
          );
          for (let n = 0; n < 5; n++) {
            await processOutboxBatch(worker, unresolved, options);
            now += 3600001;
          }
          assert.equal((await row(uncertain.id)).state, "quarantined");
          assert.equal(first, 1);
          assert.equal(lookups, 4);
          const abort = new AbortController();
          abort.abort();
          assert.equal(
            (await processOutboxBatch(worker, unresolved, { ...options, signal: abort.signal }))
              .stopped,
            true,
          );
          const shutdownEvent = await event("jobs.shutdown");
          let sawAbort = false;
          const controller = new AbortController();
          const shutdown = processor("shutdown-probe", "jobs.shutdown", async (_, input) => {
            controller.abort();
            sawAbort = input.signal.aborted;
            return { status: "unknown" };
          });
          const result = await processOutboxBatch(worker, shutdown, {
            ...options,
            signal: controller.signal,
          });
          assert.equal(sawAbort, true);
          assert.equal(result.stopped, true);
          assert.equal((await row(shutdownEvent.id)).state, "unknown");
        },
      );
    } finally {
      // Immutable completion receipts are intentionally retained, never deleted to make tests pass.
      // These UUID-scoped unpublished synthetic tenants contain event references only and remain quarantined.
      try {
        await pause(initialPause);
      } finally {
        for (const tenant of tenants) {
          await inTenantTransaction(owner, tenant, (c) =>
            c.query(
              "UPDATE organizations SET name='Quarantined synthetic outbox worker fixture',published=false WHERE id=$1",
              [tenant],
            ),
          );
          await inspect(async (c) => {
            await c.query(
              "UPDATE outbox_job_attempts SET state='quarantined',finished_at=$2,error_code='processor-failed' WHERE organization_id=$1 AND state='leased'",
              [tenant, new Date(now)],
            );
            await c.query(
              "UPDATE outbox_jobs SET state='quarantined',last_error_code='processor-failed',finished_at=$2,updated_at=$2,lease_token=NULL,leased_until=NULL WHERE organization_id=$1 AND state IN ('queued','retry','unknown','leased')",
              [tenant, new Date(now)],
            );
            await c.query(
              "UPDATE outbox_worker_heartbeats SET state='stopped',seen_at=$2 WHERE organization_id=$1 AND role_name=current_user",
              [tenant, new Date(now)],
            );
          }, tenant);
        }
        await Promise.all([owner.end(), runtime.end(), worker.end()]);
      }
    }
  },
);
