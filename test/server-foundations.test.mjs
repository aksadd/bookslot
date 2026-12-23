import { test } from "node:test";
import assert from "node:assert/strict";
import {
  requireWorkspacePermission,
  requirePlatformPermission,
} from "../src/server/authorization.ts";
import { inTenantTransaction } from "../src/server/transaction.ts";
import { wallTimeInstants, requireUnambiguousInstant } from "../src/lib/bookslot/instants.ts";
import { slotsFor } from "../src/lib/bookslot/scheduling.ts";
import { zoned } from "../src/lib/bookslot/time.ts";
import { applyMigrations } from "../src/server/migrations.ts";
import { createApi } from "../src/server/api.ts";
import { validatePublicBooking } from "../src/server/booking.ts";
import { validateWorkspaceSetup, createWorkspace } from "../src/server/workspace.ts";
import { defaultPreferences } from "../src/lib/bookslot/seed.ts";
import { publicPreferences } from "../src/server/public-business.ts";
import { sqlStatements } from "../src/server/sql-statements.ts";
import { toICS } from "../src/lib/bookslot/ics.ts";
import {
  validateManagementChange,
  exchangeManagementLink,
  ManagementUnavailable,
} from "../src/server/customer-management.ts";

test("customer management rejects identity/resource injection, malformed dates and non-capability exchange before DB access", async () => {
  const valid = {
    action: "cancel",
    operationId: "11111111-1111-4111-8111-111111111111",
    expectedVersion: 1,
  };
  validateManagementChange(valid);
  for (const input of [
    { ...valid, appointmentId: "another-appointment" },
    { ...valid, organizationId: "other" },
    { ...valid, action: "verify" },
    { ...valid, expectedVersion: 0 },
    { ...valid, action: "reschedule", date: "2026-02-30", time: "12:00" },
    { ...valid, action: "reschedule", date: "2026-12-30", time: "24:00" },
  ])
    assert.throws(
      () => validateManagementChange(input),
      (e) => e.code === "INVALID",
    );
  const pool = {
    connect() {
      assert.fail("Malformed capability must never acquire DB connection");
    },
  };
  await assert.rejects(
    exchangeManagementLink(pool, "tenant", { capability: "short" }),
    (e) => e instanceof ManagementUnavailable,
  );
  await assert.rejects(
    exchangeManagementLink(pool, "tenant", {
      capability: "A".repeat(43),
      appointmentId: "another",
    }),
    (e) => e instanceof ManagementUnavailable,
  );
});

const identity = { userId: "alice", sessionId: "session", expiresAt: 2000, revoked: false };
const membership = { userId: "alice", organizationId: "a", role: "owner", active: true };
test("workspace creation checks canonical verification and rolls back before inserting tenant data", async () => {
  const statements = [];
  const pool = {
    async connect() {
      return {
        async query(sql) {
          statements.push(sql);
          assert.ok(!/INSERT INTO/.test(sql));
          return { rows: sql.includes("emailVerified") ? [{ verified: false }] : [] };
        },
        release() {},
      };
    },
  };
  await assert.rejects(
    createWorkspace(pool, "synthetic-unverified", {
      name: "Synthetic",
      slug: "synthetic",
      staffName: "Alex",
      timezone: "UTC",
      preferences: defaultPreferences,
      service: { name: "Consultation", duration: 30, buffer: 0, price: 0 },
    }),
    /Verify your email/,
  );
  assert.ok(statements.includes("ROLLBACK"));
  assert.ok(!statements.includes("COMMIT"));
});
test("workspace checks reject other tenants, identities, expired sessions and insufficient roles", () => {
  assert.equal(
    requireWorkspacePermission(identity, membership, "a", "members:write", 1000).userId,
    "alice",
  );
  for (const [session, member, tenant] of [
    [null, membership, "a"],
    [identity, membership, "b"],
    [identity, { ...membership, userId: "bob" }, "a"],
    [{ ...identity, revoked: true }, membership, "a"],
    [{ ...identity, expiresAt: 1000 }, membership, "a"],
    [identity, { ...membership, role: "viewer" }, "a"],
    [identity, { ...membership, active: false }, "a"],
    [identity, { ...membership, role: "__proto__" }, "a"],
  ])
    assert.throws(
      () => requireWorkspacePermission(session, member, tenant, "members:write", 1000),
      /Access denied/,
    );
});
test("workspace role matrix is deny-by-default and never accepts client permission claims", () => {
  const rolePermissions = {
    owner: [
      "appointments:read",
      "appointments:write",
      "business:write",
      "members:invite",
      "members:write",
    ],
    manager: ["appointments:read", "appointments:write", "business:write", "members:invite"],
    staff: ["appointments:read", "appointments:write"],
    viewer: ["appointments:read"],
  };
  const allPermissions = [
    "appointments:read",
    "appointments:write",
    "business:write",
    "members:invite",
    "members:write",
  ];
  for (const [role, allowed] of Object.entries(rolePermissions)) {
    for (const permission of allPermissions) {
      const member = { ...membership, role };
      if (allowed.includes(permission))
        assert.equal(
          requireWorkspacePermission(identity, member, "a", permission, 1000).role,
          role,
          `${role} should have ${permission}`,
        );
      else
        assert.throws(
          () => requireWorkspacePermission(identity, member, "a", permission, 1000),
          /Access denied/,
          `${role} must not have ${permission}`,
        );
    }
  }
  assert.throws(
    () =>
      requireWorkspacePermission(
        identity,
        { ...membership, role: "viewer", permissions: ["*"] },
        "a",
        "members:write",
        1000,
      ),
    /Access denied/,
    "a client-supplied permissions field cannot expand a database role",
  );
  assert.throws(
    () =>
      requireWorkspacePermission(
        identity,
        { ...membership, role: "administrator" },
        "a",
        "business:write",
        1000,
      ),
    /Access denied/,
    "workspace administrator is not a role or platform grant",
  );
});
test("ownership never substitutes for platform grants or recent reauthentication", () => {
  assert.throws(() => requirePlatformPermission(identity, null, 1000, 1000));
  assert.throws(() =>
    requirePlatformPermission(identity, { userId: "alice", active: true }, 1001, 1000),
  );
  assert.equal(
    requirePlatformPermission(identity, { userId: "alice", active: true }, 999, 1000),
    "alice",
  );
});
test("transaction commits on the same connection and binds tenant as a parameter", async () => {
  const queries = [];
  let released = false;
  const connection = {
    query: async (...args) => {
      queries.push(args);
    },
    release: () => {
      released = true;
    },
  };
  assert.equal(
    await inTenantTransaction({ connect: async () => connection }, "a';drop", async (c) => {
      assert.equal(c, connection);
      return 42;
    }),
    42,
  );
  assert.equal(queries[0][0], "BEGIN");
  assert.deepEqual(queries[3][1], ["a';drop"]);
  assert.equal(queries.at(-1)[0], "COMMIT");
  assert.ok(released);
});
test("failed work rolls back; failed rollback discards connection and preserves original error", async () => {
  const failure = new Error("write failed");
  const queries = [];
  let discarded;
  const connection = {
    query: async (sql) => {
      queries.push(sql);
      if (sql === "ROLLBACK") throw new Error("lost connection");
    },
    release: (error) => {
      discarded = error;
    },
  };
  await assert.rejects(
    inTenantTransaction({ connect: async () => connection }, "a", async () => {
      throw failure;
    }),
    (error) => error === failure,
  );
  assert.equal(queries.at(-1), "ROLLBACK");
  assert.ok(discarded instanceof Error);
  assert.ok(!queries.includes("COMMIT"));
});
test("failed BEGIN discards connection without running tenant work", async () => {
  let discarded;
  let worked = false;
  const connection = {
    query: async () => {
      throw new Error("database unavailable");
    },
    release: (error) => {
      discarded = error;
    },
  };
  await assert.rejects(
    inTenantTransaction({ connect: async () => connection }, "a", async () => {
      worked = true;
    }),
  );
  assert.equal(worked, false);
  assert.ok(discarded instanceof Error);
});
test("uncertain commit is never automatically replayed", async () => {
  let workCount = 0;
  let discarded;
  const connection = {
    query: async (sql) => {
      if (sql === "COMMIT") throw new Error("connection lost");
    },
    release: (error) => {
      discarded = error;
    },
  };
  await assert.rejects(
    inTenantTransaction({ connect: async () => connection }, "a", async () => {
      workCount++;
    }),
  );
  assert.equal(workCount, 1);
  assert.ok(discarded instanceof Error);
});
test("timezone conversion rejects gaps and exposes both fold instants", () => {
  assert.deepEqual(wallTimeInstants("2026-03-29", "02:30", "Europe/Paris"), []);
  const fold = wallTimeInstants("2026-10-25", "02:30", "Europe/Paris");
  assert.equal(fold.length, 2);
  assert.equal(fold[1] - fold[0], 3_600_000);
  assert.throws(
    () => requireUnambiguousInstant("2026-10-25", "02:30", "Europe/Paris"),
    /Ambiguous/,
  );
  assert.equal(
    requireUnambiguousInstant("2026-06-10", "08:00", "Europe/Paris"),
    Date.UTC(2026, 5, 10, 6),
  );
  assert.equal(wallTimeInstants("2026-04-05", "01:45", "Australia/Lord_Howe").length, 2);
  assert.throws(() => wallTimeInstants("2026-02-30", "10:00", "Europe/Paris"), /Invalid/);
});

test("shared slot picker excludes nonexistent/repeated starts and measures notice in elapsed hours", () => {
  const service = { name: "Consultation", duration: 30, buffer: 0, capacity: 1 };
  const input = {
    appointments: [],
    services: [service],
    service,
    staffName: "",
    staff: [{ name: "Alex", active: true, daysOff: [], timeOff: [] }],
    prefs: {
      timezone: "Europe/Paris",
      advance: 30,
      notice: 2,
      slotStep: 30,
      holidays: [],
      weekly: { 0: { enabled: true, start: "01:00", end: "06:00" } },
    },
    date: "2026-03-29",
    now: zoned(Date.UTC(2026, 2, 29, 0, 30), "Europe/Paris"),
  };
  const times = slotsFor(input).map((slot) => slot.time);
  assert.ok(!times.includes("02:30"));
  assert.ok(!times.includes("03:30"));
  assert.ok(times.includes("04:30"));
  const repeated = slotsFor({
    ...input,
    date: "2026-10-25",
    now: zoned(Date.UTC(2026, 9, 24, 0), "Europe/Paris"),
  }).map((slot) => slot.time);
  assert.ok(!repeated.includes("02:00"));
  assert.ok(!repeated.includes("02:30"));
  assert.ok(repeated.includes("03:00"));
});

test("migration runner locks, records checksums and rolls back changed applied migrations", async () => {
  const queries = [];
  let released = false;
  const connection = {
    query: async (sql, values) => {
      queries.push([sql, values]);
      return {
        rows: sql.startsWith("SELECT name") ? [{ name: "001_core.sql", checksum: "changed" }] : [],
      };
    },
    release: () => {
      released = true;
    },
  };
  await assert.rejects(
    applyMigrations({ connect: async () => connection }, [
      { name: "001_core.sql", sql: "SELECT 1" },
    ]),
    /Applied migration changed/,
  );
  assert.ok(queries.some(([sql]) => sql.includes("pg_advisory_xact_lock")));
  assert.equal(queries.at(-1)[0], "ROLLBACK");
  assert.ok(released);
  assert.ok(!queries.some(([sql]) => sql === "SELECT 1"));
});
test("API rejects untrusted mutations and anonymous workspace access before database checkout", async () => {
  const pool = {
    connect: async () => {
      throw new Error("Database must not be used");
    },
  };
  const auth = { handler: async () => new Response(), api: { getSession: async () => null } };
  const api = createApi(pool, auth, "http://localhost:3100");
  const id = "11111111-1111-4111-8111-111111111111";
  assert.equal(
    (
      await api(
        new Request(`http://localhost:3100/api/public/${id}/appointments`, {
          method: "POST",
          headers: { origin: "http://evil.test" },
        }),
      )
    ).status,
    403,
  );
  assert.equal(
    (await api(new Request(`http://localhost:3100/api/workspace/${id}/appointments`))).status,
    401,
  );
  assert.equal(
    (
      await api(
        new Request(`http://localhost:3100/api/public/${id}/appointments`, {
          method: "POST",
          headers: { origin: "http://localhost:3100", "content-type": "application/json" },
          body: "{}",
        }),
      )
    ).status,
    400,
  );
});
test("public booking rejects invalid identity and dates before any transaction", () => {
  assert.throws(
    () => validatePublicBooking({}),
    (error) => error.code === "INVALID",
  );
  assert.throws(
    () => validatePublicBooking(null),
    (error) => error.code === "INVALID",
  );
});
test("workspace setup rejects invalid configuration instead of creating fixture data", () => {
  assert.throws(
    () => validateWorkspaceSetup(null),
    (error) => error.code === "INVALID",
  );
  assert.throws(
    () =>
      validateWorkspaceSetup({
        name: "Business",
        staffName: "Owner",
        slug: "business",
        timezone: "Invalid/Timezone",
      }),
    (error) => error.code === "INVALID",
  );
});
test("public configuration excludes restrictions, allowlists and operational secrets", () => {
  const result = publicPreferences(
    {
      allowed: ["private@example.test"],
      restricted: ["blocked@example.test"],
      webhookSecret: "secret",
      address: "Business address",
      verification: false,
    },
    "UTC",
  );
  assert.equal(result.address, "Business address");
  assert.ok(!("allowed" in result));
  assert.ok(!("restricted" in result));
  assert.ok(!("webhookSecret" in result));
});
test("publishing denies read-only memberships before updating the organization", async () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const queries = [];
  const connection = {
    query: async (sql) => {
      queries.push(sql);
      return {
        rows: sql.includes("FROM memberships")
          ? [{ userId: "alice", organizationId: id, role: "viewer", active: true }]
          : [],
      };
    },
    release: () => {},
  };
  const auth = {
    handler: async () => new Response(),
    api: {
      getSession: async () => ({
        user: { id: "alice", emailVerified: true },
        session: { id: "s", expiresAt: new Date(Date.now() + 60000) },
      }),
    },
  };
  const api = createApi({ connect: async () => connection }, auth, "http://localhost:3100");
  const response = await api(
    new Request(`http://localhost:3100/api/workspace/${id}/publish`, {
      method: "POST",
      headers: { origin: "http://localhost:3100", "content-type": "application/json" },
      body: JSON.stringify({
        kind: "business.publication",
        operationId: "22222222-2222-4222-8222-222222222222",
        expectedVersion: 1,
        expectedEventCursor: "33333333-3333-4333-8333-333333333333",
        published: true,
      }),
    }),
  );
  assert.equal(response.status, 403);
  assert.ok(!queries.some((sql) => sql.startsWith("UPDATE")));
  assert.equal(queries.at(-1), "ROLLBACK");
});
test("public availability rejects invalid identifiers without checking out a database connection", async () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const api = createApi(
    {
      connect: async () => {
        throw new Error("Unexpected connection");
      },
    },
    { handler: async () => new Response(), api: { getSession: async () => null } },
    "http://localhost:3100",
  );
  assert.equal(
    (await api(new Request(`http://localhost:3100/api/public/${id}/slots?serviceId=invalid`)))
      .status,
    400,
  );
});
test("migration statement parsing preserves SQL literals, nested comments and dollar bodies", () => {
  const statements =
    sqlStatements(`-- header\nCREATE TABLE "semi;colon" (value text DEFAULT 'a;''b');
/* outer /* inner ; */ comment */ DO $body$ BEGIN PERFORM ';'; END $body$;
SELECT E'a\\\';b'; -- trailing comment`);
  assert.equal(statements.length, 3);
  assert.equal(statements[0].line, 2);
  assert.match(statements[1].sql, /PERFORM ';'/);
  assert.equal(statements[2].label, "SELECT");
  assert.throws(() => sqlStatements("SELECT 'unclosed"), /Unterminated/);
});
test("migration SQL failures identify file, statement, line and SQLSTATE and roll back", async () => {
  const queries = [];
  const connection = {
    query: async (sql) => {
      queries.push(sql);
      if (sql.includes("SELECT name, checksum")) return { rows: [] };
      if (sql.includes("CREATE INDEX session_user ")) throw { code: "42601", position: "14" };
      return { rows: [] };
    },
    release: () => {},
  };
  await assert.rejects(
    applyMigrations({ connect: async () => connection }, [
      { name: "001_example.sql", sql: "SELECT 1;\nCREATE INDEX session_user ON session (id);" },
    ]),
    (error) => {
      assert.equal(error.migration, "001_example.sql");
      assert.equal(error.statement, 2);
      assert.equal(error.line, 2);
      assert.equal(error.sqlState, "42601");
      assert.match(error.message, /CREATE INDEX session_user/);
      return true;
    },
  );
  assert.equal(queries.at(-1), "ROLLBACK");
  assert.ok(!queries.includes("COMMIT"));
});
test("real calendar exports use persistent UUID identity and preserve demo exports", () => {
  const appointment = {
    id: 1,
    date: "2026-12-20",
    time: "10:00",
    duration: 30,
    service: "Consultation",
    staff: "Owner",
  };
  const reference = "11111111-1111-4111-8111-111111111111";
  const real = toICS(appointment, "Europe/Paris", "Business", "Office", new Date(0), reference);
  assert.ok(real.includes(`UID:${reference}@bookslot.me`));
  assert.ok(!real.includes("Demonstration"));
  assert.ok(!real.includes("//Demo//"));
  assert.ok(
    toICS(appointment, "Europe/Paris", "Business", "Office", new Date(0)).includes("Demonstration"),
  );
  const instant = Date.UTC(2027, 2, 28, 0, 30);
  const persisted = toICS(
    { ...appointment, startsAt: instant, duration: 120 },
    "Europe/Paris",
    "Business",
    "Office",
    new Date(0),
    reference,
  );
  assert.ok(persisted.includes("DTSTART:20270328T003000Z"));
  assert.ok(persisted.includes("DTEND:20270328T023000Z"));
  assert.ok(
    !persisted.includes("DTSTART;TZID="),
    "Stored instants must not be reinterpreted during DST or timezone changes",
  );
});
