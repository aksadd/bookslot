import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrateTestDatabase } from "../tools/migrate-test-database.mjs";
import { createWorkspace } from "../src/server/workspace.ts";
import {
  executeAppointmentCommand,
  validateAppointmentCommand,
} from "../src/server/appointment-commands.ts";
import { defaultPreferences } from "../src/lib/bookslot/seed.ts";
import { createApi } from "../src/server/api.ts";

test(
  "appointment commands: restricted PostgreSQL lifecycle, permissions, versions, replay and rollback",
  { skip: !process.env.DATABASE_TEST_MIGRATOR_URL && "Dedicated disposable DB roles required" },
  async (t) => {
    await migrateTestDatabase();
    const owner = new Pool({ connectionString: process.env.DATABASE_TEST_MIGRATOR_URL, max: 2 });
    const runtime = new Pool({ connectionString: process.env.DATABASE_TEST_URL, max: 4 });
    const users = Array.from({ length: 4 }, () => randomUUID());
    const now = Date.now(),
      date = new Date(now).toISOString().slice(0, 10),
      tomorrow = new Date(now + 86400000).toISOString().slice(0, 10);
    const identity = (index) => ({
      userId: users[index],
      sessionId: `synthetic-${index}`,
      expiresAt: now + 7 * 86400000,
      revoked: false,
    });
    let workspace, other;
    let primary, firstCommand;
    const call = (command, index = 0, clock = now) =>
      executeAppointmentCommand(runtime, workspace.id, identity(index), command, clock);
    const command = (kind, fields = {}) => ({
      kind,
      appointmentId: primary.id,
      expectedVersion: primary.version,
      operationId: randomUUID(),
      ...fields,
    });
    try {
      for (const user of users)
        await owner.query(
          'INSERT INTO "user" (id,name,email,"emailVerified") VALUES ($1,$2,$3,true)',
          [user, "Synthetic command user", `${user}@example.test`],
        );
      const preferences = {
        ...defaultPreferences,
        verification: false,
        duplicateDetection: false,
        notice: 0,
        weekly: Object.fromEntries(
          Array.from({ length: 7 }, (_, i) => [
            String(i),
            { enabled: true, start: "00:00", end: "23:30" },
          ]),
        ),
      };
      workspace = await createWorkspace(runtime, users[0], {
        name: "Synthetic command business",
        slug: `commands-${randomUUID()}`,
        staffName: "Alex",
        timezone: "UTC",
        preferences,
        service: { name: "Consultation", duration: 30, buffer: 15, price: 20 },
      });
      other = await createWorkspace(runtime, users[3], {
        name: "Other synthetic business",
        slug: `commands-${randomUUID()}`,
        staffName: "Other",
        timezone: "UTC",
        preferences,
        service: { name: "Other service", duration: 30, buffer: 0, price: 10 },
      });
      await owner.query(
        "INSERT INTO memberships (organization_id,user_id,role) VALUES ($1,$2,'viewer'),($1,$3,'staff')",
        [workspace.id, users[1], users[2]],
      );

      await t.test(
        "manual creation uses real unpublished workspace and serializes competing sessions",
        async () => {
          const base = {
            kind: "appointment.create",
            serviceId: workspace.serviceId,
            staffId: workspace.staffId,
            date: tomorrow,
            time: "12:00",
            name: "Synthetic customer",
            email: "commands@example.test",
            notes: "",
          };
          const commands = [
            { ...base, operationId: randomUUID() },
            { ...base, operationId: randomUUID(), email: "other@example.test" },
          ];
          const results = await Promise.allSettled(commands.map((c) => call(c)));
          assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
          const index = results.findIndex((r) => r.status === "fulfilled");
          primary = results[index].value;
          firstCommand = commands[index];
          assert.equal(primary.version, 1);
          assert.equal(primary.status, "Confirmed");
          const [stored] = (
            await owner.query(
              "SELECT buffer_minutes,service_snapshot FROM appointments WHERE organization_id=$1 AND id=$2",
              [workspace.id, primary.id],
            )
          ).rows;
          assert.equal(stored.buffer_minutes, 15);
          assert.equal(stored.service_snapshot.price, 20);
          const replay = await Promise.all(Array.from({ length: 10 }, () => call(firstCommand)));
          assert.ok(replay.every((r) => r.id === primary.id && r.version === 1 && r.replayed));
          for (const table of [
            "appointments",
            "customers",
            "appointment_history",
            "workspace_events",
            "operation_receipts",
          ])
            assert.equal(
              (
                await owner.query(
                  `SELECT count(*)::int AS n FROM ${table} WHERE organization_id=$1`,
                  [workspace.id],
                )
              ).rows[0].n,
              1,
              table,
            );
          const scheduled = await owner.query(
            "SELECT kind FROM outbox WHERE organization_id=$1 AND aggregate_id=$2 ORDER BY kind",
            [workspace.id, primary.id],
          );
          assert.deepEqual(
            scheduled.rows.map((row) => row.kind),
            ["appointment.create.v1", "appointment.reconfirmation.reminder.v1"],
          );
          await assert.rejects(
            call({ ...firstCommand, name: "Different payload" }),
            (e) => e.code === "OPERATION_CONFLICT",
          );
        },
      );
      await t.test(
        "strict validation and current tenant/resource roles prevent unauthorized changes",
        async () => {
          for (const input of [
            null,
            {},
            { ...command("appointment.notes", { notes: "x" }), role: "owner" },
            command("appointment.status", { status: ["Cancelled"] }),
            command("appointment.notes", { notes: "x".repeat(4001) }),
            command("appointment.reschedule", { date: "2027-02-30", time: "10:00" }),
          ])
            assert.throws(() => validateAppointmentCommand(input));
          await assert.rejects(
            call(command("appointment.notes", { notes: "Viewer write" }), 1),
            (e) => e.name === "AccessDenied",
          );
          await assert.rejects(
            call(command("appointment.notes", { notes: "Other tenant" }), 3),
            (e) => e.name === "AccessDenied",
          );
          await assert.rejects(
            call(command("appointment.notes", { notes: "Unassigned staff" }), 2),
            (e) => e.name === "AccessDenied",
          );
          await owner.query(
            "UPDATE memberships SET staff_id=$3 WHERE organization_id=$1 AND user_id=$2",
            [workspace.id, users[2], workspace.staffId],
          );
          primary = await call(command("appointment.notes", { notes: "Assigned staff note" }), 2);
          const wrong = {
            ...command("appointment.notes", { notes: "Wrong record" }),
            appointmentId: randomUUID(),
          };
          await assert.rejects(call(wrong), (e) => e.code === "NOT_FOUND");
          assert.equal(
            (
              await owner.query(
                "SELECT notes FROM appointments WHERE organization_id=$1 AND id=$2",
                [workspace.id, primary.id],
              )
            ).rows[0].notes,
            "Assigned staff note",
          );
        },
      );
      await t.test(
        "two devices cannot overwrite the same version and API returns scoped conflict details",
        async () => {
          const attempts = [
            command("appointment.notes", { notes: "First device" }),
            command("appointment.notes", { notes: "Second device" }),
          ];
          const results = await Promise.allSettled(attempts.map((c) => call(c)));
          assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
          assert.equal(
            results.filter((r) => r.status === "rejected" && r.reason.code === "VERSION_CONFLICT")
              .length,
            1,
          );
          primary = results.find((r) => r.status === "fulfilled").value;
          const auth = {
            handler: async () => new Response(null, { status: 404 }),
            api: {
              getSession: async () => ({
                user: { id: users[0], emailVerified: true },
                session: { id: "synthetic", expiresAt: new Date(now + 86400000) },
              }),
            },
          };
          const api = createApi(runtime, auth, "http://localhost:3100");
          const response = await api(
            new Request(`http://localhost:3100/api/workspace/${workspace.id}/commands`, {
              method: "POST",
              headers: { origin: "http://localhost:3100", "content-type": "application/json" },
              body: JSON.stringify(attempts[0]),
            }),
          );
          // If the first attempt won, use a fresh operation ID with its stale version.
          const conflict =
            response.status === 409
              ? response
              : await api(
                  new Request(`http://localhost:3100/api/workspace/${workspace.id}/commands`, {
                    method: "POST",
                    headers: {
                      origin: "http://localhost:3100",
                      "content-type": "application/json",
                    },
                    body: JSON.stringify({ ...attempts[0], operationId: randomUUID() }),
                  }),
                );
          assert.equal(conflict.status, 409);
          assert.equal((await conflict.json()).currentVersion, primary.version);
        },
      );
      await t.test(
        "failed reschedule preserves old booking and successful reschedule preserves booked defaults",
        async () => {
          await call({
            kind: "appointment.create",
            operationId: randomUUID(),
            serviceId: workspace.serviceId,
            staffId: workspace.staffId,
            date: tomorrow,
            time: "14:00",
            name: "Blocker customer",
            email: "blocker@example.test",
          });
          await assert.rejects(
            call(command("appointment.reschedule", { date: tomorrow, time: "14:00" })),
            (e) => e.code === "RULE_REJECTED",
          );
          assert.equal(
            (
              await owner.query(
                "SELECT local_time::text AS time,version FROM appointments WHERE organization_id=$1 AND id=$2",
                [workspace.id, primary.id],
              )
            ).rows[0].time,
            "12:00:00",
          );
          await owner.query(
            "UPDATE services SET duration=60,buffer=0,configuration=jsonb_set(configuration,'{price}','999') WHERE organization_id=$1 AND id=$2",
            [workspace.id, workspace.serviceId],
          );
          primary = await call(
            command("appointment.reschedule", { date: tomorrow, time: "13:00" }),
          );
          const [stored] = (
            await owner.query(
              "SELECT extract(epoch FROM (ends_at-starts_at))/60 AS duration,buffer_minutes,service_snapshot FROM appointments WHERE organization_id=$1 AND id=$2",
              [workspace.id, primary.id],
            )
          ).rows;
          assert.equal(Number(stored.duration), 30);
          assert.equal(stored.buffer_minutes, 15);
          assert.equal(stored.service_snapshot.price, 20);
          // A modified service must not remove the buffer already booked on the blocker.
          await assert.rejects(
            call({
              kind: "appointment.create",
              operationId: randomUUID(),
              serviceId: workspace.serviceId,
              staffId: workspace.staffId,
              date: tomorrow,
              time: "14:30",
              name: "Buffer conflict",
              email: "buffer@example.test",
            }),
            (e) => e.code === "RULE_REJECTED",
          );
        },
      );
      await t.test(
        "lifecycle enforces dates/transitions and preserves cancelled history",
        async () => {
          await assert.rejects(
            call(command("appointment.status", { status: "In progress" })),
            (e) => e.code === "RULE_REJECTED",
          );
          await assert.rejects(
            call(command("appointment.status", { status: "No-show" })),
            (e) => e.code === "RULE_REJECTED",
          );
          const atAppointment = Date.parse(`${tomorrow}T13:00:00Z`);
          primary = await call(
            command("appointment.status", { status: "In progress" }),
            0,
            atAppointment,
          );
          primary = await call(
            command("appointment.status", { status: "Completed" }),
            0,
            atAppointment + 1800000,
          );
          await assert.rejects(
            call(command("appointment.status", { status: "Cancelled" })),
            (e) => e.code === "RULE_REJECTED",
          );
          primary = await call(
            command("appointment.attendance", { status: "No-show" }),
            0,
            atAppointment + 1800000,
          );
          assert.equal(primary.status, "No-show");
          const second = (
            await owner.query(
              "SELECT id,version FROM appointments WHERE organization_id=$1 AND id<>$2",
              [workspace.id, primary.id],
            )
          ).rows[0];
          const cancelled = await call({
            kind: "appointment.status",
            operationId: randomUUID(),
            appointmentId: second.id,
            expectedVersion: second.version,
            status: "Cancelled",
            reason: "Synthetic cancellation",
          });
          assert.equal(cancelled.status, "Cancelled");
          assert.ok(
            (
              await owner.query(
                "SELECT count(*)::int AS n FROM appointment_history WHERE organization_id=$1 AND appointment_id=$2",
                [workspace.id, second.id],
              )
            ).rows[0].n >= 2,
          );
        },
      );
      await t.test(
        "outbox failure atomically rolls back notes, history, event and receipt",
        async () => {
          const failing = {
            async connect() {
              const c = await runtime.connect();
              return {
                query(sql, values) {
                  if (/INSERT INTO outbox/.test(sql))
                    throw new Error("Controlled command outbox failure");
                  return c.query(sql, values);
                },
                release(error) {
                  c.release(error);
                },
              };
            },
          };
          const before = (
            await owner.query(
              "SELECT notes,version FROM appointments WHERE organization_id=$1 AND id=$2",
              [workspace.id, primary.id],
            )
          ).rows[0];
          const input = command("appointment.notes", { notes: "Must roll back" });
          await assert.rejects(
            executeAppointmentCommand(failing, workspace.id, identity(0), input, now),
            /Controlled command outbox failure/,
          );
          assert.deepEqual(
            (
              await owner.query(
                "SELECT notes,version FROM appointments WHERE organization_id=$1 AND id=$2",
                [workspace.id, primary.id],
              )
            ).rows[0],
            before,
          );
          assert.equal(
            (
              await owner.query(
                "SELECT count(*)::int AS n FROM operation_receipts WHERE organization_id=$1 AND operation_id=$2",
                [workspace.id, input.operationId],
              )
            ).rows[0].n,
            0,
          );
          primary = await call(input);
          assert.equal(
            primary.version,
            before.version + 1,
            "Same operation can be retried after known rollback",
          );
        },
      );
      await t.test("operation receipt requires both tenant and actor context", async () => {
        assert.equal(
          (await runtime.query("SELECT count(*)::int AS n FROM operation_receipts")).rows[0].n,
          0,
        );
        const c = await runtime.connect();
        try {
          await c.query("BEGIN");
          await c.query(
            "SELECT set_config('bookslot.organization_id',$1,true),set_config('bookslot.user_id',$2,true)",
            [workspace.id, users[3]],
          );
          assert.equal(
            (await c.query("SELECT count(*)::int AS n FROM operation_receipts")).rows[0].n,
            0,
          );
          await c.query("ROLLBACK");
        } finally {
          c.release();
        }
      });
      await t.test(
        "staff snapshot and availability respect assigned resources; viewer notes stay private",
        async () => {
          const otherStaff = randomUUID();
          await owner.query(
            "INSERT INTO staff (organization_id,id,name,configuration) VALUES ($1,$2,'Taylor',$3)",
            [
              workspace.id,
              otherStaff,
              JSON.stringify({ role: "Staff", color: "mint", daysOff: [], timeOff: [] }),
            ],
          );
          await owner.query(
            "UPDATE services SET configuration=jsonb_set(configuration,'{staff}','[\"Alex\",\"Taylor\"]') WHERE organization_id=$1 AND id=$2",
            [workspace.id, workspace.serviceId],
          );
          await call({
            kind: "appointment.create",
            operationId: randomUUID(),
            serviceId: workspace.serviceId,
            staffId: otherStaff,
            date: tomorrow,
            time: "09:00",
            name: "Other resource customer",
            email: "resource-marker@example.test",
            notes: "Other resource private note",
          });
          for (const user of users)
            await owner.query(
              'INSERT INTO session(id,"userId",token,"expiresAt") VALUES($1,$2,$3,$4)',
              ["fixture-" + user, user, randomUUID(), new Date(now + 86400000)],
            );
          const apiFor = (index) =>
            createApi(
              runtime,
              {
                handler: async () => new Response(null, { status: 404 }),
                api: {
                  getSession: async () => ({
                    user: { id: users[index], emailVerified: true },
                    session: { id: "fixture-" + users[index], expiresAt: new Date(now + 86400000) },
                  }),
                },
              },
              "http://localhost:3100",
            );
          const staffApi = apiFor(2),
            viewerApi = apiFor(1);
          const url = `http://localhost:3100/api/workspace/${workspace.id}`;
          const snapshot = await staffApi(new Request(`${url}/snapshot`));
          assert.equal(snapshot.status, 200);
          const text = await snapshot.text();
          assert.ok(text.includes("Booked by staff"));
          assert.ok(!text.includes("Appointment appointment."));
          assert.ok(!text.includes("resource-marker@example.test"));
          assert.ok(!text.includes("Other resource private note"));
          const viewer = await (await viewerApi(new Request(`${url}/snapshot`))).json();
          assert.ok(viewer.appointments.every((a) => a.notes === ""));
          assert.equal(viewer.permissions.appointmentsWrite, false);
          const slots = await staffApi(
            new Request(
              `${url}/availability?serviceId=${workspace.serviceId}&staffId=${workspace.staffId}&month=${tomorrow.slice(0, 7)}`,
            ),
          );
          assert.equal(slots.status, 200);
          assert.ok((await slots.json()).days[tomorrow].length > 0);
          assert.equal(
            (
              await staffApi(
                new Request(
                  `${url}/availability?serviceId=${workspace.serviceId}&staffId=${otherStaff}&month=${tomorrow.slice(0, 7)}`,
                ),
              )
            ).status,
            403,
          );
          assert.equal(
            (
              await viewerApi(
                new Request(
                  `${url}/availability?serviceId=${workspace.serviceId}&month=${tomorrow.slice(0, 7)}`,
                ),
              )
            ).status,
            403,
          );
          const receiptRequest = (index) =>
            apiFor(index)(
              new Request(`${url}/operation-status`, {
                method: "POST",
                headers: { origin: "http://localhost:3100", "content-type": "application/json" },
                body: JSON.stringify({ operationId: firstCommand.operationId }),
              }),
            );
          assert.equal((await (await receiptRequest(0)).json()).found, true);
          assert.equal((await receiptRequest(3)).status, 403);
          await owner.query(
            "UPDATE memberships SET active=false WHERE organization_id=$1 AND user_id=$2",
            [workspace.id, users[2]],
          );
          assert.equal((await staffApi(new Request(`${url}/snapshot`))).status, 403);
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
