import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrateTestDatabase } from "../tools/migrate-test-database.mjs";
import { createWorkspace } from "../src/server/workspace.ts";
import { defaultPreferences } from "../src/lib/bookslot/seed.ts";
import { createApi } from "../src/server/api.ts";
import { inTenantTransaction } from "../src/server/transaction.ts";
import { expireDueRecoveryOffers } from "../src/server/recovery-offers.ts";

test(
  "Slot Rescue verifies consent, holds a released slot, expires offers and creates a linked appointment once",
  { skip: !process.env.DATABASE_TEST_MIGRATOR_URL && "Disposable DB roles required" },
  async (t) => {
    await migrateTestDatabase();
    const ownerPool = new Pool({
      connectionString: process.env.DATABASE_TEST_MIGRATOR_URL,
      max: 2,
    });
    const runtime = new Pool({ connectionString: process.env.DATABASE_TEST_URL, max: 4 });
    const userId = randomUUID();
    const email = `${userId}@example.test`;
    const origin = "http://localhost:3100";
    const tenants = new Set();
    let activeUser = userId;
    const api = createApi(
      runtime,
      {
        handler: async () => new Response(),
        api: {
          getSession: async () => ({
            user: { id: activeUser, email, emailVerified: true },
            session: { id: `slot-rescue-${activeUser}`, expiresAt: new Date(Date.now() + 60_000) },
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
    try {
      await ownerPool.query(
        'INSERT INTO "user"(id,name,email,"emailVerified") VALUES($1,$2,$3,true)',
        [userId, "Slot Rescue Owner", email],
      );
      await ownerPool.query(
        'INSERT INTO session(id,"userId",token,"expiresAt") VALUES($1,$2,$3,$4)',
        [`slot-rescue-${userId}`, userId, randomUUID(), new Date(Date.now() + 3600000)],
      );
      workspaceId = (
        await createWorkspace(
          runtime,
          userId,
          {
            name: "Slot Rescue integration",
            slug: `slot-rescue-${randomUUID()}`,
            staffName: "Alex Resource",
            timezone: "UTC",
            preferences: {
              ...defaultPreferences,
              timezone: "UTC",
              verification: false,
              waitlistRecovery: true,
              advance: 365,
              notice: 0,
              duplicateDetection: false,
            },
            service: { name: "Consultation", duration: 30, buffer: 0, price: 20 },
          },
          randomUUID(),
        )
      ).id;
      tenants.add(workspaceId);
      await ownerPool.query("UPDATE organizations SET published=true WHERE id=$1", [workspaceId]);
      const resources = (
        await ownerPool.query(
          "SELECT (SELECT id FROM staff WHERE organization_id=$1 LIMIT 1) AS staff_id,(SELECT id FROM services WHERE organization_id=$1 LIMIT 1) AS service_id,version FROM organizations WHERE id=$1",
          [workspaceId],
        )
      ).rows[0];
      const today = new Date();
      const slotDay = new Date(
        Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + 3),
      );
      while (slotDay.getUTCDay() === 0) slotDay.setUTCDate(slotDay.getUTCDate() + 1);
      const slotStart = new Date(
        Date.UTC(slotDay.getUTCFullYear(), slotDay.getUTCMonth(), slotDay.getUTCDate(), 12),
      );
      const date = slotStart.toISOString().slice(0, 10);
      const booking = await request(`/api/public/${workspaceId}/appointments`, "POST", {
        serviceId: resources.service_id,
        staffId: resources.staff_id,
        date,
        time: "12:00",
        name: "Original Customer",
        email: "original-customer@example.test",
        idempotencyKey: randomUUID(),
      });
      assert.equal(booking.status, 201, JSON.stringify(await booking.clone().json()));
      const originalId = (await booking.json()).id;
      await ownerPool.query(
        "UPDATE appointments SET status='Cancelled' WHERE organization_id=$1 AND id=$2",
        [workspaceId, originalId],
      );
      const returnCandidateBooking = await request(
        `/api/public/${workspaceId}/appointments`,
        "POST",
        {
          serviceId: resources.service_id,
          staffId: resources.staff_id,
          date,
          time: "13:00",
          name: "Return Candidate Original",
          email: "return-candidate-original@example.test",
          idempotencyKey: randomUUID(),
        },
      );
      assert.equal(
        returnCandidateBooking.status,
        201,
        JSON.stringify(await returnCandidateBooking.clone().json()),
      );
      const returnCandidateSlotId = (await returnCandidateBooking.json()).id;
      await ownerPool.query(
        "UPDATE appointments SET status='Cancelled' WHERE organization_id=$1 AND id=$2",
        [workspaceId, returnCandidateSlotId],
      );

      const windowStart = slotStart.getTime() - 86_400_000;
      const windowEnd = slotStart.getTime() + 86_400_000;
      const joined = await request(`/api/workspace/${workspaceId}/waitlist`, "POST", {
        operationId: randomUUID(),
        expectedVersion: resources.version,
        name: "Waitlist Customer",
        email: "verified-waiter@example.test",
        contactConsent: true,
        serviceId: resources.service_id,
        staffId: resources.staff_id,
        earliestAt: windowStart,
        latestAt: windowEnd,
      });
      assert.equal(joined.status, 201, JSON.stringify(await joined.clone().json()));
      const entryId = (await joined.json()).id;

      await t.test(
        "verification keeps bearer token out of database and permits same-token replay",
        async () => {
          const issued = await request(
            `/api/workspace/${workspaceId}/waitlist/${entryId}/verification`,
            "POST",
            {},
          );
          assert.equal(issued.status, 200, JSON.stringify(await issued.clone().json()));
          const result = await issued.json();
          const url = new URL(result.verificationUrl);
          const fragment = new URLSearchParams(url.hash.slice(1));
          const secret = fragment.get("token");
          assert.equal(url.pathname, "/waitlist/verify");
          assert.equal(secret.length, 43);
          assert.equal(result.verificationUrl.includes("?token="), false);
          const stored = (
            await ownerPool.query(
              "SELECT contact_verification_hash,contact_verified_at FROM waitlist_entries WHERE organization_id=$1 AND id=$2",
              [workspaceId, entryId],
            )
          ).rows[0];
          assert.equal(
            stored.contact_verification_hash,
            createHash("sha256").update(secret).digest("hex"),
          );
          assert.equal(stored.contact_verified_at, null);
          const invalid = await request("/api/public/waitlist/verify", "POST", {
            workspaceId,
            entryId,
            token: "A".repeat(43),
          });
          assert.equal(invalid.status, 404);
          const verified = await request("/api/public/waitlist/verify", "POST", {
            workspaceId,
            entryId,
            token: secret,
          });
          assert.equal(verified.status, 200);
          assert.equal((await verified.json()).verified, true);
          const replay = await request("/api/public/waitlist/verify", "POST", {
            workspaceId,
            entryId,
            token: secret,
          });
          assert.equal((await replay.json()).replayed, true);
          const ownerEvidence = (
            await ownerPool.query(
              "SELECT contact_verified_at FROM waitlist_entries WHERE organization_id=$1 AND id=$2",
              [workspaceId, entryId],
            )
          ).rows[0];
          assert.ok(ownerEvidence.contact_verified_at instanceof Date);
        },
      );

      await t.test(
        "candidate skip is slot-specific and a returned cancelled time stays publicly bookable",
        async () => {
          const initial = await (await request(`/api/workspace/${workspaceId}/waitlist`)).json();
          const target = initial.releasedSlots.find((slot) => slot.id === returnCandidateSlotId);
          assert.ok(target);
          const skipOperation = randomUUID();
          const skipInput = {
            operationId: skipOperation,
            expectedWorkspaceVersion: initial.version,
            expectedSlotVersion: target.version,
            entryId,
          };
          const skipped = await request(
            `/api/workspace/${workspaceId}/waitlist/slots/${returnCandidateSlotId}/skip`,
            "POST",
            skipInput,
          );
          assert.equal(skipped.status, 200, JSON.stringify(await skipped.clone().json()));
          assert.equal((await skipped.json()).alreadyApplied, false);
          const skipReplay = await request(
            `/api/workspace/${workspaceId}/waitlist/slots/${returnCandidateSlotId}/skip`,
            "POST",
            skipInput,
          );
          assert.equal(skipReplay.status, 200);
          assert.equal((await skipReplay.json()).replayed, true);
          const afterSkip = await (await request(`/api/workspace/${workspaceId}/waitlist`)).json();
          assert.equal(afterSkip.entries.find((entry) => entry.id === entryId).state, "active");
          assert.deepEqual(
            afterSkip.releasedSlots.find((slot) => slot.id === returnCandidateSlotId)
              .skippedEntryIds,
            [entryId],
          );
          assert.ok(afterSkip.releasedSlots.some((slot) => slot.id === originalId));

          const returnOperation = randomUUID();
          const returnInput = {
            operationId: returnOperation,
            expectedWorkspaceVersion: afterSkip.version,
            expectedSlotVersion: target.version,
          };
          const returned = await request(
            `/api/workspace/${workspaceId}/waitlist/slots/${returnCandidateSlotId}/return-public`,
            "POST",
            returnInput,
          );
          assert.equal(returned.status, 200, JSON.stringify(await returned.clone().json()));
          assert.equal((await returned.json()).alreadyApplied, false);
          const returnReplay = await request(
            `/api/workspace/${workspaceId}/waitlist/slots/${returnCandidateSlotId}/return-public`,
            "POST",
            returnInput,
          );
          assert.equal(returnReplay.status, 200);
          assert.equal((await returnReplay.json()).replayed, true);
          const afterReturn = await (
            await request(`/api/workspace/${workspaceId}/waitlist`)
          ).json();
          assert.ok(!afterReturn.releasedSlots.some((slot) => slot.id === returnCandidateSlotId));
          assert.ok(afterReturn.releasedSlots.some((slot) => slot.id === originalId));
          const original = (
            await ownerPool.query(
              "SELECT status,original_id FROM appointments WHERE organization_id=$1 AND id=$2",
              [workspaceId, returnCandidateSlotId],
            )
          ).rows[0];
          assert.equal(original.status, "Cancelled");
          assert.equal(original.original_id, null);
          const publicBooking = await request(`/api/public/${workspaceId}/appointments`, "POST", {
            serviceId: resources.service_id,
            staffId: resources.staff_id,
            date,
            time: "13:00",
            name: "Public Customer After Return",
            email: "public-after-return@example.test",
            idempotencyKey: randomUUID(),
          });
          assert.equal(
            publicBooking.status,
            201,
            JSON.stringify(await publicBooking.clone().json()),
          );
        },
      );

      await t.test(
        "offer reservation blocks public booking; expiry reactivates entry; acceptance preserves cancelled original",
        async () => {
          const issue = (operationId = randomUUID()) =>
            request(`/api/workspace/${workspaceId}/waitlist/offers`, "POST", {
              entryId,
              originalAppointmentId: originalId,
              operationId,
            });
          const firstOperation = randomUUID();
          const first = await issue(firstOperation);
          assert.equal(first.status, 201, JSON.stringify(await first.clone().json()));
          const firstOffer = await first.json();
          const retry = await issue(firstOperation);
          assert.equal(retry.status, 201, JSON.stringify(await retry.clone().json()));
          const offer = await retry.json();
          const firstCapability = Object.fromEntries(
            new URLSearchParams(new URL(firstOffer.url).hash.slice(1)),
          );
          const hash = new URL(offer.url).hash.slice(1);
          const fragment = Object.fromEntries(new URLSearchParams(hash));
          const capability = {
            workspaceId: fragment.workspace,
            offerId: fragment.offer,
            token: fragment.token,
          };
          const duplicateOffer = await issue();
          assert.equal(duplicateOffer.status, 409);
          const blocked = await request(`/api/public/${workspaceId}/appointments`, "POST", {
            serviceId: resources.service_id,
            staffId: resources.staff_id,
            date,
            time: "12:00",
            name: "Competing Customer",
            email: "competing@example.test",
            idempotencyKey: randomUUID(),
          });
          assert.equal(blocked.status, 409, JSON.stringify(await blocked.clone().json()));
          const publicRead = await request("/api/public/waitlist/offer", "POST", {
            ...capability,
            action: "read",
          });
          assert.equal(publicRead.status, 200, JSON.stringify(await publicRead.clone().json()));
          assert.equal((await publicRead.json()).state, "issued");
          const oldLink = await request("/api/public/waitlist/offer", "POST", {
            workspaceId: firstCapability.workspace,
            offerId: firstCapability.offer,
            token: firstCapability.token,
            action: "read",
          });
          assert.equal(oldLink.status, 404);
          assert.equal(
            JSON.stringify(
              (
                await ownerPool.query(
                  "SELECT token_hash FROM waitlist_offers WHERE organization_id=$1",
                  [workspaceId],
                )
              ).rows,
            ).includes(capability.token),
            false,
          );

          const expired = await expireDueRecoveryOffers(runtime, workspaceId, offer.expiresAt + 1);
          assert.equal(expired.expired, 1);
          const expiredResponse = await request("/api/public/waitlist/offer", "POST", {
            ...capability,
            action: "read",
          });
          assert.equal((await expiredResponse.json()).state, "expired");
          const queue = await (await request(`/api/workspace/${workspaceId}/waitlist`)).json();
          assert.equal(queue.entries.find((entry) => entry.id === entryId).state, "active");
          const second = await issue();
          assert.equal(second.status, 201, JSON.stringify(await second.clone().json()));
          const secondFragment = Object.fromEntries(
            new URLSearchParams(new URL((await second.json()).url).hash.slice(1)),
          );
          const secondCapability = {
            workspaceId: secondFragment.workspace,
            offerId: secondFragment.offer,
            token: secondFragment.token,
          };
          const declined = await request("/api/public/waitlist/offer", "POST", {
            ...secondCapability,
            action: "decline",
          });
          assert.equal((await declined.json()).state, "declined");
          const reactivated = await (
            await request(`/api/workspace/${workspaceId}/waitlist`)
          ).json();
          assert.equal(reactivated.entries.find((entry) => entry.id === entryId).state, "active");
          const third = await issue();
          assert.equal(third.status, 201, JSON.stringify(await third.clone().json()));
          const thirdFragment = Object.fromEntries(
            new URLSearchParams(new URL((await third.json()).url).hash.slice(1)),
          );
          const thirdCapability = {
            workspaceId: thirdFragment.workspace,
            offerId: thirdFragment.offer,
            token: thirdFragment.token,
          };
          const accepted = await request("/api/public/waitlist/offer", "POST", {
            ...thirdCapability,
            action: "accept",
          });
          assert.equal(accepted.status, 200, JSON.stringify(await accepted.clone().json()));
          const response = await accepted.json();
          assert.equal(response.state, "accepted");
          const replay = await request("/api/public/waitlist/offer", "POST", {
            ...thirdCapability,
            action: "accept",
          });
          assert.equal((await replay.json()).replayed, true);
          const rows = (
            await ownerPool.query(
              "SELECT id,status,original_id FROM appointments WHERE organization_id=$1 AND (id=$2 OR original_id=$2) ORDER BY id",
              [workspaceId, originalId],
            )
          ).rows;
          assert.equal(rows.length, 2);
          assert.equal(rows.find((row) => row.id === originalId).status, "Cancelled");
          assert.equal(
            rows.find((row) => row.id === response.appointmentId).original_id,
            originalId,
          );
          const snapshot = await request(
            `/api/workspace/${workspaceId}/snapshot?month=${encodeURIComponent(date.slice(0, 7))}`,
          );
          assert.equal(snapshot.status, 200);
          const snapshotBody = await snapshot.json();
          assert.equal(
            snapshotBody.appointments.find(
              (appointment) => appointment.id === response.appointmentId,
            ).originalId,
            originalId,
          );
          assert.equal(
            (
              await ownerPool.query(
                "SELECT state FROM waitlist_entries WHERE organization_id=$1 AND id=$2",
                [workspaceId, entryId],
              )
            ).rows[0].state,
            "fulfilled",
          );
        },
      );
    } finally {
      for (const tenant of tenants) {
        await inTenantTransaction(ownerPool, tenant, async (connection) => {
          await connection.query("DELETE FROM waitlist_slot_actions WHERE organization_id=$1", [
            tenant,
          ]);
          await connection.query("DELETE FROM waitlist_offers WHERE organization_id=$1", [tenant]);
          await connection.query("DELETE FROM appointment_history WHERE organization_id=$1", [
            tenant,
          ]);
          await connection.query("DELETE FROM appointments WHERE organization_id=$1", [tenant]);
          await connection.query("DELETE FROM waitlist_entries WHERE organization_id=$1", [tenant]);
          await connection.query("DELETE FROM operation_receipts WHERE organization_id=$1", [
            tenant,
          ]);
          await connection.query("DELETE FROM workspace_events WHERE organization_id=$1", [tenant]);
          await connection.query("DELETE FROM outbox WHERE organization_id=$1", [tenant]);
          await connection.query("DELETE FROM customers WHERE organization_id=$1", [tenant]);
          await connection.query("DELETE FROM memberships WHERE organization_id=$1", [tenant]);
          await connection.query("DELETE FROM services WHERE organization_id=$1", [tenant]);
          await connection.query("DELETE FROM staff WHERE organization_id=$1", [tenant]);
        });
        await ownerPool.query("DELETE FROM organizations WHERE id=$1", [tenant]);
      }
      await ownerPool.query('DELETE FROM session WHERE "userId"=$1', [userId]);
      await ownerPool.query('DELETE FROM "user" WHERE id=$1', [userId]);
      await runtime.end();
      await ownerPool.end();
    }
  },
);
