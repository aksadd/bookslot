import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrateTestDatabase } from "../tools/migrate-test-database.mjs";
import { createWorkspace } from "../src/server/workspace.ts";
import { executeAppointmentCommand } from "../src/server/appointment-commands.ts";
import { createPublicBooking } from "../src/server/booking.ts";
import {
  changeManagedAppointment,
  exchangeManagementLink,
} from "../src/server/customer-management.ts";
import { defaultPreferences } from "../src/lib/bookslot/seed.ts";
import { inOutboxTransaction, processOutboxBatch } from "../src/server/outbox-worker.ts";
import { inTenantTransaction } from "../src/server/transaction.ts";
import { workspaceSnapshot } from "../src/server/workspace-snapshot.ts";
import {
  createReconfirmationDeadlineProcessor,
  createReconfirmationReminderProcessor,
} from "../src/server/reconfirmation-worker.ts";

for (const file of [".env.test-jobs.local", ".env.postgres-admin.local"]) {
  try {
    process.loadEnvFile(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error("Unable to load isolated worker test config");
  }
}

const buildStart = (now, hours) => {
  let start = Math.ceil((now + hours * 3600000) / 1800000) * 1800000;
  if (new Date(start).toISOString().slice(11, 16) === "23:30") {
    const nextDay = new Date(start);
    nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    nextDay.setUTCHours(9, 0, 0, 0);
    start = nextDay.getTime();
  }
  return {
    date: new Date(start).toISOString().slice(0, 10),
    time: new Date(start).toISOString().slice(11, 16),
    start,
  };
};

test(
  "reconfirmation workers schedule versioned reminders, allow customer confirmation, suppress stale jobs, and honor release opt-in",
  {
    skip:
      !process.env.DATABASE_TEST_MIGRATOR_URL && "Disposable database and worker roles required",
  },
  async (t) => {
    assert.ok(process.env.BOOKSLOT_TEST_JOB_WORKER_URL, "Separate restricted job worker required");
    await migrateTestDatabase();
    const owner = new Pool({ connectionString: process.env.DATABASE_TEST_MIGRATOR_URL, max: 2 });
    const runtime = new Pool({ connectionString: process.env.DATABASE_TEST_URL, max: 4 });
    const worker = new Pool({ connectionString: process.env.BOOKSLOT_TEST_JOB_WORKER_URL, max: 3 });
    const adminUrl = new URL(process.env.BOOKSLOT_TEST_ADMIN_URL);
    const runtimeUrl = new URL(process.env.DATABASE_TEST_URL);
    assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(adminUrl.hostname));
    assert.notEqual(adminUrl.port, "5432");
    assert.equal(adminUrl.host, runtimeUrl.host);
    adminUrl.pathname = runtimeUrl.pathname;
    const administrator = new Pool({ connectionString: adminUrl.toString(), max: 1 });
    const ownerIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const statusSessionId = randomUUID();
    const tenants = [];
    const origin = "http://localhost:3100";
    let paused = true;
    let workerNow = Date.now();
    try {
      for (const userId of ownerIds)
        await owner.query(
          'INSERT INTO "user"(id,name,email,"emailVerified") VALUES($1,$2,$3,true)',
          [userId, "Reconfirmation Worker Owner", `${userId}@example.test`],
        );
      const basePreferences = {
        ...defaultPreferences,
        timezone: "UTC",
        verification: false,
        duplicateDetection: false,
        notice: 0,
        advance: 365,
        reminder: 2,
        deadline: 1,
        grace: 15,
        weekly: Object.fromEntries(
          Array.from({ length: 7 }, (_, index) => [
            String(index),
            { enabled: true, start: "00:00", end: "23:30" },
          ]),
        ),
      };
      const makeWorkspace = async (index, autoRelease = false, options = {}) => {
        const timezone = options.timezone || "UTC";
        const created = await createWorkspace(runtime, ownerIds[index], {
          name: `Reconfirmation ${index}`,
          slug: `reconfirm-${randomUUID()}`,
          staffName: "Reconfirmation Specialist",
          timezone,
          preferences: {
            ...basePreferences,
            timezone,
            autoRelease,
            manualReview: !autoRelease,
          },
          service: {
            name: "Consultation",
            duration: 30,
            buffer: 0,
            price: 20,
            ...(options.reconfirmation ? { reconfirmation: options.reconfirmation } : {}),
          },
        });
        tenants.push(created.id);
        await owner.query("UPDATE organizations SET published=true WHERE id=$1", [created.id]);
        return created;
      };
      const book = async (workspace, start, email) =>
        createPublicBooking(
          runtime,
          workspace.id,
          {
            serviceId: workspace.serviceId,
            staffId: workspace.staffId,
            date: start.date,
            time: start.time,
            name: "Reconfirmation Customer",
            email,
            idempotencyKey: randomUUID(),
          },
          Date.now(),
        );
      const workerOptions = (organizationId) => ({
        organizationId,
        approvedTenants: tenants,
        workerId: randomUUID(),
        batchSize: 4,
        concurrency: 1,
        timeoutMs: 2000,
        clock: () => workerNow,
      });
      const key = randomBytes(32);
      const sent = [];
      let nextProviderResult = null;
      const provider = {
        ready: true,
        supportsIdempotency: true,
        async send(message, input) {
          sent.push({ message, idempotencyKey: input.idempotencyKey });
          const result = nextProviderResult ?? {
            status: "completed",
            reference: `synthetic-${input.idempotencyKey}`,
          };
          nextProviderResult = null;
          return result;
        },
        async reconcile() {
          return { status: "absent" };
        },
      };
      const reminder = createReconfirmationReminderProcessor(worker, provider, {
        origin,
        currentKeyId: "test-k1",
        keys: new Map([["test-k1", key]]),
        clock: () => workerNow,
      });
      const deadline = createReconfirmationDeadlineProcessor(worker, { clock: () => workerNow });
      const manual = await makeWorkspace(0, false);
      await owner.query('INSERT INTO session(id,"userId",token,"expiresAt") VALUES($1,$2,$3,$4)', [
        statusSessionId,
        ownerIds[0],
        randomUUID(),
        new Date(Date.now() + 3600000),
      ]);
      const auto = await makeWorkspace(1, true);
      const stale = await makeWorkspace(2, false);
      const dst = await makeWorkspace(3, false, {
        timezone: "Europe/Paris",
        reconfirmation: {
          enabled: true,
          reminder: 48,
          deadline: 4,
          grace: 20,
          autoRelease: false,
          manualReview: true,
          channels: ["Email"],
        },
      });
      const cancelled = await makeWorkspace(4, false);
      const control = await inOutboxTransaction(owner, manual.id, "operator", (connection) =>
        connection.query("SELECT paused FROM outbox_worker_control WHERE singleton=true"),
      );
      paused = control.rows[0]?.paused ?? true;
      await inOutboxTransaction(owner, manual.id, "operator", (connection) =>
        connection.query("UPDATE outbox_worker_control SET paused=false WHERE singleton=true"),
      );

      await t.test(
        "delivered reminders produce one secure confirmation link and stale deadline suppression",
        async () => {
          const start = buildStart(Date.now(), 3);
          const appointment = await book(manual, start, "reconfirm-customer@example.test");
          const readSnapshot = () =>
            inTenantTransaction(
              runtime,
              manual.id,
              (connection) =>
                workspaceSnapshot(connection, manual.id, start.date.slice(0, 7), {
                  role: "owner",
                  staffId: null,
                  userId: ownerIds[0],
                  sessionId: statusSessionId,
                }),
              ownerIds[0],
              statusSessionId,
            );
          const unscheduled = await readSnapshot();
          assert.equal(
            unscheduled.appointments.find((item) => item.id === appointment.id)
              ?.reconfirmationDelivery?.reminder?.state,
            "queued",
            "a durable outbox event is reported as queued before a worker claims it",
          );
          await assert.rejects(
            inTenantTransaction(runtime, manual.id, (connection) =>
              connection.query(
                "SELECT state FROM outbox_jobs WHERE organization_id=$1 AND aggregate_id=$2",
                [manual.id, appointment.id],
              ),
            ),
            /permission denied/,
            "workspace runtime cannot directly inspect outbox jobs",
          );
          // Simulate a worker outage: it catches up 30 minutes after the scheduled reminder.
          workerNow = start.start - 90 * 60000;
          const sentResult = await processOutboxBatch(worker, reminder, workerOptions(manual.id));
          assert.equal(sentResult.completed, 1, JSON.stringify(sentResult));
          assert.equal(sent.length, 1);
          assert.match(sent[0].message.confirmationUrl, /^http:\/\/localhost:3100\/manage\?/);
          const [stored] = (
            await owner.query(
              "SELECT status,version,reconfirmation_reminder_sent_at FROM appointments WHERE organization_id=$1 AND id=$2",
              [manual.id, appointment.id],
            )
          ).rows;
          assert.equal(stored.status, "Awaiting reconfirmation");
          assert.equal(stored.version, 2);
          assert.ok(stored.reconfirmation_reminder_sent_at);
          const snapshot = await readSnapshot();
          const visible = snapshot.appointments.find((item) => item.id === appointment.id);
          assert.equal(visible.status, "Awaiting reconfirmation");
          assert.ok(visible.reminderSentAt);
          assert.equal(visible.reconfirmationPolicy.reminder, 2);
          assert.equal(visible.reconfirmationDelivery.reminder.state, "completed");
          assert.equal(visible.reconfirmationDelivery.deadline.state, "queued");
          const assignedStaffSession = randomUUID();
          await owner.query(
            'INSERT INTO session(id,"userId",token,"expiresAt") VALUES($1,$2,$3,$4)',
            [assignedStaffSession, ownerIds[1], randomUUID(), new Date(Date.now() + 3600000)],
          );
          await owner.query(
            "INSERT INTO memberships(organization_id,user_id,role,active,staff_id) VALUES($1,$2,'staff',true,$3)",
            [manual.id, ownerIds[1], manual.staffId],
          );
          const assignedStaffStatus = await inTenantTransaction(
            runtime,
            manual.id,
            (connection) =>
              connection.query(
                "SELECT * FROM bookslot_workspace_reconfirmation_status_v1($1,$2::uuid[],$3,$4)",
                [manual.id, [appointment.id], ownerIds[1], assignedStaffSession],
              ),
            ownerIds[1],
            assignedStaffSession,
          );
          assert.equal(assignedStaffStatus.rowCount, 1, "assigned staff can see only their status");
          const duplicate = await processOutboxBatch(worker, reminder, workerOptions(manual.id));
          assert.equal(duplicate.claimed, 0, JSON.stringify(duplicate));
          assert.equal(
            sent.length,
            1,
            "replaying the completed job cannot resend the provider call",
          );

          const capability = new URLSearchParams(
            new URL(sent[0].message.confirmationUrl).hash.slice(1),
          ).get("cap");
          workerNow = start.start - 50 * 60000;
          const sessionToken = randomBytes(32).toString("base64url");
          const session = await exchangeManagementLink(
            runtime,
            manual.id,
            { capability, session: sessionToken },
            workerNow + 1000,
          );
          const confirmed = await changeManagedAppointment(
            runtime,
            manual.id,
            session.session,
            {
              action: "reconfirm",
              operationId: randomUUID(),
              expectedVersion: 2,
            },
            workerNow + 2000,
          );
          assert.equal(confirmed.appointment.status, "Confirmed");
          const retryStart = buildStart(Date.now(), 9);
          const retryAppointment = await book(manual, retryStart, "reconfirm-retry@example.test");
          workerNow = retryStart.start - 90 * 60000;
          nextProviderResult = { status: "retryable", retryAfterMs: 120000 };
          const retryResult = await processOutboxBatch(worker, reminder, workerOptions(manual.id));
          assert.equal(retryResult.retry, 1, JSON.stringify(retryResult));
          const retrySnapshot = await readSnapshot();
          const retryVisible = retrySnapshot.appointments.find(
            (item) => item.id === retryAppointment.id,
          );
          assert.equal(retryVisible.reconfirmationDelivery.reminder.state, "retry");
          assert.ok(retryVisible.reconfirmationDelivery.reminder.nextAttemptAt > workerNow);
          const statusRead = (organizationId) =>
            inTenantTransaction(
              runtime,
              organizationId,
              (connection) =>
                connection.query(
                  "SELECT * FROM bookslot_workspace_reconfirmation_status_v1($1,$2::uuid[],$3,$4)",
                  [organizationId, [appointment.id], ownerIds[0], statusSessionId],
                ),
              ownerIds[0],
              statusSessionId,
            );
          await assert.rejects(
            statusRead(stale.id),
            /reconfirmation status read denied/,
            "status cannot cross into a tenant without membership",
          );
          await owner.query('UPDATE session SET "expiresAt"=$2 WHERE id=$1', [
            statusSessionId,
            new Date(Date.now() - 1000),
          ]);
          await assert.rejects(
            statusRead(manual.id),
            /reconfirmation status read denied/,
            "expired account sessions cannot read queue state",
          );
          workerNow = start.start - 45 * 60000;
          const obsolete = await processOutboxBatch(worker, deadline, workerOptions(manual.id));
          assert.equal(obsolete.obsolete, 1, JSON.stringify(obsolete));
          const releases = await owner.query(
            "SELECT id FROM outbox WHERE organization_id=$1 AND aggregate_id=$2 AND kind='slot-rescue.release'",
            [manual.id, appointment.id],
          );
          assert.equal(releases.rowCount, 0);
        },
      );

      await t.test(
        "deadline processing is inactive before grace ends and runs once at the exact deadline",
        async () => {
          const start = buildStart(Date.now(), 7);
          const appointment = await book(manual, start, "reconfirm-boundary@example.test");
          workerNow = start.start - 90 * 60000;
          const sentResult = await processOutboxBatch(worker, reminder, workerOptions(manual.id));
          assert.equal(sentResult.completed, 1, JSON.stringify(sentResult));

          const deadlineAt = start.start - 45 * 60000;
          workerNow = deadlineAt - 1;
          const before = await processOutboxBatch(worker, deadline, workerOptions(manual.id));
          assert.equal(before.claimed, 0, JSON.stringify(before));

          workerNow = deadlineAt;
          const at = await processOutboxBatch(worker, deadline, workerOptions(manual.id));
          assert.equal(at.completed, 1, JSON.stringify(at));
          const [stored] = (
            await owner.query(
              "SELECT status,reconfirmation_deadline_processed_at FROM appointments WHERE organization_id=$1 AND id=$2",
              [manual.id, appointment.id],
            )
          ).rows;
          assert.equal(
            stored.status,
            "Awaiting reconfirmation",
            "manual review never auto-releases",
          );
          assert.equal(new Date(stored.reconfirmation_deadline_processed_at).getTime(), deadlineAt);

          workerNow = deadlineAt + 1;
          const after = await processOutboxBatch(worker, deadline, workerOptions(manual.id));
          assert.equal(after.claimed, 0, JSON.stringify(after));
        },
      );

      await t.test(
        "explicit automatic release acts only after the snapshotted grace deadline",
        async () => {
          const start = buildStart(Date.now(), 3);
          const appointment = await book(auto, start, "auto-release@example.test");
          workerNow = start.start - 90 * 60000;
          const sentResult = await processOutboxBatch(worker, reminder, workerOptions(auto.id));
          assert.equal(sentResult.completed, 1, JSON.stringify(sentResult));
          const [before] = (
            await owner.query(
              "SELECT status FROM appointments WHERE organization_id=$1 AND id=$2",
              [auto.id, appointment.id],
            )
          ).rows;
          assert.equal(before.status, "Awaiting reconfirmation");
          workerNow = start.start - 44 * 60000;
          const released = await processOutboxBatch(worker, deadline, workerOptions(auto.id));
          assert.equal(released.completed, 1, JSON.stringify(released));
          const [after] = (
            await owner.query(
              "SELECT status,reconfirmation_deadline_processed_at FROM appointments WHERE organization_id=$1 AND id=$2",
              [auto.id, appointment.id],
            )
          ).rows;
          assert.equal(after.status, "Cancelled");
          assert.ok(after.reconfirmation_deadline_processed_at);
          assert.equal(
            (
              await owner.query(
                "SELECT count(*)::int AS count FROM outbox WHERE organization_id=$1 AND aggregate_id=$2 AND kind='slot-rescue.release'",
                [auto.id, appointment.id],
              )
            ).rows[0].count,
            1,
          );
        },
      );

      await t.test(
        "service-specific reminder snapshot catches up across the Europe/Paris spring DST boundary",
        async () => {
          const start = {
            date: "2027-03-28",
            time: "04:00",
            start: Date.parse("2027-03-28T02:00:00Z"),
          };
          const appointment = await book(dst, start, "dst-reconfirm@example.test");
          workerNow = start.start - 47.5 * 3600000;
          const before = sent.length;
          const result = await processOutboxBatch(worker, reminder, workerOptions(dst.id));
          const timing = await inOutboxTransaction(owner, dst.id, "operator", (connection) =>
            connection.query(
              `SELECT j.state,j.due_at,j.next_attempt_at,a.starts_at,
                a.reconfirmation_policy_snapshot->>'reminderHours' AS reminder_hours
               FROM outbox_jobs j JOIN appointments a ON a.organization_id=j.organization_id AND a.id=j.aggregate_id
               WHERE j.organization_id=$1 AND a.id=$2 AND j.consumer='appointment-reconfirmation-reminder'`,
              [dst.id, appointment.id],
            ),
          );
          assert.equal(result.completed, 1, JSON.stringify({ result, timing: timing.rows }));
          assert.equal(sent.length, before + 1);
          assert.deepEqual(
            {
              date: sent.at(-1).message.date,
              time: sent.at(-1).message.time,
              timezone: sent.at(-1).message.timezone,
              channels: sent.at(-1).message.channels,
            },
            {
              date: "2027-03-28",
              time: "04:00",
              timezone: "Europe/Paris",
              channels: ["Email"],
            },
          );
          const [stored] = (
            await owner.query(
              `SELECT starts_at,reconfirmation_policy_snapshot->>'reminderHours' AS reminder_hours
               FROM appointments WHERE organization_id=$1 AND id=$2`,
              [dst.id, appointment.id],
            )
          ).rows;
          assert.equal(stored.starts_at.getTime(), start.start);
          assert.equal(stored.reminder_hours, "48");
        },
      );

      await t.test(
        "rescheduling invalidates already scheduled reminders without sending stale details",
        async () => {
          const start = buildStart(Date.now(), 4);
          const appointment = await book(stale, start, "stale-reconfirm@example.test");
          workerNow = Date.now();
          const scheduled = await processOutboxBatch(worker, reminder, workerOptions(stale.id));
          assert.equal(scheduled.claimed, 0);
          const tomorrow = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
          await executeAppointmentCommand(
            runtime,
            stale.id,
            {
              userId: ownerIds[2],
              sessionId: "reconfirmation-test-reschedule",
              expiresAt: Date.now() + 3600000,
              revoked: false,
            },
            {
              kind: "appointment.reschedule",
              operationId: randomUUID(),
              appointmentId: appointment.id,
              expectedVersion: 1,
              date: tomorrow,
              time: "13:00",
            },
            Date.now(),
          );
          workerNow = start.start - 2 * 3600000 + 60000;
          const obsolete = await processOutboxBatch(worker, reminder, workerOptions(stale.id));
          assert.equal(obsolete.obsolete, 1, JSON.stringify(obsolete));
          assert.equal(
            sent.filter((item) => item.message.to === "stale-reconfirm@example.test").length,
            0,
          );
        },
      );

      await t.test(
        "cancellation suppresses a queued reminder after a late worker wake-up",
        async () => {
          const start = buildStart(Date.now(), 3);
          const appointment = await book(cancelled, start, "cancelled-reconfirm@example.test");
          const result = await executeAppointmentCommand(
            runtime,
            cancelled.id,
            {
              userId: ownerIds[4],
              sessionId: "reconfirmation-test-cancel",
              expiresAt: Date.now() + 3600000,
              revoked: false,
            },
            {
              kind: "appointment.status",
              operationId: randomUUID(),
              appointmentId: appointment.id,
              expectedVersion: 1,
              status: "Cancelled",
              reason: "Customer request",
            },
            Date.now(),
          );
          assert.equal(result.status, "Cancelled");
          workerNow = start.start - 90 * 60000;
          const suppressed = await processOutboxBatch(
            worker,
            reminder,
            workerOptions(cancelled.id),
          );
          assert.equal(suppressed.obsolete, 1, JSON.stringify(suppressed));
          assert.equal(
            sent.filter((item) => item.message.to === "cancelled-reconfirm@example.test").length,
            0,
          );
        },
      );

      await t.test(
        "restricted worker cannot read customer or appointment rows directly",
        async () => {
          await assert.rejects(worker.query("SELECT * FROM appointments"), { code: "42501" });
          await assert.rejects(worker.query("SELECT * FROM customers"), { code: "42501" });
          await assert.rejects(worker.query("SELECT * FROM customer_management_links"), {
            code: "42501",
          });
        },
      );
    } finally {
      if (tenants.length) {
        await inOutboxTransaction(owner, tenants[0], "operator", (connection) =>
          connection.query("UPDATE outbox_worker_control SET paused=$1 WHERE singleton=true", [
            paused,
          ]),
        );
        for (const tenant of tenants) {
          await administrator.query("DELETE FROM outbox_job_attempts WHERE organization_id=$1", [
            tenant,
          ]);
          await administrator.query("DELETE FROM outbox_jobs WHERE organization_id=$1", [tenant]);
          await administrator.query(
            "DELETE FROM outbox_worker_heartbeats WHERE organization_id=$1",
            [tenant],
          );
          await inTenantTransaction(owner, tenant, async (connection) => {
            for (const table of [
              "customer_management_receipts",
              "customer_management_sessions",
              "customer_management_links",
              "operation_receipts",
              "workspace_events",
              "outbox",
              "appointment_history",
              "appointments",
              "customers",
              "memberships",
              "services",
              "staff",
            ])
              await connection.query(`DELETE FROM ${table} WHERE organization_id=$1`, [tenant]);
            await connection.query("DELETE FROM organizations WHERE id=$1", [tenant]);
          });
        }
      }
      await owner.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [ownerIds]);
      await Promise.all([administrator.end(), worker.end(), runtime.end(), owner.end()]);
    }
  },
);
