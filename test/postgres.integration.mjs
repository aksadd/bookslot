import { syntheticAuthInbox, verifySyntheticAccount } from "./auth-inbox.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import { randomBytes, randomUUID } from "node:crypto";
import { applyMigrations } from "../src/server/migrations.ts";
import { createPublicBooking } from "../src/server/booking.ts";
import { readPublicBusiness } from "../src/server/public-business.ts";
import { createAuth } from "../src/server/auth.ts";
import { createApi } from "../src/server/api.ts";

const isolated = process.env.BOOKSLOT_DB_TEST_MODE === "isolated-schema";
const databaseURL =
  process.env.DATABASE_TEST_URL || (isolated ? process.env.DATABASE_URL : undefined);
test(
  "PostgreSQL: migrations, real sessions, concurrent bookings and tenant isolation",
  { skip: !databaseURL && "DATABASE_TEST_URL is not configured" },
  async () => {
    const url = new URL(databaseURL);
    assert.ok(
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
        (isolated || url.pathname.endsWith("_test")),
      "Use a dedicated localhost test database or explicit isolated-schema mode",
    );
    const { Pool } = createRequire(import.meta.url)("pg");
    const migratorURL = process.env.DATABASE_TEST_MIGRATOR_URL || databaseURL;
    const migrationTarget = new URL(migratorURL);
    assert.equal(
      migrationTarget.host,
      url.host,
      "Migration and runtime roles must target the same local server",
    );
    assert.equal(
      migrationTarget.pathname,
      url.pathname,
      "Migration and runtime roles must target the same disposable database",
    );
    const schema = `bookslot_test_${randomUUID().replaceAll("-", "")}`;
    const bootstrap = isolated ? new Pool({ connectionString: migratorURL, max: 1 }) : null;
    if (bootstrap) await bootstrap.query(`CREATE SCHEMA "${schema}"`);
    const pool = new Pool({
      connectionString: migratorURL,
      max: 4,
      ...(isolated ? { options: `-c search_path=${schema},public` } : {}),
    });
    const runtime = new Pool({
      connectionString: databaseURL,
      max: 4,
      ...(isolated ? { options: `-c search_path=${schema},public` } : {}),
    });
    let organizationId;
    const otherTenant = randomUUID();
    let userId;
    let otherUserId;
    let staffId;
    let serviceId;
    let migrated = false;
    try {
      const directory = new URL("../database/migrations/", import.meta.url);
      const names = (await fs.readdir(directory)).filter((name) => name.endsWith(".sql"));
      const migrations = await Promise.all(
        names.map(async (name) => ({
          name,
          sql: await fs.readFile(new URL(name, directory), "utf8"),
        })),
      );
      await applyMigrations(pool, migrations);
      if (process.env.DATABASE_TEST_MIGRATOR_URL) {
        const [role] = (
          await runtime.query(
            "SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user",
          )
        ).rows;
        assert.equal(role.rolsuper, false, "Runtime must not be superuser");
        assert.equal(role.rolbypassrls, false, "Runtime must obey RLS");
        const owned = await runtime.query(
          "SELECT count(*)::int AS n FROM pg_tables WHERE schemaname=current_schema() AND tableowner=current_user",
        );
        assert.equal(owned.rows[0].n, 0, "Runtime must not own application tables");
      }
      migrated = true;
      await assert.rejects(
        applyMigrations(pool, [
          ...migrations,
          {
            name: "999_invalid_test.sql",
            sql: '-- deliberately invalid test-only SQL\nCREATE INDEX session_user ON session ("userId");',
          },
        ]),
        (error) => {
          assert.equal(error.migration, "999_invalid_test.sql");
          assert.equal(error.statement, 1);
          assert.equal(error.line, 2);
          assert.equal(error.sqlState, "42601");
          return true;
        },
      );
      assert.equal(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM bookslot_migrations WHERE name='999_invalid_test.sql'",
          )
        ).rows[0].n,
        0,
      );
      const preferences = {
        verification: false,
        allowed: [],
        restricted: [],
        maxBookings: 5,
        duplicateDetection: true,
        advance: 30,
        notice: 0,
        slotStep: 30,
        holidays: [],
        weekly: Object.fromEntries(
          Array.from({ length: 7 }, (_, i) => [
            String(i),
            { enabled: true, start: "00:00", end: "23:30" },
          ]),
        ),
      };
      const origin = "http://localhost:3100";
      const inbox = syntheticAuthInbox();
      const auth = createAuth(runtime, {
        delivery: inbox,
        baseURL: origin,
        secret: randomBytes(48).toString("hex"),
      });
      const api = createApi(runtime, auth, origin);
      const email = `${randomUUID()}@example.test`;
      const password = randomBytes(24).toString("hex");
      const authRequest = (path, body, cookie) =>
        new Request(`${origin}/api/auth/${path}`, {
          method: "POST",
          headers: { origin, "content-type": "application/json", ...(cookie ? { cookie } : {}) },
          body: JSON.stringify(body),
        });
      const signUp = await auth.handler(
        authRequest("sign-up/email", { name: "Integration user", email, password }),
      );
      assert.equal(signUp.status, 200, "Real registration must succeed");
      const registered = await signUp.json();
      userId = registered.user.id;
      assert.equal(registered.token, null, "Unverified signup must not create a session");
      assert.equal(
        (await auth.handler(authRequest("sign-in/email", { email, password }))).status,
        403,
      );
      await verifySyntheticAccount(auth, inbox, email, origin);
      const signIn = async () => {
        const response = await auth.handler(authRequest("sign-in/email", { email, password }));
        assert.equal(response.status, 200);
        return response.headers
          .getSetCookie()
          .map((value) => value.split(";")[0])
          .join("; ");
      };
      const firstCookie = await signIn();
      const secondCookie = await signIn();
      assert.ok(
        firstCookie && secondCookie && firstCookie !== secondCookie,
        "Independent sessions must have separate cookies",
      );
      const setup = await api(
        new Request(`${origin}/api/workspaces`, {
          method: "POST",
          headers: { origin, cookie: firstCookie, "content-type": "application/json" },
          body: JSON.stringify({
            name: "Integration business",
            slug: `test-${randomUUID()}`,
            staffName: "Alex",
            timezone: "UTC",
            preferences,
            service: { name: "Consultation", duration: 30, buffer: 0, price: 20 },
          }),
        }),
      );
      assert.equal(setup.status, 201);
      ({ id: organizationId, staffId, serviceId } = await setup.json());
      assert.equal(
        (await api(new Request(`${origin}/api/public/${organizationId}/config`))).status,
        404,
        "Unpublished configuration must remain private",
      );
      const reviewed = (
        await (
          await api(new Request(`${origin}/api/workspaces`, { headers: { cookie: firstCookie } }))
        ).json()
      ).workspaces.find((workspace) => workspace.id === organizationId);
      const publish = await api(
        new Request(`${origin}/api/workspace/${organizationId}/publish`, {
          method: "POST",
          headers: { origin, cookie: firstCookie, "content-type": "application/json" },
          body: JSON.stringify({
            kind: "business.publication",
            operationId: randomUUID(),
            expectedVersion: reviewed.version,
            expectedEventCursor: reviewed.eventCursor,
            published: true,
          }),
        }),
      );
      assert.equal(publish.status, 200);
      await pool.query(
        "INSERT INTO organizations (id,slug,name,timezone,preferences,published) VALUES ($1,$2,$3,$4,$5,true)",
        [otherTenant, `test-${otherTenant}`, "Other business", "UTC", preferences],
      );
      const date = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
      const request = {
        serviceId,
        staffId,
        date,
        time: "12:00",
        name: "Customer One",
        email: "one@example.test",
        phone: "+33123456789",
        notes: "Integration note",
        idempotencyKey: randomUUID(),
      };
      const requests = [
        request,
        { ...request, email: "two@example.test", idempotencyKey: randomUUID() },
      ];
      const results = await Promise.allSettled(
        requests.map(async (input) => {
          const response = await api(
            new Request(`${origin}/api/public/${organizationId}/appointments`, {
              method: "POST",
              headers: { origin, "content-type": "application/json" },
              body: JSON.stringify(input),
            }),
          );
          const result = await response.json();
          if (!response.ok)
            throw Object.assign(new Error("Booking rejected"), {
              code: result.error,
              status: response.status,
            });
          return result;
        }),
      );
      assert.equal(
        results.filter((result) => result.status === "fulfilled").length,
        1,
        JSON.stringify(results.map((r) => r.reason?.code)),
      );
      const index = results.findIndex((result) => result.status === "fulfilled");
      const replay = await createPublicBooking(runtime, organizationId, requests[index]);
      assert.equal(replay.replayed, true);
      // Independent pool checkout retrieves the committed row, not in-process application state.
      const persisted = await pool.query(
        "SELECT id,customer_phone,notes FROM appointments WHERE organization_id=$1",
        [organizationId],
      );
      assert.equal(persisted.rowCount, 1);
      assert.equal(persisted.rows[0].id, replay.id);
      assert.equal(persisted.rows[0].customer_phone, request.phone);
      assert.equal(persisted.rows[0].notes, request.notes);
      const replayResponse = await api(
        new Request(`${origin}/api/public/${organizationId}/appointments`, {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: JSON.stringify(requests[index]),
        }),
      );
      assert.equal(replayResponse.status, 200);
      assert.equal((await replayResponse.json()).id, replay.id);
      const repeated = await Promise.all(
        Array.from({ length: 10 }, () =>
          createPublicBooking(runtime, organizationId, requests[index]),
        ),
      );
      assert.ok(
        repeated.every((result) => result.replayed && result.id === replay.id),
        "Ten concurrent retries must return the original booking",
      );
      for (const table of ["appointments", "appointment_history", "outbox", "customers"]) {
        assert.equal(
          (
            await pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE organization_id=$1`, [
              organizationId,
            ])
          ).rows[0].n,
          table === "outbox" ? 2 : 1,
          `${table} must contain one booking result plus the separately committed publication event`,
        );
      }
      const outboxKinds = (
        await pool.query(
          "SELECT kind,count(*)::int AS n FROM outbox WHERE organization_id=$1 GROUP BY kind ORDER BY kind",
          [organizationId],
        )
      ).rows;
      assert.equal(outboxKinds.length, 2);
      assert.ok(
        outboxKinds.some((row) => row.kind.startsWith("business.publication.v") && row.n === 1),
      );
      assert.ok(
        outboxKinds.some((row) => !row.kind.startsWith("business.publication.v") && row.n === 1),
      );
      const interrupted = {
        async connect() {
          const connection = await runtime.connect();
          return {
            query(sql, values) {
              if (/INSERT INTO outbox/.test(sql)) throw new Error("Controlled outbox failure");
              return connection.query(sql, values);
            },
            release(error) {
              connection.release(error);
            },
          };
        },
      };
      const failedKey = randomUUID();
      await assert.rejects(
        createPublicBooking(interrupted, organizationId, {
          ...request,
          time: "14:00",
          email: "rollback@example.test",
          idempotencyKey: failedKey,
        }),
        /Controlled outbox failure/,
      );
      assert.equal(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM appointments WHERE organization_id=$1 AND idempotency_key=$2",
            [organizationId, failedKey],
          )
        ).rows[0].n,
        0,
        "Outbox failure must roll back the appointment",
      );
      for (const table of ["appointment_history", "outbox", "customers"])
        assert.equal(
          (
            await pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE organization_id=$1`, [
              organizationId,
            ])
          ).rows[0].n,
          table === "outbox" ? 2 : 1,
          "Rollback must not leave history or job remnants",
        );
      const monthResponse = await api(
        new Request(
          `${origin}/api/public/${organizationId}/availability?serviceId=${serviceId}&month=${date.slice(0, 7)}`,
        ),
      );
      assert.equal(monthResponse.status, 200);
      const monthResult = await monthResponse.json();
      assert.ok(!monthResult.days[date].some((slot) => slot.time === "12:00"));
      const configResponse = await api(
        new Request(`${origin}/api/public/${organizationId}/config`),
      );
      assert.equal(configResponse.status, 200);
      const publicBody = await configResponse.text();
      assert.ok(
        !publicBody.includes("one@example.test") &&
          !publicBody.includes("two@example.test") &&
          !publicBody.includes("Integration note"),
      );
      const workspaceRequest = (cookie) =>
        new Request(`${origin}/api/workspace/${organizationId}/appointments`, {
          headers: { cookie },
        });
      const independentRead = await api(workspaceRequest(secondCookie));
      assert.equal(independentRead.status, 200);
      assert.equal((await independentRead.json()).appointments[0].id, replay.id);
      const snapshotResponse = await api(
        new Request(`${origin}/api/workspace/${organizationId}/snapshot`, {
          headers: { cookie: secondCookie },
        }),
      );
      assert.equal(snapshotResponse.status, 200);
      const snapshot = await snapshotResponse.json();
      assert.equal(snapshot.name, "Integration business");
      assert.equal(snapshot.appointments[0].id, replay.id);
      assert.equal(snapshot.appointments[0].history.length, 1);
      assert.equal(snapshot.appointments[0].notes, request.notes);
      const workspaces = await api(
        new Request(`${origin}/api/workspaces`, { headers: { cookie: secondCookie } }),
      );
      assert.equal(workspaces.status, 200);
      assert.deepEqual(
        (await workspaces.json()).workspaces.map((workspace) => workspace.id),
        [organizationId],
      );
      const outsiderEmail = `${randomUUID()}@example.test`;
      const outsider = await auth.handler(
        authRequest("sign-up/email", {
          name: "Other tenant user",
          email: outsiderEmail,
          password,
        }),
      );
      assert.equal(outsider.status, 200);
      otherUserId = (await outsider.json()).user.id;
      await verifySyntheticAccount(auth, inbox, outsiderEmail, origin);
      // Keep the production sign-in limiter enabled; let its shared endpoint window pass.
      await new Promise((resolve) => setTimeout(resolve, 11000));
      const outsiderSignIn = await auth.handler(
        authRequest("sign-in/email", { email: outsiderEmail, password }),
      );
      assert.equal(outsiderSignIn.status, 200);
      const outsiderCookie = outsiderSignIn.headers
        .getSetCookie()
        .map((value) => value.split(";")[0])
        .join("; ");
      assert.equal((await api(workspaceRequest(outsiderCookie))).status, 403);
      assert.equal(
        (
          await api(
            new Request(`${origin}/api/workspace/${organizationId}/snapshot`, {
              headers: { cookie: outsiderCookie },
            }),
          )
        ).status,
        403,
      );
      assert.equal((await auth.handler(authRequest("sign-out", {}, firstCookie))).status, 200);
      assert.equal((await api(workspaceRequest(firstCookie))).status, 401);
      assert.equal(
        (await api(workspaceRequest(secondCookie))).status,
        200,
        "Revoking one session must preserve the other session",
      );
      const availability = await readPublicBusiness(runtime, organizationId, {
        serviceId,
        staffId,
        date,
      });
      assert.ok(!availability.slots.some((slot) => slot.time === "12:00"));
      await assert.rejects(
        createPublicBooking(runtime, organizationId, {
          ...requests[index],
          name: "Different request",
        }),
        (error) => error.code === "CONFLICT",
      );
      await assert.rejects(
        pool.query(
          `INSERT INTO appointments
        (organization_id,id,staff_id,service_id,customer_id,customer_name,customer_email,starts_at,ends_at,busy_until,local_date,local_time,timezone,status,idempotency_key,request_hash)
      SELECT organization_id,$1,staff_id,service_id,customer_id,customer_name,customer_email,starts_at,ends_at,busy_until,local_date,local_time,timezone,status,$2,request_hash
      FROM appointments WHERE organization_id=$3 AND id=$4`,
          [randomUUID(), randomUUID(), organizationId, replay.id],
        ),
        (error) => error.code === "23P01",
      );
      await assert.rejects(
        createPublicBooking(runtime, otherTenant, {
          ...request,
          time: "13:00",
          idempotencyKey: randomUUID(),
        }),
        (error) => error.code === "NOT_FOUND",
      );
      const history = await pool.query(
        "SELECT count(*)::int AS n FROM appointment_history WHERE organization_id=$1",
        [organizationId],
      );
      assert.equal(history.rows[0].n, 1);
    } finally {
      // Only these test-owned identifiers are removed, in a dedicated test database.
      try {
        if (migrated) {
          for (const table of [
            "operation_receipts",
            "outbox",
            "appointment_history",
            "appointments",
            "customers",
            "services",
            "staff",
            "memberships",
            "workspace_events",
          ])
            await pool.query(`DELETE FROM ${table} WHERE organization_id = $1`, [organizationId]);
          await pool.query("DELETE FROM organizations WHERE id IN ($1,$2)", [
            organizationId,
            otherTenant,
          ]);
          await pool.query(
            "DELETE FROM verification WHERE identifier IN (SELECT 'email-verification-otp-'||email FROM \"user\" WHERE id=ANY($1::text[]))",
            [[userId, otherUserId].filter(Boolean)],
          );
          if (userId) await pool.query('DELETE FROM "user" WHERE id=$1', [userId]);
          if (otherUserId) await pool.query('DELETE FROM "user" WHERE id=$1', [otherUserId]);
        }
      } finally {
        await runtime.end();
        await pool.end();
        if (bootstrap) {
          try {
            assert.match(schema, /^bookslot_test_[a-f0-9]{32}$/);
            await bootstrap.query(`DROP SCHEMA "${schema}" CASCADE`);
          } finally {
            await bootstrap.end();
          }
        }
      }
    }
  },
);
