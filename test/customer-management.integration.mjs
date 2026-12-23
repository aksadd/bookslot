import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { Pool } from "pg";
import { migrateTestDatabase } from "../tools/migrate-test-database.mjs";
import { createWorkspace } from "../src/server/workspace.ts";
import { defaultPreferences } from "../src/lib/bookslot/seed.ts";
import { createPublicBooking } from "../src/server/booking.ts";
import {
  issueManagementLink,
  revokeManagementLink,
  exchangeManagementLink,
  readManagedAppointment,
  managedAvailability,
  changeManagedAppointment,
  ManagementUnavailable,
} from "../src/server/customer-management.ts";
import { inTenantTransaction } from "../src/server/transaction.ts";

test(
  "customer management: real restricted-role scoped capabilities and atomic booking changes",
  { skip: !process.env.DATABASE_TEST_MIGRATOR_URL && "Disposable DB roles required" },
  async (t) => {
    await migrateTestDatabase();
    const owner = new Pool({ connectionString: process.env.DATABASE_TEST_MIGRATOR_URL, max: 2 }),
      runtime = new Pool({ connectionString: process.env.DATABASE_TEST_URL, max: 4 });
    const users = [randomUUID(), randomUUID(), randomUUID()],
      now = Date.now(),
      date = new Date(now + 3 * 86400000).toISOString().slice(0, 10);
    const identity = (index) => ({
      userId: users[index],
      sessionId: "synthetic-" + index,
      expiresAt: now + 86400000,
      revoked: false,
    });
    let workspace, other, booking;
    const cap = (url) => new URLSearchParams(new URL(url).hash.slice(1)).get("cap");
    const issue = () =>
      issueManagementLink(
        runtime,
        workspace.id,
        identity(0),
        { appointmentId: booking.id, expectedVersion: 1 },
        "https://bookslot.example",
        now,
      );
    const unavailable = (error) => error instanceof ManagementUnavailable;
    try {
      for (const user of users)
        await owner.query(
          'INSERT INTO "user" (id,name,email,"emailVerified") VALUES ($1,$2,$3,true)',
          [user, "Synthetic management operator", user + "@example.test"],
        );
      const setup = {
        name: "Management fixture",
        slug: "management-" + randomUUID(),
        staffName: "Alex",
        timezone: "UTC",
        preferences: {
          ...defaultPreferences,
          verification: false,
          notice: 0,
          cancellation: 2,
          advance: 60,
          duplicateDetection: false,
          maxBookings: 100,
          weekly: Object.fromEntries(
            Array.from({ length: 7 }, (_, i) => [
              String(i),
              { enabled: true, start: "08:00", end: "18:00" },
            ]),
          ),
        },
        service: { name: "Consultation", duration: 30, buffer: 15, price: 20 },
      };
      workspace = await createWorkspace(runtime, users[0], setup);
      other = await createWorkspace(runtime, users[2], {
        ...setup,
        slug: "management-" + randomUUID(),
      });
      await owner.query("UPDATE organizations SET published=true WHERE id=$1", [workspace.id]);
      await owner.query(
        "INSERT INTO memberships (organization_id,user_id,role) VALUES ($1,$2,'viewer')",
        [workspace.id, users[1]],
      );
      const book = (time) =>
        createPublicBooking(
          runtime,
          workspace.id,
          {
            serviceId: workspace.serviceId,
            staffId: workspace.staffId,
            name: "Synthetic customer",
            email: "private@example.test",
            notes: "INTERNAL-NOTE-MARKER",
            date,
            time,
            idempotencyKey: randomUUID(),
          },
          now,
        );
      booking = await book("12:00");
      await book("13:00");
      await t.test(
        "issuing requires current tenant/role/version; URLs use canonical host and no raw secret is stored",
        async () => {
          await assert.rejects(
            issueManagementLink(
              runtime,
              workspace.id,
              identity(1),
              { appointmentId: booking.id, expectedVersion: 1 },
              "https://bookslot.example",
              now,
            ),
            /Access denied/,
          );
          await assert.rejects(
            issueManagementLink(
              runtime,
              workspace.id,
              identity(2),
              { appointmentId: booking.id, expectedVersion: 1 },
              "https://bookslot.example",
              now,
            ),
            /Access denied/,
          );
          await assert.rejects(
            issueManagementLink(
              runtime,
              workspace.id,
              identity(0),
              { appointmentId: booking.id, expectedVersion: 2 },
              "https://bookslot.example",
              now,
            ),
            (e) => e.code === "VERSION_CONFLICT",
          );
          await assert.rejects(
            issueManagementLink(
              runtime,
              workspace.id,
              identity(0),
              { appointmentId: booking.id, expectedVersion: 1 },
              "http://untrusted.example",
              now,
            ),
            /Trusted management origin/,
          );
          const link = await issue();
          assert.equal(new URL(link.url).origin, "https://bookslot.example");
          assert.equal(new URL(link.url).searchParams.get("business"), workspace.id);
          assert.equal(new URL(link.url).searchParams.has("cap"), false);
          assert.match(cap(link.url), /^[A-Za-z0-9_-]{43}$/);
          const record = (
            await inTenantTransaction(owner, workspace.id, (connection) =>
              connection.query(
                "SELECT token_digest FROM customer_management_links WHERE organization_id=$1 AND id=$2",
                [workspace.id, link.id],
              ),
            )
          ).rows[0];
          assert.match(record.token_digest, /^[a-f0-9]{64}$/);
          assert.ok(!JSON.stringify(record).includes(cap(link.url)));
        },
      );
      await t.test(
        "invalid, foreign, expired, revoked and replayed links cannot expose or claim appointments",
        async () => {
          const link = await issue();
          await assert.rejects(
            exchangeManagementLink(runtime, other.id, { capability: cap(link.url) }, now),
            unavailable,
          );
          await assert.rejects(
            exchangeManagementLink(
              runtime,
              workspace.id,
              { capability: randomBytes(32).toString("base64url") },
              now,
            ),
            unavailable,
          );
          await assert.rejects(
            exchangeManagementLink(
              runtime,
              workspace.id,
              { capability: cap(link.url) },
              now + 86400000,
            ),
            unavailable,
          );
          const clientSession = randomBytes(32).toString("base64url"),
            first = await exchangeManagementLink(
              runtime,
              workspace.id,
              { capability: cap(link.url), session: clientSession },
              now,
            );
          assert.deepEqual(
            await exchangeManagementLink(
              runtime,
              workspace.id,
              { capability: cap(link.url), session: clientSession },
              now,
            ),
            first,
          );
          await assert.rejects(
            exchangeManagementLink(runtime, workspace.id, { capability: cap(link.url) }, now),
            unavailable,
          );
          await assert.rejects(
            exchangeManagementLink(
              runtime,
              workspace.id,
              { capability: cap(link.url), session: randomBytes(32).toString("base64url") },
              now,
            ),
            unavailable,
          );
          const record = await readManagedAppointment(runtime, workspace.id, first.session, now);
          assert.equal(record.appointment.id, booking.id);
          assert.ok(!JSON.stringify(record).includes("private@example.test"));
          assert.ok(!JSON.stringify(record).includes("INTERNAL-NOTE-MARKER"));
          await assert.rejects(
            readManagedAppointment(runtime, workspace.id, first.session, now + 15 * 60000),
            unavailable,
          );
          await revokeManagementLink(runtime, workspace.id, identity(0), booking.id, now);
          await assert.rejects(
            readManagedAppointment(runtime, workspace.id, first.session, now),
            unavailable,
          );
        },
      );
      await t.test(
        "reschedule preserves old booking on collision or outbox failure; accepted change is exactly once",
        async () => {
          const link = await issue(),
            session = (
              await exchangeManagementLink(
                runtime,
                workspace.id,
                { capability: cap(link.url) },
                now,
              )
            ).session;
          const available = await managedAvailability(
            runtime,
            workspace.id,
            session,
            { month: date.slice(0, 7) },
            now,
          );
          assert.ok(available.days[date].some((slot) => slot.time === "14:00"));
          assert.ok(!available.days[date].some((slot) => slot.time === "13:00"));
          const command = {
            action: "reschedule",
            operationId: randomUUID(),
            expectedVersion: 1,
            date,
            time: "14:00",
          };
          await assert.rejects(
            changeManagedAppointment(
              runtime,
              workspace.id,
              session,
              { ...command, time: "13:00" },
              now,
            ),
            (e) => e.code === "RULE_REJECTED",
          );
          assert.equal(
            (
              await owner.query(
                "SELECT to_char(local_time,'HH24:MI') AS time,version FROM appointments WHERE organization_id=$1 AND id=$2",
                [workspace.id, booking.id],
              )
            ).rows[0].time,
            "12:00",
          );
          const failing = {
            async connect() {
              const c = await runtime.connect();
              return {
                query(sql, values) {
                  if (/INSERT INTO outbox/.test(sql))
                    throw Error("Controlled management outbox failure");
                  return c.query(sql, values);
                },
                release(error) {
                  c.release(error);
                },
              };
            },
          };
          await assert.rejects(
            changeManagedAppointment(failing, workspace.id, session, command, now),
            /Controlled management outbox failure/,
          );
          assert.equal(
            (await readManagedAppointment(runtime, workspace.id, session, now)).appointment.time,
            "12:00",
          );
          const responses = await Promise.all(
            Array.from({ length: 10 }, () =>
              changeManagedAppointment(runtime, workspace.id, session, command, now),
            ),
          );
          assert.equal(responses.filter((response) => !response.replayed).length, 1);
          assert.ok(
            responses.every(
              (response) =>
                response.version === 2 &&
                response.appointment.time === "14:00" &&
                response.oldAppointment.time === "12:00",
            ),
          );
          await assert.rejects(
            changeManagedAppointment(
              runtime,
              workspace.id,
              session,
              { ...command, time: "15:00" },
              now,
            ),
            (e) => e.code === "OPERATION_CONFLICT",
          );
          await assert.rejects(
            changeManagedAppointment(
              runtime,
              workspace.id,
              session,
              { ...command, operationId: randomUUID() },
              now,
            ),
            unavailable,
          );
          assert.equal(
            (
              await owner.query(
                "SELECT count(*)::int AS n FROM appointment_history WHERE organization_id=$1 AND appointment_id=$2 AND action='customer.reschedule'",
                [workspace.id, booking.id],
              )
            ).rows[0].n,
            1,
          );
        },
      );
      await t.test(
        "fresh scoped cancellation releases inventory; cutoff/status and foreign payload fields remain enforced",
        async () => {
          const link = await issueManagementLink(
              runtime,
              workspace.id,
              identity(0),
              { appointmentId: booking.id, expectedVersion: 2 },
              "https://bookslot.example",
              now,
            ),
            session = (
              await exchangeManagementLink(
                runtime,
                workspace.id,
                { capability: cap(link.url) },
                now,
              )
            ).session;
          await assert.rejects(
            changeManagedAppointment(
              runtime,
              workspace.id,
              session,
              {
                action: "cancel",
                operationId: randomUUID(),
                expectedVersion: 2,
                appointmentId: randomUUID(),
              },
              now,
            ),
            (e) => e.code === "INVALID",
          );
          const result = await changeManagedAppointment(
            runtime,
            workspace.id,
            session,
            { action: "cancel", operationId: randomUUID(), expectedVersion: 2 },
            now,
          );
          assert.equal(result.status, "Cancelled");
          assert.equal(result.version, 3);
          await book("14:00");
          await assert.rejects(
            issueManagementLink(
              runtime,
              workspace.id,
              identity(0),
              { appointmentId: booking.id, expectedVersion: 3 },
              "https://bookslot.example",
              now,
            ),
            (e) => e.code === "RULE_REJECTED",
          );
        },
      );
      await t.test(
        "new capability/session/receipt tables retain forced tenant RLS and restricted grants",
        async () => {
          for (const table of [
            "customer_management_links",
            "customer_management_sessions",
            "customer_management_receipts",
          ]) {
            assert.equal((await runtime.query(`SELECT * FROM ${table}`)).rows.length, 0);
            await inTenantTransaction(runtime, other.id, async (c) => {
              assert.equal(
                (await c.query(`SELECT * FROM ${table} WHERE organization_id=$1`, [workspace.id]))
                  .rows.length,
                0,
              );
            });
            const policy = (
              await owner.query(
                "SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid=$1::regclass",
                [table],
              )
            ).rows[0];
            assert.equal(policy.relrowsecurity, true);
            assert.equal(policy.relforcerowsecurity, true);
            await assert.rejects(runtime.query(`TRUNCATE ${table}`), (e) => e.code === "42501");
            const sample = (
              await inTenantTransaction(owner, workspace.id, (connection) =>
                connection.query(`SELECT * FROM ${table} WHERE organization_id=$1 LIMIT 1`, [
                  workspace.id,
                ]),
              )
            ).rows[0];
            assert.ok(sample);
            const attempted = {
              ...sample,
              id: randomUUID(),
              operation_id: randomUUID(),
              token_digest: randomBytes(32).toString("hex"),
            };
            await assert.rejects(
              inTenantTransaction(runtime, other.id, (c) =>
                c.query(
                  `INSERT INTO ${table} SELECT (jsonb_populate_record(NULL::${table},$1::jsonb)).*`,
                  [JSON.stringify(attempted)],
                ),
              ),
              (e) => e.code === "42501",
            );
          }
          await assert.rejects(
            runtime.query("DELETE FROM customer_management_receipts"),
            (e) => e.code === "42501",
          );
        },
      );
    } finally {
      const tenants = [workspace?.id, other?.id].filter(Boolean);
      for (const tenant of tenants)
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
      await owner.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [users]);
      await runtime.end();
      await owner.end();
    }
  },
);
