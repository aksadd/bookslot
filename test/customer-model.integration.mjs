import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { mkdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { migrateTestDatabase } from "../tools/migrate-test-database.mjs";
import { createWorkspace } from "../src/server/workspace.ts";
import { defaultPreferences } from "../src/lib/bookslot/seed.ts";
import { createPublicBooking } from "../src/server/booking.ts";
import { readPublicBusiness } from "../src/server/public-business.ts";
import { inTenantTransaction } from "../src/server/transaction.ts";
import { workspaceSnapshot } from "../src/server/workspace-snapshot.ts";
import { loadDomainState } from "../src/server/domain-state.ts";
import { appointmentOverviewPage } from "../src/server/overview-queries.ts";
import { appointmentLens } from "../src/server/lens-queries.ts";
import { readPublicMonth } from "../src/server/public-business.ts";
import { executeAppointmentCommand } from "../src/server/appointment-commands.ts";
import { executeCustomerCommand } from "../src/server/customer-commands.ts";
import { customerDirectoryPage, customerHistoryPage } from "../src/server/customer-queries.ts";
import {
  appointmentDirectoryPage,
  appointmentDetailPage,
  appointmentCalendarPage,
} from "../src/server/appointment-queries.ts";
import { createApi } from "../src/server/api.ts";

test(
  "customers: stable identities, scoped history, Unicode, edits and 10k keyset paging on real PostgreSQL",
  { skip: !process.env.DATABASE_TEST_MIGRATOR_URL && "Disposable DB roles required" },
  async (t) => {
    await migrateTestDatabase();
    const owner = new Pool({ connectionString: process.env.DATABASE_TEST_MIGRATOR_URL, max: 2 }),
      runtime = new Pool({ connectionString: process.env.DATABASE_TEST_URL, max: 4 });
    const users = Array.from({ length: 4 }, () => randomUUID()),
      now = Date.now(),
      date = new Date(now + 86400000).toISOString().slice(0, 10);
    const identity = (index) => ({
      userId: users[index],
      sessionId: `synthetic-${index}`,
      expiresAt: now + 86400000,
      revoked: false,
    });
    let workspace, other, customer, booking, unrelatedCustomer;
    const publicCustomerIds = [];
    const change = (input, index = 0) =>
      executeCustomerCommand(runtime, workspace.id, identity(index), input, now);
    const base = {
      name: "Shared profile",
      email: "Shared@Example.test",
      phone: "+213 555 000 111",
      notes: "Private synthetic customer note",
    };
    try {
      for (const user of users)
        await owner.query(
          'INSERT INTO "user" (id,name,email,"emailVerified") VALUES ($1,$2,$3,true)',
          [user, "Synthetic customer operator", `${user}@example.test`],
        );
      const setup = {
        name: "Customer business",
        slug: `customers-${randomUUID()}`,
        staffName: "Alex",
        timezone: "UTC",
        preferences: {
          ...defaultPreferences,
          verification: false,
          notice: 0,
          duplicateDetection: false,
          maxBookings: 100,
          weekly: Object.fromEntries(
            Array.from({ length: 7 }, (_, i) => [
              String(i),
              { enabled: true, start: "00:00", end: "23:30" },
            ]),
          ),
        },
        service: { name: "Consultation", duration: 30, buffer: 0, price: 20 },
      };
      workspace = await createWorkspace(runtime, users[0], setup);
      other = await createWorkspace(runtime, users[3], {
        ...setup,
        slug: `customers-${randomUUID()}`,
      });
      await owner.query("UPDATE organizations SET published=true WHERE id=$1", [workspace.id]);
      await owner.query(
        "INSERT INTO memberships (organization_id,user_id,role,staff_id) VALUES ($1,$2,'staff',$4),($1,$3,'viewer',NULL)",
        [workspace.id, users[1], users[2], workspace.staffId],
      );
      await t.test(
        "unverified public contacts cannot merge existing profiles; single-character Unicode names persist",
        async () => {
          for (const [index, name] of ["李", "😀", "李"].entries())
            await createPublicBooking(
              runtime,
              workspace.id,
              {
                serviceId: workspace.serviceId,
                staffId: workspace.staffId,
                date,
                time: `${String(9 + index).padStart(2, "0")}:00`,
                name,
                email: "shared-public@example.test",
                phone: base.phone,
                idempotencyKey: randomUUID(),
              },
              now,
            );
          const records = (
            await owner.query(
              "SELECT a.customer_id,c.name FROM appointments a JOIN customers c ON c.organization_id=a.organization_id AND c.id=a.customer_id WHERE a.organization_id=$1 AND a.customer_email='shared-public@example.test' ORDER BY a.local_time",
              [workspace.id],
            )
          ).rows;
          assert.equal(new Set(records.map((row) => row.customer_id)).size, 3);
          assert.deepEqual(
            records.map((row) => row.name),
            ["李", "😀", "李"],
          );
          publicCustomerIds.push(...records.map((row) => row.customer_id));
          const create = { kind: "customer.create", operationId: randomUUID(), draft: base };
          customer = await change(create);
          const repeated = await Promise.all(Array.from({ length: 10 }, () => change(create)));
          assert.ok(repeated.every((result) => result.replayed && result.id === customer.id));
          assert.equal(
            (
              await owner.query(
                "SELECT count(*)::int AS n FROM customers WHERE organization_id=$1 AND id=$2",
                [workspace.id, customer.id],
              )
            ).rows[0].n,
            1,
          );
          const second = await change({
            kind: "customer.create",
            operationId: randomUUID(),
            draft: base,
          });
          assert.notEqual(second.id, customer.id);
          unrelatedCustomer = second.id;
        },
      );
      await t.test(
        "only deliberately selected customer IDs link bookings, with same-tenant and resource checks",
        async () => {
          booking = await executeAppointmentCommand(
            runtime,
            workspace.id,
            identity(0),
            {
              kind: "appointment.create",
              operationId: randomUUID(),
              customerId: customer.id,
              serviceId: workspace.serviceId,
              staffId: workspace.staffId,
              date,
              time: "12:00",
              name: base.name,
              email: base.email,
            },
            now,
          );
          assert.equal(
            (
              await owner.query(
                "SELECT customer_id,customer_phone FROM appointments WHERE organization_id=$1 AND id=$2",
                [workspace.id, booking.id],
              )
            ).rows[0].customer_id,
            customer.id,
          );
          const foreign = await executeCustomerCommand(
            runtime,
            other.id,
            identity(3),
            {
              kind: "customer.create",
              operationId: randomUUID(),
              draft: { ...base, email: "other-tenant@example.test" },
            },
            now,
          );
          await assert.rejects(
            executeAppointmentCommand(
              runtime,
              workspace.id,
              identity(0),
              {
                kind: "appointment.create",
                operationId: randomUUID(),
                customerId: foreign.id,
                serviceId: workspace.serviceId,
                staffId: workspace.staffId,
                date,
                time: "13:00",
                name: base.name,
                email: "other-tenant@example.test",
              },
              now,
            ),
            (e) => e.code === "NOT_FOUND",
          );
          await assert.rejects(
            executeAppointmentCommand(
              runtime,
              workspace.id,
              identity(0),
              {
                kind: "appointment.create",
                operationId: randomUUID(),
                customerId: customer.id,
                serviceId: workspace.serviceId,
                staffId: workspace.staffId,
                date,
                time: "13:00",
                name: "Wrong identity",
                email: base.email,
              },
              now,
            ),
            (e) => e.code === "RULE_REJECTED",
          );
        },
      );
      await t.test(
        "role/record scope protects private notes, search markers and direct history references",
        async () => {
          const staff = await customerDirectoryPage(runtime, workspace.id, identity(1), {});
          assert.deepEqual(
            new Set(staff.customers.map((record) => record.id)),
            new Set([...publicCustomerIds, customer.id]),
          );
          assert.ok(!staff.customers.some((record) => record.id === unrelatedCustomer));
          await assert.rejects(
            customerHistoryPage(runtime, workspace.id, identity(1), unrelatedCustomer, {}),
            (e) => e.code === "NOT_FOUND",
          );
          const viewer = await customerHistoryPage(
            runtime,
            workspace.id,
            identity(2),
            customer.id,
            {},
          );
          assert.equal(viewer.customer.notes, "");
          assert.equal(viewer.permissions.canManage, false);
          const staffHistory = await customerHistoryPage(
            runtime,
            workspace.id,
            identity(1),
            customer.id,
            {},
          );
          assert.equal(staffHistory.customer.notes, base.notes);
          await assert.rejects(
            change(
              {
                kind: "customer.update",
                operationId: randomUUID(),
                customerId: customer.id,
                expectedVersion: 1,
                draft: base,
              },
              1,
            ),
            (e) => e.name === "AccessDenied",
          );
          await assert.rejects(
            customerDirectoryPage(runtime, workspace.id, identity(3), {}),
            (e) => e.name === "AccessDenied",
          );
          await assert.rejects(
            customerHistoryPage(runtime, other.id, identity(3), customer.id, {}),
            (e) => e.code === "NOT_FOUND",
          );
        },
      );
      await t.test(
        "profile updates detect stale versions, reset changed-email verification, and preserve appointment contact snapshots",
        async () => {
          const before = (
            await owner.query(
              "SELECT customer_name,customer_email,customer_phone FROM appointments WHERE organization_id=$1 AND id=$2",
              [workspace.id, booking.id],
            )
          ).rows[0];
          await owner.query(
            "UPDATE customers SET verified_at=now() WHERE organization_id=$1 AND id=$2",
            [workspace.id, customer.id],
          );
          const attempts = ["Élodie 😀", "ليلى <b>text</b>"].map((name) => ({
            kind: "customer.update",
            operationId: randomUUID(),
            customerId: customer.id,
            expectedVersion: 1,
            draft: { ...base, name, email: "NEW@Example.test" },
          }));
          const results = await Promise.allSettled(attempts.map((input) => change(input)));
          assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
          assert.equal(
            results.filter(
              (result) => result.status === "rejected" && result.reason.code === "VERSION_CONFLICT",
            ).length,
            1,
          );
          customer = results.find((result) => result.status === "fulfilled").value;
          const [record] = (
            await owner.query(
              "SELECT name,email_normalized,verified_at FROM customers WHERE organization_id=$1 AND id=$2",
              [workspace.id, customer.id],
            )
          ).rows;
          assert.equal(record.email_normalized, "new@example.test");
          assert.equal(record.verified_at, null);
          assert.deepEqual(
            (
              await owner.query(
                "SELECT customer_name,customer_email,customer_phone FROM appointments WHERE organization_id=$1 AND id=$2",
                [workspace.id, booking.id],
              )
            ).rows[0],
            before,
          );
          assert.equal(
            (
              await customerDirectoryPage(runtime, workspace.id, identity(0), {
                q: "NEW@EXAMPLE.TEST",
              })
            ).customers[0].id,
            customer.id,
          );
        },
      );
      await t.test(
        "business timezone changes preserve instants and update authoritative availability/calendar presentation",
        async () => {
          const before = (
            await owner.query(
              "SELECT starts_at,ends_at,local_time FROM appointments WHERE organization_id=$1 AND id=$2",
              [workspace.id, booking.id],
            )
          ).rows[0];
          try {
            await owner.query("UPDATE organizations SET timezone='Europe/Paris' WHERE id=$1", [
              workspace.id,
            ]);
            const available = await readPublicBusiness(
              runtime,
              workspace.id,
              { serviceId: workspace.serviceId, staffId: workspace.staffId, date },
              now,
            );
            const offset = new Intl.DateTimeFormat("en-GB", {
              timeZone: "Europe/Paris",
              hour: "2-digit",
              minute: "2-digit",
              hour12: false,
            }).format(new Date(`${date}T09:00:00Z`));
            assert.ok(!available.slots.some((slot) => slot.time === offset));
            const snapshot = await inTenantTransaction(runtime, workspace.id, (connection) =>
              workspaceSnapshot(connection, workspace.id, date.slice(0, 7)),
            );
            const projected = snapshot.appointments.find(
              (appointment) => appointment.id === booking.id,
            );
            const projectedTime = new Intl.DateTimeFormat("en-GB", {
              timeZone: "Europe/Paris",
              hour: "2-digit",
              minute: "2-digit",
              hour12: false,
            }).format(before.starts_at);
            assert.equal(projected.time, projectedTime);
            assert.equal(projected.startsAt, before.starts_at.getTime());
            assert.deepEqual(
              (
                await owner.query(
                  "SELECT starts_at,ends_at,local_time FROM appointments WHERE organization_id=$1 AND id=$2",
                  [workspace.id, booking.id],
                )
              ).rows[0],
              before,
            );
          } finally {
            await owner.query("UPDATE organizations SET timezone='UTC' WHERE id=$1", [
              workspace.id,
            ]);
          }
        },
      );
      await t.test(
        "history cursor preserves equal microsecond timestamps without missing or duplicate rows",
        async () => {
          await owner.query(
            `INSERT INTO appointments (organization_id,id,staff_id,service_id,customer_id,customer_name,customer_email,starts_at,ends_at,busy_until,local_date,local_time,timezone,status,idempotency_key,request_hash)
        SELECT $1,gen_random_uuid(),$2,$3,$4,'History fixture','history@example.test',$5::timestamptz,$5::timestamptz+interval '30 minutes',$5::timestamptz+interval '30 minutes',$6::date,'15:00','UTC','Cancelled',gen_random_uuid(),'fixture' FROM generate_series(1,130)`,
            [
              workspace.id,
              workspace.staffId,
              workspace.serviceId,
              customer.id,
              `${date}T15:00:00.123456Z`,
              date,
            ],
          );
          const ids = [];
          let cursor;
          do {
            const page = await customerHistoryPage(
              runtime,
              workspace.id,
              identity(0),
              customer.id,
              { limit: 17, ...(cursor ? { cursor } : {}) },
            );
            ids.push(...page.appointments.map((record) => record.id));
            cursor = page.nextCursor;
          } while (cursor);
          assert.equal(ids.length, 131);
          assert.equal(new Set(ids).size, 131);
        },
      );
      await t.test(
        "1k then 10k synthetic profiles/bookings page deterministically; cursor cannot change tenant, actor or filter",
        async () => {
          const tag = `Load ${randomUUID()}`,
            latencies = [];
          let firstCursor;
          const seed = async (count) => {
            await owner.query(
              `INSERT INTO customers (organization_id,id,name,email,email_normalized,sort_name) SELECT $1,gen_random_uuid(),$2,$3||g||'@example.test',$3||g||'@example.test',lower($2) FROM generate_series(1,$4) g`,
              [workspace.id, tag, randomUUID(), count],
            );
            await owner.query(
              `INSERT INTO appointments (organization_id,id,staff_id,service_id,customer_id,customer_name,customer_email,starts_at,ends_at,busy_until,local_date,local_time,timezone,status,idempotency_key,request_hash)
          SELECT $1,gen_random_uuid(),$2,$3,c.id,c.name,c.email,$4::timestamptz,$4::timestamptz+interval '30 minutes',$4::timestamptz+interval '30 minutes',$5::date,'15:00','UTC','Cancelled',gen_random_uuid(),'fixture'
          FROM customers c WHERE c.organization_id=$1 AND c.name=$6 AND NOT EXISTS(SELECT 1 FROM appointments a WHERE a.organization_id=c.organization_id AND a.customer_id=c.id)`,
              [
                workspace.id,
                workspace.staffId,
                workspace.serviceId,
                `${date}T15:00:00Z`,
                date,
                tag,
              ],
            );
          };
          const retrieve = async (total) => {
            const seen = new Set();
            let cursor;
            do {
              const started = performance.now();
              const page = await customerDirectoryPage(runtime, workspace.id, identity(0), {
                q: tag,
                limit: 100,
                ...(cursor ? { cursor } : {}),
              });
              latencies.push(performance.now() - started);
              for (const record of page.customers) {
                assert.ok(!seen.has(record.id));
                seen.add(record.id);
                assert.equal(record.cancelled, 1);
              }
              cursor = page.nextCursor;
              if (!firstCursor) firstCursor = cursor;
            } while (cursor);
            assert.equal(seen.size, total);
          };
          await seed(1000);
          await retrieve(1000);
          await seed(9000);
          await retrieve(10000);
          const heapBefore = process.memoryUsage().heapUsed;
          const concurrent = await Promise.all(
            Array.from({ length: 20 }, async () => {
              const start = performance.now();
              const page = await customerDirectoryPage(runtime, workspace.id, identity(0), {
                q: tag,
                limit: 100,
              });
              assert.equal(page.customers.length, 100);
              return performance.now() - start;
            }),
          );
          const concurrentP95 = concurrent.sort((a, b) => a - b)[
            Math.floor(concurrent.length * 0.95)
          ];
          assert.ok(
            concurrentP95 < 500,
            `20 concurrent bounded domain reads exceeded provisional 500ms target: ${concurrentP95}ms`,
          );
          assert.ok(runtime.totalCount <= 4);
          assert.equal(runtime.waitingCount, 0);
          await assert.rejects(
            customerDirectoryPage(runtime, other.id, identity(3), { q: tag, cursor: firstCursor }),
            (e) => e.code === "INVALID",
          );
          await assert.rejects(
            customerDirectoryPage(runtime, workspace.id, identity(2), {
              q: tag,
              cursor: firstCursor,
            }),
            (e) => e.code === "INVALID",
          );
          await assert.rejects(
            customerDirectoryPage(runtime, workspace.id, identity(0), {
              q: "Different filter",
              cursor: firstCursor,
            }),
            (e) => e.code === "INVALID",
          );
          await assert.rejects(
            customerDirectoryPage(runtime, workspace.id, identity(0), { limit: 101 }),
            (e) => e.code === "INVALID",
          );
          const sorted = latencies.sort((a, b) => a - b),
            p95 = sorted[Math.floor(sorted.length * 0.95)];
          const plan = await owner.query(
            "EXPLAIN (ANALYZE,FORMAT JSON) SELECT id FROM customers WHERE organization_id=$1 AND archived_at IS NULL ORDER BY sort_name,id LIMIT 100",
            [workspace.id],
          );
          await mkdir("docs/evidence", { recursive: true });
          await writeFile(
            "docs/evidence/customer-load.json",
            JSON.stringify(
              {
                date: new Date().toISOString(),
                environment:
                  "isolated synthetic PostgreSQL; domain services, not deployed browser SLO",
                profiles: 10000,
                appointments: 10000,
                pageSize: 100,
                sequentialPages: latencies.length,
                sequentialP95Ms: p95,
                concurrentReads: 20,
                concurrentP95Ms: concurrentP95,
                poolConnections: runtime.totalCount,
                poolWaiting: runtime.waitingCount,
                heapBeforeConcurrentBytes: heapBefore,
                heapAfterConcurrentBytes: process.memoryUsage().heapUsed,
                explain: plan.rows[0]["QUERY PLAN"],
              },
              null,
              2,
            ) + "\n",
          );
          console.log(
            JSON.stringify({
              evidence: "customer.pagination.load",
              records: 10000,
              pageSize: 100,
              pages: latencies.length,
              p95Ms: Number(p95.toFixed(2)),
              queryExecutionMs: plan.rows[0]["QUERY PLAN"][0]["Execution Time"],
              planNode: plan.rows[0]["QUERY PLAN"][0].Plan["Node Type"],
            }),
          );
          assert.ok(
            p95 < 500,
            `Bounded local sequential read p95 ${p95}ms must meet provisional 500ms target; this is not concurrent-load SLO evidence`,
          );
        },
      );
      await t.test(
        "10k cancelled records do not block genuine availability or command context; target history remains editable",
        async () => {
          const context = await inTenantTransaction(runtime, workspace.id, (connection) =>
            loadDomainState(connection, workspace.id, date, booking.id),
          );
          const snapshot = await inTenantTransaction(runtime, workspace.id, (connection) =>
            workspaceSnapshot(connection, workspace.id, date.slice(0, 7)),
          );
          assert.equal(snapshot.appointments.length, 200);
          assert.equal(snapshot.appointmentCoverage.loaded, 200);
          assert.ok(snapshot.appointmentCoverage.total > 10000);
          assert.equal(snapshot.appointmentCoverage.complete, false);
          assert.ok(snapshot.appointments.every((record) => !("previewTotal" in record)));
          assert.ok(context.stored.some((record) => record.id === booking.id));
          assert.ok(context.stored.length < 100);
          assert.ok(
            context.stored.every(
              (record) =>
                record.id === booking.id || !["Cancelled", "No-show"].includes(record.status),
            ),
          );
          const day = await readPublicBusiness(
            runtime,
            workspace.id,
            { serviceId: workspace.serviceId, staffId: workspace.staffId, date },
            now,
          );
          const month = await readPublicMonth(
            runtime,
            workspace.id,
            { serviceId: workspace.serviceId, staffId: workspace.staffId, month: date.slice(0, 7) },
            now,
          );
          assert.deepEqual(
            month.days[date].map((slot) => ({ time: slot.time, staffId: slot.staffIds[0] })),
            day.slots,
          );
          assert.ok(
            day.slots.some((slot) => slot.time === "15:00"),
            "Cancelled history must not occupy its old slot",
          );
        },
      );
      await t.test(
        "calendar uses exact scoped aggregates and complete bounded pages beyond 10k history without leaking contacts",
        async () => {
          const query = { view: "Day", date, limit: 17 };
          await owner.query(
            `INSERT INTO appointments (organization_id,id,staff_id,service_id,customer_id,customer_name,customer_email,notes,starts_at,ends_at,busy_until,local_date,local_time,timezone,status,idempotency_key,request_hash)
            SELECT $1,gen_random_uuid(),$2,$3,$4,'Calendar fixture','private-calendar@example.test','PRIVATE CALENDAR NOTE',
              ($5::date::timestamp AT TIME ZONE 'UTC')+(g-1)*interval '1 minute',($5::date::timestamp AT TIME ZONE 'UTC')+g*interval '1 minute',($5::date::timestamp AT TIME ZONE 'UTC')+g*interval '1 minute',
              $5::date,'00:00'::time+(g-1)*interval '1 minute','UTC',CASE WHEN g=120 THEN 'Completed' ELSE 'Confirmed' END,gen_random_uuid(),'calendar-fixture' FROM generate_series(1,120) g`,
            [workspace.id, workspace.staffId, workspace.serviceId, customer.id, date],
          );
          try {
            const expected = (
              await owner.query(
                "SELECT count(*)::int AS n FROM appointments WHERE organization_id=$1 AND local_date=$2 AND status NOT IN ('Cancelled','No-show')",
                [workspace.id, date],
              )
            ).rows[0].n;
            assert.ok(expected >= 120);
            const seen = new Set();
            let cursor, first;
            do {
              const page = await appointmentCalendarPage(runtime, workspace.id, identity(0), {
                ...query,
                ...(cursor ? { cursor } : {}),
              });
              if (!first) first = page;
              assert.equal(page.total, expected);
              assert.equal(page.days.find((day) => day.date === date).count, expected);
              assert.ok(page.appointments.length <= 17);
              for (const record of page.appointments) {
                assert.ok(!seen.has(record.id));
                seen.add(record.id);
                for (const field of ["email", "phone", "notes", "customerId", "history"])
                  assert.ok(!(field in record));
              }
              assert.ok(!JSON.stringify(page).includes("PRIVATE CALENDAR NOTE"));
              cursor = page.nextCursor;
            } while (cursor);
            assert.equal(seen.size, expected);
            const overview = await appointmentOverviewPage(
              runtime,
              workspace.id,
              identity(0),
              { date },
              now,
            );
            assert.equal(overview.day.count, expected);
            const lens = await appointmentLens(runtime, workspace.id, identity(2), { date });
            assert.equal(lens.booked, overview.day.bookedMinutes);
            assert.equal(
              lens.hours.reduce((sum, hour) => sum + hour.busy, 0),
              lens.booked,
            );
            assert.equal(
              lens.staff.reduce((sum, member) => sum + member.booked, 0),
              lens.booked,
            );
            assert.ok(lens.gaps.length <= 4 && lens.gaps.every((gap) => gap.minutes >= 30));
            assert.ok(!JSON.stringify(lens).includes("private-calendar@example.test"));
            assert.ok(!JSON.stringify(lens).includes("PRIVATE CALENDAR NOTE"));
            await assert.rejects(
              appointmentLens(runtime, workspace.id, identity(1), { date, staffId: other.staffId }),
              (e) => e.name === "AccessDenied",
            );
            assert.equal(overview.appointments.length, 50);
            assert.equal(overview.week.find((day) => day.date === date).count, expected);
            assert.ok(overview.rest.length <= 5);
            const actualTotals = (
              await owner.query(
                "SELECT count(*) FILTER(WHERE status='Completed')::int AS attended,count(*) FILTER(WHERE status='No-show')::int AS missed FROM appointments WHERE organization_id=$1",
                [workspace.id],
              )
            ).rows[0];
            assert.equal(overview.attendance.attended, actualTotals.attended);
            assert.equal(overview.attendance.missed, actualTotals.missed);
            assert.ok(overview.attendance.attended >= 1);
            for (const record of [
              ...overview.appointments,
              ...overview.rest,
              ...[overview.current, overview.upcoming].filter(Boolean),
            ]) {
              for (const field of ["email", "phone", "notes", "customerId", "history"])
                assert.ok(!(field in record));
            }
            const staffOverview = await appointmentOverviewPage(
              runtime,
              workspace.id,
              identity(1),
              { date },
              now,
            );
            assert.equal(staffOverview.day.count, expected);
            await assert.rejects(
              appointmentOverviewPage(runtime, other.id, identity(0), { date }, now),
              (e) => e.name === "AccessDenied",
            );
            await assert.rejects(
              appointmentOverviewPage(
                runtime,
                workspace.id,
                identity(0),
                { date, limit: 999 },
                now,
              ),
              (e) => e.code === "INVALID",
            );
            const month = await appointmentCalendarPage(runtime, workspace.id, identity(2), {
              view: "Month",
              date,
            });
            assert.equal(month.days.find((day) => day.date === date).count, expected);
            assert.equal(month.appointments.filter((record) => record.date === date).length, 3);
            assert.ok(month.appointments.length <= 126);
            assert.equal(month.nextCursor, null);
            const statements = [];
            const measuredPool = {
              async connect() {
                const client = await runtime.connect();
                return {
                  async query(sql, values) {
                    if (/FROM appointments|JOIN appointments/i.test(sql))
                      statements.push({ sql, values });
                    return client.query(sql, values);
                  },
                  release(error) {
                    client.release(error);
                  },
                };
              },
            };
            const heapBefore = process.memoryUsage().heapUsed;
            const latency = [];
            const responses = [
              await appointmentCalendarPage(measuredPool, workspace.id, identity(0), query),
              await appointmentCalendarPage(measuredPool, workspace.id, identity(0), {
                view: "Month",
                date,
              }),
              await appointmentOverviewPage(measuredPool, workspace.id, identity(0), { date }, now),
              await appointmentLens(measuredPool, workspace.id, identity(0), { date }),
            ];
            await Promise.all(
              Array.from({ length: 20 }, async (_, index) => {
                const start = performance.now();
                if (index % 3 === 0)
                  await appointmentLens(runtime, workspace.id, identity(0), { date });
                else if (index % 3 === 1)
                  await appointmentOverviewPage(runtime, workspace.id, identity(0), { date }, now);
                else await appointmentCalendarPage(runtime, workspace.id, identity(0), query);
                latency.push(performance.now() - start);
              }),
            );
            const plans = await inTenantTransaction(
              runtime,
              workspace.id,
              async (connection) => {
                const result = [];
                for (const statement of statements) {
                  const plan = await connection.query(
                    "EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) " + statement.sql,
                    statement.values,
                  );
                  result.push({ sql: statement.sql, plan: plan.rows[0]["QUERY PLAN"] });
                }
                const queries = [
                  [
                    "status",
                    "SELECT id FROM appointments WHERE organization_id=$1 AND status='Confirmed' AND starts_at >= $2 ORDER BY starts_at,id LIMIT 100",
                    [workspace.id, new Date(`${date}T00:00:00Z`)],
                  ],
                  [
                    "pending jobs",
                    "SELECT id FROM outbox WHERE organization_id=$1 AND processed_at IS NULL ORDER BY created_at,id LIMIT 100",
                    [workspace.id],
                  ],
                  [
                    "last event",
                    "SELECT id FROM workspace_events WHERE organization_id=$1 ORDER BY occurred_at DESC,id DESC LIMIT 1",
                    [workspace.id],
                  ],
                ];
                for (const [name, sql, values] of queries) {
                  const plan = await connection.query(
                    "EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) " + sql,
                    values,
                  );
                  result.push({ name, sql, plan: plan.rows[0]["QUERY PLAN"] });
                }
                return result;
              },
              users[0],
            );
            const p95 = latency.sort((a, b) => a - b)[Math.floor(latency.length * 0.95)];
            assert.ok(
              p95 < 500,
              `20 concurrent scoped calendar/overview/lens reads p95 ${p95}ms exceeds provisional500ms`,
            );
            assert.ok(runtime.totalCount <= 4 && runtime.waitingCount === 0);
            assert.ok(
              responses.every((response) => Buffer.byteLength(JSON.stringify(response)) < 128000),
            );
            await mkdir("docs/evidence", { recursive: true });
            await writeFile(
              "docs/evidence/calendar-load.json",
              JSON.stringify(
                {
                  environment:
                    "Isolated synthetic PostgreSQL; restricted runtime; 10k cancelled +120active fixtures; 20concurrent clients/pool4; not production SLO",
                  recordedAt: new Date().toISOString(),
                  p95Ms: p95,
                  heapDeltaBytes: process.memoryUsage().heapUsed - heapBefore,
                  responseBytes: responses.map((response) =>
                    Buffer.byteLength(JSON.stringify(response)),
                  ),
                  plans,
                },
                null,
                2,
              ) + "\n",
            );
            const staffPage = await appointmentCalendarPage(
              runtime,
              workspace.id,
              identity(1),
              query,
            );
            assert.equal(staffPage.total, expected);
            await assert.rejects(
              appointmentCalendarPage(runtime, workspace.id, identity(1), {
                ...query,
                staffId: other.staffId,
              }),
              (e) => e.name === "AccessDenied",
            );
            await assert.rejects(
              appointmentCalendarPage(runtime, other.id, identity(0), query),
              (e) => e.name === "AccessDenied",
            );
            await assert.rejects(
              appointmentCalendarPage(runtime, workspace.id, identity(2), {
                ...query,
                cursor: first.nextCursor,
              }),
              (e) => e.code === "INVALID",
            );
            await assert.rejects(
              appointmentCalendarPage(runtime, workspace.id, identity(0), {
                ...query,
                view: "Week",
                cursor: first.nextCursor,
              }),
              (e) => e.code === "INVALID",
            );
            for (const invalid of [
              { ...query, date: "2026-02-30" },
              { ...query, limit: 101 },
              { ...query, customerId: customer.id },
              { view: "Month", date, cursor: first.nextCursor },
            ])
              await assert.rejects(
                appointmentCalendarPage(runtime, workspace.id, identity(0), invalid),
                (e) => e.code === "INVALID",
              );
            await owner.query(
              "UPDATE organizations SET timezone='America/Los_Angeles' WHERE id=$1",
              [workspace.id],
            );
            const projected = await appointmentCalendarPage(runtime, workspace.id, identity(0), {
              view: "Day",
              date: new Date(Date.parse(date) - 86400000).toISOString().slice(0, 10),
              limit: 100,
            });
            assert.ok(projected.appointments.length === 100 && projected.total === 120);
            assert.ok(
              projected.appointments.every(
                (record) => record.time >= "16:00" && record.startsAt >= Date.parse(date),
              ),
            );
            await assert.rejects(
              appointmentCalendarPage(runtime, workspace.id, identity(0), {
                ...query,
                cursor: first.nextCursor,
              }),
              (e) => e.code === "INVALID",
            );
            await owner.query("UPDATE organizations SET timezone='UTC' WHERE id=$1", [
              workspace.id,
            ]);
            await owner.query(
              "INSERT INTO workspace_events (id,organization_id,actor_user_id,action) VALUES ($1,$2,$3,'calendar.test')",
              [randomUUID(), workspace.id, users[0]],
            );
            await assert.rejects(
              appointmentCalendarPage(runtime, workspace.id, identity(0), {
                ...query,
                cursor: first.nextCursor,
              }),
              (e) => e.code === "VERSION_CONFLICT",
            );
          } finally {
            await owner.query("UPDATE organizations SET timezone='UTC' WHERE id=$1", [
              workspace.id,
            ]);
            await inTenantTransaction(owner, workspace.id, (connection) =>
              connection.query(
                "DELETE FROM appointments WHERE organization_id=$1 AND request_hash='calendar-fixture'",
                [workspace.id],
              ),
            );
          }
        },
      );
      await t.test(
        "Time Lens uses elapsed DST hours, immutable buffers and previous-day occupancy without leaking individual appointments",
        async () => {
          await owner.query("UPDATE organizations SET timezone='Europe/Paris' WHERE id=$1", [
            workspace.id,
          ]);
          const insert = async (start, duration, buffer) =>
            owner.query(
              `INSERT INTO appointments (organization_id,id,staff_id,service_id,customer_id,customer_name,customer_email,notes,starts_at,ends_at,busy_until,local_date,local_time,timezone,status,idempotency_key,request_hash,buffer_minutes)
            VALUES ($1,gen_random_uuid(),$2,$3,$4,'DST lens secret','private-lens@example.test','PRIVATE LENS NOTE',$5::timestamptz,$5::timestamptz+$6*interval '1 minute',$5::timestamptz+($6+$7)*interval '1 minute',($5::timestamptz AT TIME ZONE 'Europe/Paris')::date,($5::timestamptz AT TIME ZONE 'Europe/Paris')::time,'Europe/Paris','Confirmed',gen_random_uuid(),'lens-fixture',$7)`,
              [
                workspace.id,
                workspace.staffId,
                workspace.serviceId,
                customer.id,
                start,
                duration,
                buffer,
              ],
            );
          try {
            await insert("2026-10-25T00:30:00Z", 120, 30);
            await insert("2026-10-24T21:30:00Z", 60, 30);
            await insert("2026-03-29T00:30:00Z", 120, 30);
            const fall = await appointmentLens(runtime, workspace.id, identity(0), {
              date: "2026-10-25",
            });
            assert.equal(fall.booked, 150);
            assert.equal(fall.capacity, 1470);
            assert.equal(
              fall.hours.reduce((sum, hour) => sum + hour.busy, 0),
              150,
            );
            assert.equal(new Set(fall.hours.map((hour) => hour.label)).size, fall.hours.length);
            const repeated = fall.hours.filter((hour) => hour.label.startsWith("2 AM"));
            assert.equal(repeated.length, 2);
            assert.equal(
              repeated.reduce((sum, hour) => sum + hour.busy, 0),
              90,
            );
            assert.ok(
              repeated.some((hour) => hour.label.includes("GMT+2")) &&
                repeated.some((hour) => hour.label.includes("GMT+1")),
            );
            assert.equal(fall.gaps[0].start, "04:00");
            assert.equal(fall.gaps[0].minutes, 1170);
            assert.ok(fall.gaps.some((gap) => gap.start === "01:00" && gap.minutes === 90));
            const spring = await appointmentLens(runtime, workspace.id, identity(1), {
              date: "2026-03-29",
              staffId: workspace.staffId,
            });
            assert.equal(spring.booked, 120);
            assert.equal(spring.capacity, 1350);
            assert.equal(
              spring.hours.reduce((sum, hour) => sum + hour.busy, 0),
              120,
            );
            assert.ok(!spring.hours.some((hour) => hour.label.startsWith("2 AM")));
            assert.equal(spring.gaps[0].start, "05:00");
            assert.ok(
              spring.gaps.length <= 4 && spring.staff.length === 1 && spring.hours.length <= 25,
            );
            for (const lens of [fall, spring]) {
              assert.ok(!JSON.stringify(lens).includes("PRIVATE LENS NOTE"));
              assert.ok(!JSON.stringify(lens).includes("private-lens@example.test"));
              assert.ok(!("appointments" in lens));
            }
            await assert.rejects(
              appointmentLens(runtime, other.id, identity(0), { date }),
              (e) => e.name === "AccessDenied",
            );
            for (const invalid of [
              { date: "2026-02-30" },
              { date, notes: "unsupported" },
              { date, staffId: "bad" },
            ])
              await assert.rejects(
                appointmentLens(runtime, workspace.id, identity(0), invalid),
                (e) => e.code === "INVALID",
              );
          } finally {
            await owner.query("UPDATE organizations SET timezone='UTC' WHERE id=$1", [
              workspace.id,
            ]);
            await inTenantTransaction(owner, workspace.id, (connection) =>
              connection.query(
                "DELETE FROM appointments WHERE organization_id=$1 AND request_hash='lens-fixture'",
                [workspace.id],
              ),
            );
          }
        },
      );
      await t.test(
        "archive is idempotent and retains history; failed outbox write creates no orphan customer",
        async () => {
          const command = {
            kind: "customer.archive",
            operationId: randomUUID(),
            customerId: customer.id,
            expectedVersion: customer.version,
          };
          const archived = await change(command);
          assert.equal((await change(command)).replayed, true);
          assert.ok(archived.warnings[0].includes("not a data-erasure"));
          assert.ok(
            !(
              await customerDirectoryPage(runtime, workspace.id, identity(0), {
                q: "new@example.test",
              })
            ).customers.some((record) => record.id === customer.id),
          );
          assert.equal(
            (
              await customerHistoryPage(runtime, workspace.id, identity(0), customer.id, {
                limit: 100,
              })
            ).appointments.length,
            100,
          );
          const failing = {
            async connect() {
              const c = await runtime.connect();
              return {
                query(sql, values) {
                  if (/INSERT INTO outbox/.test(sql))
                    throw new Error("Controlled customer outbox failure");
                  return c.query(sql, values);
                },
                release(error) {
                  c.release(error);
                },
              };
            },
          };
          const count = (
            await owner.query("SELECT count(*)::int AS n FROM customers WHERE organization_id=$1", [
              workspace.id,
            ])
          ).rows[0].n;
          await assert.rejects(
            executeCustomerCommand(
              failing,
              workspace.id,
              identity(0),
              { kind: "customer.create", operationId: randomUUID(), draft: base },
              now,
            ),
            /Controlled customer outbox failure/,
          );
          assert.equal(
            (
              await owner.query(
                "SELECT count(*)::int AS n FROM customers WHERE organization_id=$1",
                [workspace.id],
              )
            ).rows[0].n,
            count,
          );
        },
      );
      await t.test(
        "appointment search and detail page all records with actor-bound cursors and current authorization",
        async () => {
          const found = new Set();
          let cursor;
          do {
            const page = await appointmentDirectoryPage(
              runtime,
              workspace.id,
              identity(0),
              { when: "all", limit: 100, ...(cursor ? { cursor } : {}) },
              now,
            );
            for (const record of page.appointments) {
              assert.ok(!found.has(record.id));
              found.add(record.id);
              assert.ok(record.startsAt > 0);
            }
            cursor = page.nextCursor;
          } while (cursor);
          const expected = (
            await owner.query(
              "SELECT count(*)::int AS n FROM appointments WHERE organization_id=$1",
              [workspace.id],
            )
          ).rows[0].n;
          assert.equal(found.size, expected);
          assert.ok(expected >= 10000);
          const first = await appointmentDirectoryPage(runtime, workspace.id, identity(0), {
            when: "all",
            limit: 1,
          });
          assert.ok(first.nextCursor);
          await assert.rejects(
            appointmentDirectoryPage(runtime, workspace.id, identity(2), {
              when: "all",
              limit: 1,
              cursor: first.nextCursor,
            }),
            (e) => e.code === "INVALID",
          );
          await assert.rejects(
            appointmentDirectoryPage(runtime, workspace.id, identity(0), {
              when: "past",
              cursor: first.nextCursor,
            }),
            (e) => e.code === "INVALID",
          );
          await assert.rejects(
            appointmentDirectoryPage(runtime, workspace.id, identity(0), { limit: 101 }),
            (e) => e.code === "INVALID",
          );
          const detail = await appointmentDetailPage(
            runtime,
            workspace.id,
            identity(0),
            booking.id,
            {},
          );
          assert.equal(detail.appointment.id, booking.id);
          assert.ok(detail.history.length);
          await owner.query(
            `INSERT INTO appointment_history (organization_id,id,appointment_id,actor,action,metadata,occurred_at) SELECT $1,gen_random_uuid(),$2,'business','appointment.notes','{"notes":"MUST NOT LEAK"}'::jsonb,'2026-12-01T00:00:00.123456Z'::timestamptz FROM generate_series(1,131)`,
            [workspace.id, booking.id],
          );
          const historyIds = new Set();
          let historyCursor;
          do {
            const page = await appointmentDetailPage(
              runtime,
              workspace.id,
              identity(2),
              booking.id,
              { limit: 17, ...(historyCursor ? { cursor: historyCursor } : {}) },
            );
            for (const event of page.history) {
              assert.ok(!historyIds.has(event.id));
              historyIds.add(event.id);
              assert.ok(!JSON.stringify(event).includes("MUST NOT LEAK"));
              assert.ok(event.text);
            }
            historyCursor = page.nextCursor;
          } while (historyCursor);
          assert.equal(historyIds.size, detail.history.length + 131);
          const viewer = await appointmentDetailPage(
            runtime,
            workspace.id,
            identity(2),
            booking.id,
            {},
          );
          assert.equal(viewer.appointment.notes, "");
          await assert.rejects(
            appointmentDetailPage(runtime, other.id, identity(3), booking.id, {}),
            (e) => e.code === "NOT_FOUND",
          );
          const foreignStaff = randomUUID();
          await owner.query(
            `INSERT INTO staff (id,organization_id,name,configuration) SELECT $1,organization_id,'Other resource',configuration FROM staff WHERE id=$2`,
            [foreignStaff, workspace.staffId],
          );
          await owner.query(
            "UPDATE memberships SET staff_id=$3 WHERE organization_id=$1 AND user_id=$2",
            [workspace.id, users[1], foreignStaff],
          );
          assert.equal(
            (await appointmentDirectoryPage(runtime, workspace.id, identity(1), { when: "all" }))
              .appointments.length,
            0,
          );
          await assert.rejects(
            appointmentDetailPage(runtime, workspace.id, identity(1), booking.id, {}),
            (e) => e.code === "NOT_FOUND",
          );
          const api = createApi(
            runtime,
            {
              handler: async () => Response.json({}),
              api: {
                getSession: async () => ({
                  user: { id: users[0], emailVerified: true },
                  session: { id: "synthetic", expiresAt: new Date(now + 86400000) },
                }),
              },
            },
            "http://localhost:3100",
          );
          const response = await api(
            new Request(`http://localhost:3100/api/workspace/${workspace.id}/appointments/search`, {
              method: "POST",
              headers: { origin: "http://localhost:3100", "content-type": "application/json" },
              body: JSON.stringify({ q: "Shared profile", when: "all", limit: 2 }),
            }),
          );
          assert.equal(response.status, 200);
          assert.equal(response.headers.get("cache-control"), "no-store, private");
          assert.equal((await response.json()).appointments.length, 1);
          const unauthorized = await api(
            new Request(`http://localhost:3100/api/workspace/${workspace.id}/appointments/search`, {
              method: "POST",
              headers: { origin: "https://untrusted.example", "content-type": "application/json" },
              body: "{}",
            }),
          );
          assert.equal(unauthorized.status, 403);
        },
      );
      await t.test(
        "workspace revision rejects stale pages, remains tenant scoped, and does not advance for receipt replay",
        async () => {
          const first = await customerDirectoryPage(runtime, workspace.id, identity(0), {
            limit: 1,
          });
          const appointmentFirst = await appointmentDirectoryPage(
            runtime,
            workspace.id,
            identity(0),
            { when: "all", limit: 1 },
          );
          const before = (
            await owner.query("SELECT event_revision,event_token FROM organizations WHERE id=$1", [
              workspace.id,
            ])
          ).rows[0];
          const command = {
            kind: "customer.create",
            operationId: randomUUID(),
            draft: { ...base, name: "Revision fixture" },
          };
          await executeCustomerCommand(runtime, other.id, identity(3), command, now);
          await customerDirectoryPage(runtime, workspace.id, identity(0), {
            limit: 1,
            cursor: first.nextCursor,
          });
          await change(command);
          const after = (
            await owner.query("SELECT event_revision,event_token FROM organizations WHERE id=$1", [
              workspace.id,
            ])
          ).rows[0];
          assert.equal(BigInt(after.event_revision), BigInt(before.event_revision) + 1n);
          assert.notEqual(before.event_token, after.event_token);
          await assert.rejects(
            customerDirectoryPage(runtime, workspace.id, identity(0), { cursor: first.nextCursor }),
            (e) => e.code === "VERSION_CONFLICT",
          );
          await assert.rejects(
            appointmentDirectoryPage(runtime, workspace.id, identity(0), {
              when: "all",
              cursor: appointmentFirst.nextCursor,
            }),
            (e) => e.code === "VERSION_CONFLICT",
          );
          assert.equal((await change(command)).replayed, true);
          assert.deepEqual(
            (
              await owner.query(
                "SELECT event_revision,event_token FROM organizations WHERE id=$1",
                [workspace.id],
              )
            ).rows[0],
            after,
          );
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
