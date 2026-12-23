import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrateTestDatabase } from "../tools/migrate-test-database.mjs";
import { createWorkspace } from "../src/server/workspace.ts";
import { defaultPreferences } from "../src/lib/bookslot/seed.ts";
import {
  executeResourceCommand,
  validateResourceCommand,
} from "../src/server/resource-commands.ts";
import {
  executeAppointmentCommand,
  readAppointmentCommandReceipt,
} from "../src/server/appointment-commands.ts";
import { readPublicBusiness } from "../src/server/public-business.ts";

test(
  "resource commands: real versioned service/staff/policy management preserves booked history",
  { skip: !process.env.DATABASE_TEST_MIGRATOR_URL && "Disposable DB roles required" },
  async (t) => {
    await migrateTestDatabase();
    const owner = new Pool({ connectionString: process.env.DATABASE_TEST_MIGRATOR_URL, max: 2 }),
      runtime = new Pool({ connectionString: process.env.DATABASE_TEST_URL, max: 4 });
    const users = Array.from({ length: 4 }, () => randomUUID()),
      now = Date.now(),
      tomorrow = new Date(now + 86400000).toISOString().slice(0, 10);
    const identity = (index) => ({
      userId: users[index],
      sessionId: `synthetic-${index}`,
      expiresAt: now + 86400000,
      revoked: false,
    });
    const prefs = {
      ...defaultPreferences,
      verification: false,
      notice: 0,
      weekly: Object.fromEntries(
        Array.from({ length: 7 }, (_, i) => [
          String(i),
          { enabled: true, start: "00:00", end: "23:30" },
        ]),
      ),
    };
    let workspace, other, staff, service, appointment, staffCommand;
    const call = (input, index = 0) =>
      executeResourceCommand(runtime, workspace.id, identity(index), input, now);
    const serviceDraft = (staffIds) => ({
      name: "Follow-up",
      description: "Synthetic service",
      duration: 30,
      buffer: 15,
      price: 40,
      location: "In person",
      capacity: 1,
      enabled: true,
      staffIds,
    });
    try {
      for (const user of users)
        await owner.query(
          'INSERT INTO "user" (id,name,email,"emailVerified") VALUES ($1,$2,$3,true)',
          [user, "Synthetic resource user", `${user}@example.test`],
        );
      const setup = {
        name: "Resource business",
        slug: `resources-${randomUUID()}`,
        staffName: "Alex",
        timezone: "UTC",
        preferences: prefs,
        service: { name: "Consultation", duration: 30, buffer: 0, price: 20 },
      };
      workspace = await createWorkspace(runtime, users[0], setup);
      other = await createWorkspace(runtime, users[3], {
        ...setup,
        slug: `resources-${randomUUID()}`,
      });
      await owner.query(
        "INSERT INTO memberships (organization_id,user_id,role) VALUES ($1,$2,'manager'),($1,$3,'staff')",
        [workspace.id, users[1], users[2]],
      );
      await owner.query("UPDATE organizations SET published=true WHERE id=$1", [workspace.id]);
      await t.test(
        "manager creates staff and service with validated same-tenant assignments",
        async () => {
          staffCommand = {
            kind: "staff.save",
            operationId: randomUUID(),
            draft: {
              name: "Robin",
              role: "Specialist",
              color: "mint",
              active: true,
              daysOff: [],
              timeOff: [],
            },
          };
          staff = await call(staffCommand, 1);
          assert.equal(staff.version, 1);
          service = await call(
            { kind: "service.save", operationId: randomUUID(), draft: serviceDraft([staff.id]) },
            1,
          );
          assert.equal(service.version, 1);
          const [row] = (
            await owner.query(
              "SELECT configuration FROM services WHERE organization_id=$1 AND id=$2",
              [workspace.id, service.id],
            )
          ).rows;
          assert.deepEqual(row.configuration.staff, ["Robin"]);
          const reconfirmation = {
            enabled: true,
            reminder: 48,
            deadline: 4,
            grace: 20,
            autoRelease: false,
            manualReview: true,
            channels: ["Email"],
          };
          service = await call(
            {
              kind: "service.save",
              operationId: randomUUID(),
              serviceId: service.id,
              expectedVersion: service.version,
              draft: { ...serviceDraft([staff.id]), reconfirmation },
            },
            1,
          );
          const [configured] = (
            await owner.query(
              "SELECT configuration FROM services WHERE organization_id=$1 AND id=$2",
              [workspace.id, service.id],
            )
          ).rows;
          assert.deepEqual(configured.configuration.reconfirmation, reconfirmation);
          const publicBusiness = await readPublicBusiness(runtime, workspace.id);
          assert.deepEqual(
            publicBusiness.services.find((item) => item.id === service.id).reconfirmation,
            reconfirmation,
          );
          assert.throws(() =>
            validateResourceCommand({
              kind: "service.save",
              operationId: randomUUID(),
              serviceId: service.id,
              expectedVersion: service.version,
              draft: {
                ...serviceDraft([staff.id]),
                reconfirmation: { ...reconfirmation, deadline: 48 },
              },
            }),
          );
          const repeated = await call(staffCommand, 1);
          assert.equal(repeated.replayed, true);
          assert.equal(repeated.id, staff.id);
          await assert.rejects(
            call({
              kind: "service.save",
              operationId: randomUUID(),
              draft: serviceDraft([other.staffId]),
            }),
            (e) => e.code === "NOT_FOUND",
          );
          assert.throws(() =>
            validateResourceCommand({
              ...staffCommand,
              draft: { ...staffCommand.draft, color: ["mint"] },
            }),
          );
          assert.throws(() =>
            validateResourceCommand({
              kind: "service.save",
              operationId: randomUUID(),
              draft: { ...serviceDraft([staff.id]), location: ["In person"] },
            }),
          );
          assert.throws(() =>
            validateResourceCommand({
              kind: "service.save",
              operationId: randomUUID(),
              draft: { ...serviceDraft([staff.id]), capacity: 2 },
            }),
          );
        },
      );
      await t.test(
        "staff and outsiders cannot administer resources or forge references/roles",
        async () => {
          const change = {
            kind: "service.enabled",
            operationId: randomUUID(),
            serviceId: service.id,
            expectedVersion: service.version,
            enabled: false,
          };
          await assert.rejects(call(change, 2), (e) => e.name === "AccessDenied");
          await assert.rejects(call(change, 3), (e) => e.name === "AccessDenied");
          await assert.rejects(
            call({ ...change, serviceId: other.serviceId }),
            (e) => e.code === "NOT_FOUND",
          );
          assert.throws(() => validateResourceCommand({ ...change, role: "owner" }));
        },
      );
      await t.test(
        "service changes keep booked time, price and buffer; disabling excludes new booking",
        async () => {
          appointment = await executeAppointmentCommand(
            runtime,
            workspace.id,
            identity(0),
            {
              kind: "appointment.create",
              operationId: randomUUID(),
              serviceId: service.id,
              staffId: staff.id,
              date: tomorrow,
              time: "12:00",
              name: "Synthetic customer",
              email: "resource@example.test",
            },
            now,
          );
          const changed = await call({
            kind: "service.save",
            operationId: randomUUID(),
            serviceId: service.id,
            expectedVersion: service.version,
            draft: {
              ...serviceDraft([staff.id]),
              name: "Renamed follow-up",
              duration: 60,
              buffer: 0,
              price: 999,
            },
          });
          service = changed;
          assert.ok(changed.warnings.length > 0);
          const [booking] = (
            await owner.query(
              "SELECT service_snapshot,buffer_minutes,extract(epoch FROM (ends_at-starts_at))/60 AS duration,reconfirmation_policy_snapshot FROM appointments WHERE organization_id=$1 AND id=$2",
              [workspace.id, appointment.id],
            )
          ).rows;
          assert.equal(booking.service_snapshot.name, "Follow-up");
          assert.equal(booking.service_snapshot.price, 40);
          assert.equal(booking.buffer_minutes, 15);
          assert.equal(Number(booking.duration), 30);
          assert.equal(booking.reconfirmation_policy_snapshot.reminderHours, 48);
          assert.equal(booking.reconfirmation_policy_snapshot.deadlineHours, 4);
          service = await call({
            kind: "service.enabled",
            operationId: randomUUID(),
            serviceId: service.id,
            expectedVersion: service.version,
            enabled: false,
          });
          await assert.rejects(
            readPublicBusiness(runtime, workspace.id, {
              serviceId: service.id,
              staffId: staff.id,
              date: tomorrow,
            }),
            (e) => e.code === "NOT_FOUND",
          );
          service = await call({
            kind: "service.enabled",
            operationId: randomUUID(),
            serviceId: service.id,
            expectedVersion: service.version,
            enabled: true,
          });
        },
      );
      await t.test(
        "staff rename retains ID and atomically repairs legacy service assignments",
        async () => {
          staff = await call({
            kind: "staff.save",
            operationId: randomUUID(),
            staffId: staff.id,
            expectedVersion: staff.version,
            draft: { ...staffCommand.draft, name: "Robin Updated" },
          });
          const [stored] = (
            await owner.query(
              "SELECT configuration,version FROM services WHERE organization_id=$1 AND id=$2",
              [workspace.id, service.id],
            )
          ).rows;
          assert.deepEqual(stored.configuration.staff, ["Robin Updated"]);
          assert.ok(stored.version > service.version);
          service.version = stored.version;
          const availability = await readPublicBusiness(runtime, workspace.id, {
            serviceId: service.id,
            staffId: staff.id,
            date: tomorrow,
          });
          assert.ok(availability.slots.length > 0);
          assert.equal(
            (
              await owner.query(
                "SELECT staff_id FROM appointments WHERE organization_id=$1 AND id=$2",
                [workspace.id, appointment.id],
              )
            ).rows[0].staff_id,
            staff.id,
          );
        },
      );
      await t.test(
        "optimistic resource conflicts and nested-payload replay never overwrite newer settings",
        async () => {
          const attempts = [true, false].map((enabled) => ({
            kind: "service.enabled",
            operationId: randomUUID(),
            serviceId: service.id,
            expectedVersion: service.version,
            enabled,
          }));
          const results = await Promise.allSettled(attempts.map((input) => call(input)));
          assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
          assert.equal(
            results.filter((r) => r.status === "rejected" && r.reason.code === "VERSION_CONFLICT")
              .length,
            1,
          );
          service = results.find((r) => r.status === "fulfilled").value;
          // Property order is not a change of payload, even inside a validated draft.
          const reordered = {
            ...staffCommand,
            draft: Object.fromEntries(Object.entries(staffCommand.draft).reverse()),
          };
          assert.equal((await call(reordered, 1)).replayed, true);
          await assert.rejects(
            call(
              { ...staffCommand, draft: { ...staffCommand.draft, name: "Different request" } },
              1,
            ),
            (e) => e.code === "OPERATION_CONFLICT",
          );
        },
      );
      await t.test(
        "validated preferences save atomically, warn about future bookings, and preserve booking instants",
        async () => {
          const [before] = (
            await owner.query(
              "SELECT starts_at,ends_at FROM appointments WHERE organization_id=$1 AND id=$2",
              [workspace.id, appointment.id],
            )
          ).rows;
          let version = (
            await owner.query("SELECT version FROM organizations WHERE id=$1", [workspace.id])
          ).rows[0].version;
          const saved = await call({
            kind: "preferences.save",
            operationId: randomUUID(),
            expectedVersion: version,
            preferences: { ...prefs, timezone: "Africa/Algiers", holidays: [tomorrow] },
          });
          assert.equal(saved.version, version + 1);
          assert.ok(saved.warnings.length > 0);
          assert.deepEqual(
            (
              await owner.query(
                "SELECT starts_at,ends_at FROM appointments WHERE organization_id=$1 AND id=$2",
                [workspace.id, appointment.id],
              )
            ).rows[0],
            before,
          );
          await assert.rejects(
            call({
              kind: "preferences.save",
              operationId: randomUUID(),
              expectedVersion: saved.version,
              preferences: { ...prefs, holidays: ["2027-02-30"] },
            }),
            (e) => e.code === "INVALID",
          );
          await assert.rejects(
            call({
              kind: "preferences.save",
              operationId: randomUUID(),
              expectedVersion: saved.version,
              preferences: { ...prefs, verification: true },
            }),
            (e) => e.code === "INTEGRATION_REQUIRED",
          );
        },
      );
      await t.test(
        "archive keeps appointments/history and retry receipt; configuration failure rolls back every write",
        async () => {
          staff = await call({
            kind: "staff.archive",
            operationId: randomUUID(),
            staffId: staff.id,
            expectedVersion: staff.version,
          });
          assert.ok(staff.warnings.length > 0);
          service = await call({
            kind: "service.archive",
            operationId: randomUUID(),
            serviceId: service.id,
            expectedVersion: service.version,
          });
          assert.equal(
            (
              await owner.query(
                "SELECT count(*)::int AS n FROM appointments WHERE organization_id=$1 AND id=$2",
                [workspace.id, appointment.id],
              )
            ).rows[0].n,
            1,
          );
          assert.ok(
            (
              await owner.query(
                "SELECT count(*)::int AS n FROM appointment_history WHERE organization_id=$1 AND appointment_id=$2",
                [workspace.id, appointment.id],
              )
            ).rows[0].n > 0,
          );
          const receipt = await readAppointmentCommandReceipt(
            runtime,
            workspace.id,
            identity(1),
            staffCommand.operationId,
          );
          assert.equal(receipt.found, true);
          assert.equal(receipt.result.id, staff.id);
          const version = (
            await owner.query("SELECT version FROM organizations WHERE id=$1", [workspace.id])
          ).rows[0].version;
          const operation = {
            kind: "business.save",
            operationId: randomUUID(),
            expectedVersion: version,
            name: "Must roll back",
            industry: "Synthetic",
          };
          const failing = {
            async connect() {
              const c = await runtime.connect();
              return {
                query(sql, values) {
                  if (/INSERT INTO outbox/.test(sql))
                    throw new Error("Controlled resource outbox failure");
                  return c.query(sql, values);
                },
                release(error) {
                  c.release(error);
                },
              };
            },
          };
          await assert.rejects(
            executeResourceCommand(failing, workspace.id, identity(0), operation, now),
            /Controlled resource outbox failure/,
          );
          assert.equal(
            (
              await owner.query("SELECT name,version FROM organizations WHERE id=$1", [
                workspace.id,
              ])
            ).rows[0].version,
            version,
          );
          assert.equal(
            (
              await owner.query(
                "SELECT count(*)::int AS n FROM operation_receipts WHERE organization_id=$1 AND operation_id=$2",
                [workspace.id, operation.operationId],
              )
            ).rows[0].n,
            0,
          );
          assert.equal((await call(operation)).version, version + 1);
        },
      );
    } finally {
      const tenants = [workspace?.id, other?.id].filter(Boolean);
      for (const table of [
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
        await owner.query(`DELETE FROM ${table} WHERE organization_id=ANY($1::uuid[])`, [tenants]);
      await owner.query("DELETE FROM organizations WHERE id=ANY($1::uuid[])", [tenants]);
      await owner.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [users]);
      await runtime.end();
      await owner.end();
    }
  },
);
