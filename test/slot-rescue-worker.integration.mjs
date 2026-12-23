import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrateTestDatabase } from "../tools/migrate-test-database.mjs";
import { createWorkspace } from "../src/server/workspace.ts";
import { defaultPreferences } from "../src/lib/bookslot/seed.ts";
import { createApi } from "../src/server/api.ts";
import { inOutboxTransaction, processOutboxBatch } from "../src/server/outbox-worker.ts";
import {
  createAutomaticSlotRescueProcessor,
  createSlotRescueExpiryProcessor,
} from "../src/server/slot-rescue-worker.ts";

try {
  process.loadEnvFile(".env.test-jobs.local");
} catch (error) {
  if (error.code !== "ENOENT") throw new Error("Unable to load isolated job worker configuration");
}
try {
  process.loadEnvFile(".env.postgres-admin.local");
} catch (error) {
  if (error.code !== "ENOENT")
    throw new Error("Unable to load isolated test cleanup configuration");
}

test(
  "Slot Rescue workers issue FIFO offers, use stable capabilities, advance failures, and expire on schedule",
  {
    skip:
      !process.env.DATABASE_TEST_MIGRATOR_URL && "Disposable database and worker roles required",
  },
  async (t) => {
    assert.ok(process.env.BOOKSLOT_TEST_JOB_WORKER_URL, "Separate restricted job worker required");
    await migrateTestDatabase();
    const owner = new Pool({ connectionString: process.env.DATABASE_TEST_MIGRATOR_URL, max: 2 });
    const runtime = new Pool({ connectionString: process.env.DATABASE_TEST_URL, max: 3 });
    const worker = new Pool({ connectionString: process.env.BOOKSLOT_TEST_JOB_WORKER_URL, max: 4 });
    const administratorUrl = new URL(process.env.BOOKSLOT_TEST_ADMIN_URL);
    const runtimeUrl = new URL(process.env.DATABASE_TEST_URL);
    assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(administratorUrl.hostname));
    assert.notEqual(administratorUrl.port, "5432");
    assert.equal(administratorUrl.host, runtimeUrl.host);
    assert.match(runtimeUrl.pathname, /^\/bookslot_disposable_[a-f0-9]+_test$/);
    administratorUrl.pathname = runtimeUrl.pathname;
    const administrator = new Pool({ connectionString: administratorUrl.toString(), max: 1 });
    const ownerId = randomUUID();
    const email = `${ownerId}@example.test`;
    const origin = "http://localhost:3100";
    let activeUser = ownerId;
    let now = Date.now();
    const api = createApi(
      runtime,
      {
        handler: async () => new Response(),
        api: {
          getSession: async () => ({
            user: { id: activeUser, email, emailVerified: true },
            session: { id: `slot-worker-${activeUser}`, expiresAt: new Date(Date.now() + 60000) },
          }),
        },
      },
      origin,
    );
    const request = (path, method = "GET", body) =>
      api(
        new Request(origin + path, {
          method,
          headers: {
            origin,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    let workspaceId;
    let wasPaused = true;
    try {
      await owner.query('INSERT INTO "user"(id,name,email,"emailVerified") VALUES($1,$2,$3,true)', [
        ownerId,
        "Slot Rescue Worker Owner",
        email,
      ]);
      workspaceId = (
        await createWorkspace(
          runtime,
          ownerId,
          {
            name: "Slot Rescue Worker Integration",
            slug: `slot-worker-${randomUUID()}`,
            staffName: "Rescue Specialist",
            timezone: "UTC",
            preferences: {
              ...defaultPreferences,
              timezone: "UTC",
              verification: false,
              waitlistRecovery: true,
              recoveryMode: "auto",
              offerMinutes: 5,
              advance: 365,
              notice: 0,
            },
            service: { name: "Worker Consultation", duration: 30, buffer: 0, price: 20 },
          },
          randomUUID(),
        )
      ).id;
      await owner.query("UPDATE organizations SET published=true WHERE id=$1", [workspaceId]);
      const resources = (
        await owner.query(
          "SELECT (SELECT id FROM staff WHERE organization_id=$1 LIMIT 1) AS staff_id,(SELECT id FROM services WHERE organization_id=$1 LIMIT 1) AS service_id FROM organizations WHERE id=$1",
          [workspaceId],
        )
      ).rows[0];
      const day = new Date(
        Date.UTC(
          new Date().getUTCFullYear(),
          new Date().getUTCMonth(),
          new Date().getUTCDate() + 4,
        ),
      );
      while (day.getUTCDay() === 0) day.setUTCDate(day.getUTCDate() + 1);
      const date = day.toISOString().slice(0, 10);
      const booked = await request(`/api/public/${workspaceId}/appointments`, "POST", {
        serviceId: resources.service_id,
        staffId: resources.staff_id,
        date,
        time: "13:00",
        name: "Cancelled Customer",
        email: "cancelled-customer@example.test",
        idempotencyKey: randomUUID(),
      });
      assert.equal(booked.status, 201, JSON.stringify(await booked.clone().json()));
      const original = await booked.json();
      const returnCandidateBooking = await request(
        `/api/public/${workspaceId}/appointments`,
        "POST",
        {
          serviceId: resources.service_id,
          staffId: resources.staff_id,
          date,
          time: "14:00",
          name: "Public Return Original",
          email: "public-return-original@example.test",
          idempotencyKey: randomUUID(),
        },
      );
      assert.equal(
        returnCandidateBooking.status,
        201,
        JSON.stringify(await returnCandidateBooking.clone().json()),
      );
      const returnCandidateOriginal = await returnCandidateBooking.json();
      const start = Date.parse(`${date}T13:00:00Z`);

      const entries = [];
      for (const [index, name] of [
        "First Eligible",
        "Second Eligible",
        "Third Eligible",
        "Fourth Eligible",
      ].entries()) {
        const version = (
          await owner.query("SELECT version FROM organizations WHERE id=$1", [workspaceId])
        ).rows[0].version;
        const joined = await request(`/api/workspace/${workspaceId}/waitlist`, "POST", {
          operationId: randomUUID(),
          expectedVersion: version,
          name,
          email: `eligible-${index + 1}@example.test`,
          contactConsent: true,
          serviceId: resources.service_id,
          staffId: resources.staff_id,
          earliestAt: start - 2 * 60 * 60_000,
          latestAt: start + 2 * 60 * 60_000,
        });
        assert.equal(joined.status, 201, JSON.stringify(await joined.clone().json()));
        const entry = await joined.json();
        entries.push(entry.id);
        await owner.query(
          "UPDATE waitlist_entries SET contact_verified_at=$3 WHERE organization_id=$1 AND id=$2",
          [workspaceId, entry.id, new Date()],
        );
      }

      const currentPaused = (
        await inOutboxTransaction(owner, workspaceId, "operator", (connection) =>
          connection.query("SELECT paused FROM outbox_worker_control WHERE singleton=true"),
        )
      ).rows[0]?.paused;
      wasPaused = currentPaused ?? true;
      await inOutboxTransaction(owner, workspaceId, "operator", (connection) =>
        connection.query("UPDATE outbox_worker_control SET paused=false WHERE singleton=true"),
      );

      const sends = [];
      let loseFirstAcknowledgement = true;
      const provider = {
        ready: true,
        supportsIdempotency: true,
        async send(message, input) {
          sends.push({ message, idempotencyKey: input.idempotencyKey });
          if (message.to === "eligible-2@example.test" && loseFirstAcknowledgement) {
            loseFirstAcknowledgement = false;
            return { status: "unknown" };
          }
          if (message.to === "eligible-3@example.test") return { status: "permanent" };
          return { status: "completed", reference: `synthetic-${input.idempotencyKey}` };
        },
        async reconcile() {
          return { status: "absent" };
        },
      };
      const key = randomBytes(32);
      const rescue = createAutomaticSlotRescueProcessor(worker, provider, {
        origin,
        currentKeyId: "test-k1",
        keys: new Map([["test-k1", key]]),
        clock: () => now,
      });
      const expiry = createSlotRescueExpiryProcessor(worker, { clock: () => now });
      const workerOptions = {
        organizationId: workspaceId,
        approvedTenants: [workspaceId],
        workerId: randomUUID(),
        batchSize: 4,
        concurrency: 2,
        timeoutMs: 2000,
        clock: () => now,
      };

      await t.test(
        "cancellation respects a per-slot skip and enqueues the next FIFO offer with a hashed capability",
        async () => {
          const row = (
            await owner.query(
              "SELECT version FROM appointments WHERE organization_id=$1 AND id=$2",
              [workspaceId, original.id],
            )
          ).rows[0];
          const cancelled = await request(`/api/workspace/${workspaceId}/commands`, "POST", {
            kind: "appointment.status",
            operationId: randomUUID(),
            appointmentId: original.id,
            expectedVersion: row.version,
            status: "Cancelled",
          });
          assert.equal(cancelled.status, 200, JSON.stringify(await cancelled.clone().json()));
          const queue = await (await request(`/api/workspace/${workspaceId}/waitlist`)).json();
          const releasedSlot = queue.releasedSlots.find((slot) => slot.id === original.id);
          assert.ok(releasedSlot);
          const skip = await request(
            `/api/workspace/${workspaceId}/waitlist/slots/${original.id}/skip`,
            "POST",
            {
              operationId: randomUUID(),
              expectedWorkspaceVersion: queue.version,
              expectedSlotVersion: releasedSlot.version,
              entryId: entries[0],
            },
          );
          assert.equal(skip.status, 200, JSON.stringify(await skip.clone().json()));
          const afterSkip = await (await request(`/api/workspace/${workspaceId}/waitlist`)).json();
          assert.equal(afterSkip.entries.find((entry) => entry.id === entries[0]).state, "active");
          assert.deepEqual(
            afterSkip.releasedSlots.find((slot) => slot.id === original.id).skippedEntryIds,
            [entries[0]],
          );
          const returnVersion = (
            await owner.query(
              "SELECT version FROM appointments WHERE organization_id=$1 AND id=$2",
              [workspaceId, returnCandidateOriginal.id],
            )
          ).rows[0].version;
          const cancelledForPublic = await request(
            `/api/workspace/${workspaceId}/commands`,
            "POST",
            {
              kind: "appointment.status",
              operationId: randomUUID(),
              appointmentId: returnCandidateOriginal.id,
              expectedVersion: returnVersion,
              status: "Cancelled",
            },
          );
          assert.equal(
            cancelledForPublic.status,
            200,
            JSON.stringify(await cancelledForPublic.clone().json()),
          );
          const returnQueue = await (
            await request(`/api/workspace/${workspaceId}/waitlist`)
          ).json();
          const publicSlot = returnQueue.releasedSlots.find(
            (slot) => slot.id === returnCandidateOriginal.id,
          );
          assert.ok(publicSlot);
          const returned = await request(
            `/api/workspace/${workspaceId}/waitlist/slots/${returnCandidateOriginal.id}/return-public`,
            "POST",
            {
              operationId: randomUUID(),
              expectedWorkspaceVersion: returnQueue.version,
              expectedSlotVersion: publicSlot.version,
            },
          );
          assert.equal(returned.status, 200, JSON.stringify(await returned.clone().json()));
          now = Date.now() + 5000;
          const firstBatch = await processOutboxBatch(worker, rescue, workerOptions);
          assert.equal(firstBatch.unknown, 1, JSON.stringify(firstBatch));
          assert.equal(sends.length, 1);
          assert.equal(sends[0].message.to, "eligible-2@example.test");
          assert.ok(!sends.some((item) => item.message.to === "eligible-1@example.test"));
          now += 60_000;
          const recovered = await processOutboxBatch(worker, rescue, workerOptions);
          assert.equal(recovered.completed, 1, JSON.stringify(recovered));
          assert.equal(sends.length, 2);
          assert.equal(sends[1].idempotencyKey, sends[0].idempotencyKey);
          assert.equal(sends[1].message.offerUrl, sends[0].message.offerUrl);
          const fragment = Object.fromEntries(
            new URLSearchParams(new URL(sends[0].message.offerUrl).hash.slice(1)),
          );
          assert.equal(fragment.token.length, 43);
          const saved = (
            await owner.query(
              "SELECT token_hash,capability_key_id,state FROM waitlist_offers WHERE organization_id=$1 AND id=$2",
              [workspaceId, fragment.offer],
            )
          ).rows[0];
          assert.equal(saved.token_hash, createHash("sha256").update(fragment.token).digest("hex"));
          assert.equal(saved.capability_key_id, "test-k1");
          assert.equal(saved.state, "issued");
          assert.equal((await processOutboxBatch(worker, rescue, workerOptions)).claimed, 0);
        },
      );

      await t.test(
        "decline advances FIFO; provider failure releases the hold and schedules the next candidate",
        async () => {
          const first = sends[0].message;
          const firstFragment = Object.fromEntries(
            new URLSearchParams(new URL(first.offerUrl).hash.slice(1)),
          );
          const declined = await request("/api/public/waitlist/offer", "POST", {
            workspaceId,
            offerId: first.offerId,
            token: firstFragment.token,
            action: "decline",
          });
          assert.equal((await declined.json()).state, "declined");
          const batch = await processOutboxBatch(worker, rescue, workerOptions);
          assert.equal(
            batch.dead,
            1,
            JSON.stringify({ batch, sentTo: sends.map((item) => item.message.to) }),
          );
          assert.equal(
            sends.filter((item) => item.message.to === "eligible-3@example.test").length,
            1,
          );
          const secondMessage = sends.find(
            (item) => item.message.to === "eligible-3@example.test",
          ).message;
          const second = (
            await owner.query(
              "SELECT o.id,o.state,w.state AS entry_state FROM waitlist_offers o JOIN waitlist_entries w ON w.organization_id=o.organization_id AND w.id=o.waitlist_entry_id WHERE o.organization_id=$1 AND o.id=$2",
              [workspaceId, secondMessage.offerId],
            )
          ).rows[0];
          assert.equal(second.state, "expired");
          assert.equal(second.entry_state, "active");
          const advanced = await processOutboxBatch(worker, rescue, workerOptions);
          assert.equal(advanced.completed, 1);
          assert.equal(
            sends.filter((item) => item.message.to === "eligible-4@example.test").length,
            1,
          );
        },
      );

      await t.test(
        "offer expiration is a durable due-time job and reactivates the entry",
        async () => {
          const seeded = await processOutboxBatch(worker, expiry, workerOptions);
          assert.ok(seeded.seeded >= 1);
          assert.equal(seeded.claimed, 0);
          const third = sends.find((item) => item.message.to === "eligible-4@example.test").message;
          now = third.expiresAt + 1;
          const expired = await processOutboxBatch(worker, expiry, workerOptions);
          assert.equal(expired.completed, 1, JSON.stringify(expired));
          const entry = (
            await owner.query(
              "SELECT state FROM waitlist_entries WHERE organization_id=$1 AND id=$2",
              [workspaceId, entries[3]],
            )
          ).rows[0];
          assert.equal(entry.state, "active");
        },
      );

      await t.test(
        "worker scope never grants direct access to appointment or waitlist PII",
        async () => {
          for (const query of [
            () => worker.query("SELECT * FROM appointments"),
            () => worker.query("SELECT * FROM waitlist_entries"),
            () => worker.query("SELECT * FROM customers"),
            () => worker.query("SELECT token_hash FROM waitlist_offers"),
          ])
            await assert.rejects(query, { code: "42501" });
        },
      );
    } finally {
      if (workspaceId) {
        await inOutboxTransaction(owner, workspaceId, "operator", (connection) =>
          connection.query("UPDATE outbox_worker_control SET paused=$1 WHERE singleton=true", [
            wasPaused,
          ]),
        );
        const db = (await administrator.query("SELECT current_database() AS name")).rows[0]?.name;
        assert.equal(db, runtimeUrl.pathname.slice(1));
        await administrator.query("DELETE FROM outbox_job_attempts WHERE organization_id=$1", [
          workspaceId,
        ]);
        await administrator.query("DELETE FROM outbox_jobs WHERE organization_id=$1", [
          workspaceId,
        ]);
        await administrator.query("DELETE FROM outbox_worker_heartbeats WHERE organization_id=$1", [
          workspaceId,
        ]);
        await administrator.query("DELETE FROM waitlist_slot_actions WHERE organization_id=$1", [
          workspaceId,
        ]);
        await administrator.query("DELETE FROM waitlist_offers WHERE organization_id=$1", [
          workspaceId,
        ]);
        await administrator.query("DELETE FROM appointment_history WHERE organization_id=$1", [
          workspaceId,
        ]);
        await administrator.query("DELETE FROM appointments WHERE organization_id=$1", [
          workspaceId,
        ]);
        await administrator.query("DELETE FROM waitlist_entries WHERE organization_id=$1", [
          workspaceId,
        ]);
        await administrator.query("DELETE FROM operation_receipts WHERE organization_id=$1", [
          workspaceId,
        ]);
        await administrator.query("DELETE FROM workspace_events WHERE organization_id=$1", [
          workspaceId,
        ]);
        await administrator.query("DELETE FROM outbox WHERE organization_id=$1", [workspaceId]);
        await administrator.query("DELETE FROM customers WHERE organization_id=$1", [workspaceId]);
        await administrator.query("DELETE FROM memberships WHERE organization_id=$1", [
          workspaceId,
        ]);
        await administrator.query("DELETE FROM services WHERE organization_id=$1", [workspaceId]);
        await administrator.query("DELETE FROM staff WHERE organization_id=$1", [workspaceId]);
        await administrator.query("DELETE FROM organizations WHERE id=$1", [workspaceId]);
      }
      await administrator.query('DELETE FROM "user" WHERE id=$1', [ownerId]);
      await Promise.all([administrator.end(), worker.end(), runtime.end(), owner.end()]);
    }
  },
);
