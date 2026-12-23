import { test } from "node:test";
import assert from "node:assert/strict";
import {
  RequestBudget,
  RequestRejected,
  readBoundedJson,
  validateEmailCredentials,
  sessionIsCurrent,
  secureResponse,
} from "../src/server/request-guard.ts";
import { createApi } from "../src/server/api.ts";
import { validatePublicBooking } from "../src/server/booking.ts";
import { validateWorkspaceSetup } from "../src/server/workspace.ts";
import { initialsOf } from "../src/lib/bookslot/time.ts";
import { sessionDevice } from "../src/server/session-management.ts";
const origin = "http://localhost:3100",
  id = "11111111-1111-4111-8111-111111111111",
  serviceId = "22222222-2222-4222-8222-222222222222",
  staffId = "33333333-3333-4333-8333-333333333333",
  key = "44444444-4444-4444-8444-444444444444";
test("management pages suppress referrers and reject anonymous staff issuance or malformed capabilities without DB access", async () => {
  const pool = {
    connect() {
      assert.fail("Unauthenticated or malformed management request reached database");
    },
  };
  const api = createApi(
    pool,
    { handler: async () => Response.json({}), api: { getSession: async () => null } },
    origin,
  );
  const request = (path, input) =>
    new Request(origin + path, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify(input),
    });
  const issued = await api(
    request(`/api/workspace/${id}/management-links/issue`, {
      appointmentId: key,
      expectedVersion: 1,
    }),
  );
  assert.equal(issued.status, 401);
  const exchange = await api(request(`/api/public/${id}/manage/exchange`, { capability: "short" }));
  assert.equal(exchange.status, 404);
  assert.equal((await exchange.json()).error, "MANAGEMENT_UNAVAILABLE");
  assert.equal(exchange.headers.get("referrer-policy"), "no-referrer");
  const read = await api(request(`/api/public/${id}/manage/read`, {}));
  assert.equal(read.status, 404);
  const page = secureResponse(
    new Response("private page"),
    new Request(origin + "/manage?business=" + id),
    true,
  );
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  assert.match(page.headers.get("cache-control"), /no-store/);
});
const valid = {
  serviceId,
  staffId,
  idempotencyKey: key,
  date: "2027-01-02",
  time: "12:00",
  name: "مريم 😊",
  email: "mary@example.test",
  phone: "",
  notes: "plain text",
};

test("session management rejects anonymous, unverified, cross-origin and missing password proof before private DB access", async () => {
  let proofs = 0;
  const pool = {
    connect() {
      assert.fail("Rejected session request reached database");
    },
  };
  let session = null;
  const api = createApi(
    pool,
    {
      handler: async () => Response.json({ status: true }),
      api: {
        getSession: async () => session,
        verifyPassword: async () => {
          proofs++;
          return Response.json({ status: false }, { status: 403 });
        },
      },
    },
    origin,
  );
  const send = (path, body, source = origin) =>
    api(
      new Request(origin + path, {
        method: "POST",
        headers: { origin: source, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  for (const path of ["/api/account/sessions/search", "/api/account/sessions/revoke"])
    assert.equal((await send(path, {})).status, 401);
  session = {
    user: { id: "synthetic-user", emailVerified: false },
    session: { id: "synthetic-session", expiresAt: new Date(Date.now() + 60000) },
  };
  assert.equal((await send("/api/account/sessions/search", {})).status, 401);
  session.user.emailVerified = true;
  assert.equal((await send("/api/account/sessions/revoke", { mode: "all" })).status, 400);
  assert.equal(
    (await send("/api/account/sessions/revoke", { mode: "all", password: "               " }))
      .status,
    400,
  );
  assert.equal(
    (
      await send("/api/account/sessions/revoke", {
        mode: "all",
        password: "Correct synthetic password 123",
        sessionId: id,
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await send("/api/account/sessions/revoke", {
        mode: "one",
        sessionId: id,
        password: "Incorrect synthetic password 123",
      })
    ).status,
    403,
  );
  assert.equal(proofs, 1);
  assert.equal(
    (
      await send(
        "/api/account/sessions/revoke",
        { mode: "all", password: "Correct synthetic password 123" },
        "https://untrusted.example",
      )
    ).status,
    403,
  );
  assert.equal(proofs, 1);
  assert.equal(sessionDevice("Mozilla Windows Chrome/777 PRIVATE-UA-VALUE"), "Windows · Chrome");
  assert.equal(
    sessionDevice("<script>private-agent@example.test</script>"),
    "Unknown device · Unknown browser",
  );
});

test("calendar, overview and Time Lens require a current verified session and same-origin read requests before DB access", async () => {
  const pool = {
    connect() {
      assert.fail("Rejected read reached database");
    },
  };
  for (const session of [
    null,
    {
      user: { id: "synthetic", emailVerified: false },
      session: { id: "synthetic-session", expiresAt: new Date(Date.now() + 60000) },
    },
    {
      user: { id: "synthetic", emailVerified: true },
      session: { id: "synthetic-session", expiresAt: new Date(Date.now() - 60000) },
    },
  ]) {
    const api = createApi(
      pool,
      { handler: async () => Response.json({}), api: { getSession: async () => session } },
      origin,
    );
    for (const name of ["calendar", "overview", "lens"]) {
      const request = new Request(`${origin}/api/workspace/${id}/appointments/${name}`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({
          date: "2026-12-21",
          ...(name === "calendar" ? { view: "Day" } : {}),
        }),
      });
      const response = await api(request);
      assert.equal(response.status, 401);
      assert.equal(response.headers.get("cache-control"), "no-store, private");
      const crossOrigin = await api(
        new Request(request.url, {
          method: "POST",
          headers: { origin: "https://untrusted.example", "content-type": "application/json" },
          body: "{}",
        }),
      );
      assert.equal(crossOrigin.status, 403);
    }
  }
});
test("unverified legacy sessions cannot reach any real workspace read or write", async () => {
  const api = createApi(
    {
      connect() {
        assert.fail("Unverified session reached tenant DB");
      },
    },
    {
      handler: async () => Response.json({}),
      api: {
        getSession: async () => ({
          user: { id: "synthetic-unverified", emailVerified: false },
          session: { id: "synthetic-session", expiresAt: new Date(Date.now() + 60000) },
        }),
      },
    },
    origin,
  );
  for (const path of [
    "/api/workspaces",
    `/api/workspace/${id}/snapshot`,
    `/api/workspace/${id}/availability?serviceId=${serviceId}`,
  ])
    assert.equal((await api(new Request(origin + path))).status, 401);
  for (const path of [
    `/api/workspace/${id}/commands`,
    `/api/workspace/${id}/publish`,
    `/api/workspace/${id}/customers/search`,
  ])
    assert.equal(
      (
        await api(
          new Request(origin + path, {
            method: "POST",
            headers: { origin, "content-type": "application/json" },
            body: "{}",
          }),
        )
      ).status,
      401,
    );
});
const setup = {
  name: "Business",
  staffName: "Owner",
  slug: "business",
  timezone: "UTC",
  service: { name: "Consultation", duration: 30, buffer: 0, price: 0 },
  preferences: {
    verification: false,
    duplicateDetection: true,
    advance: 30,
    notice: 0,
    slotStep: 30,
    maxBookings: 3,
    allowed: [],
    restricted: [],
    holidays: [],
    weekly: Object.fromEntries(
      Array.from({ length: 7 }, (_, i) => [
        String(i),
        { enabled: true, start: "09:00", end: "18:00" },
      ]),
    ),
  },
};
const req = (path, body, headers = {}) =>
  new Request(origin + path, {
    method: "POST",
    headers: { origin, "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
test("request budgets reset at a bounded window and refuse unbounded keys", () => {
  let now = 0;
  const b = new RequestBudget(2, () => now);
  b.take("a", 2);
  b.take("a", 2);
  assert.throws(
    () => b.take("a", 2),
    (e) => e.status === 429,
  );
  b.take("b", 2);
  assert.throws(
    () => b.take("c", 2),
    (e) => e.status === 429,
  );
  now = 60001;
  b.take("c", 2);
});
test("strict shape checks reject generated variants without touching the database", () => {
  assert.doesNotThrow(() => validatePublicBooking(valid));
  let n = 0;
  for (const field of Object.keys(valid))
    for (const value of [null, {}, [], false, 123, "x".repeat(17000)]) {
      const candidate = { ...valid, [field]: value };
      assert.throws(() => validatePublicBooking(candidate), String(field));
      n++;
    }
  for (const extra of ["role", "organizationId", "verified", "unexpected"])
    assert.throws(() => validatePublicBooking({ ...valid, [extra]: true }));
  assert.throws(() =>
    validatePublicBooking(JSON.parse(JSON.stringify(valid).replace(/}$/, ',"__proto__":{}}'))),
  );
  assert.equal(n, Object.keys(valid).length * 6);
});
test("workspace validation restricts extra fields, nested shapes, user-controlled settings and lengths", () => {
  assert.doesNotThrow(() => validateWorkspaceSetup(setup));
  for (const change of [
    { welcome: "x".repeat(1001) },
    { contact: "invalid contact" },
    { contact: "bad" },
    { accent: "not-a-color" },
    { verification: "true" },
    { channels: ["Unconfigured"] },
    { recoveryMode: "invalid" },
    { unexpected: true },
    { weekly: { ...setup.preferences.weekly, 8: { enabled: true, start: "00:00", end: "12:00" } } },
  ])
    assert.throws(() =>
      validateWorkspaceSetup({ ...setup, preferences: { ...setup.preferences, ...change } }),
    );
  assert.throws(() =>
    validateWorkspaceSetup({ ...setup, service: { ...setup.service, price: Infinity } }),
  );
});
test("UTF-8, payload size, media type, stalled streams and invalid JSON are rejected predictably", async () => {
  assert.deepEqual(await readBoundedJson(req("/x", { name: "مريم 😊" }), 256), { name: "مريم 😊" });
  await assert.rejects(readBoundedJson(req("/x", "{broken"), 256), (e) => e.status === 400);
  await assert.rejects(
    readBoundedJson(req("/x", { a: "x".repeat(300) }), 256),
    (e) => e.status === 413,
  );
  await assert.rejects(
    readBoundedJson(req("/x", {}, { "content-type": "application/json-other" }), 256),
    (e) => e.status === 415,
  );
  await assert.rejects(
    readBoundedJson(req("/x", {}, { "content-encoding": "gzip" }), 256),
    (e) => e.status === 415,
  );
  const invalid = new Request(origin + "/x", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: Uint8Array.from([123, 34, 97, 34, 58, 34, 0xff, 34, 125]),
  });
  await assert.rejects(readBoundedJson(invalid, 256), (e) => e.status === 400);
  const stalled = new Request(origin + "/x", {
    method: "POST",
    headers: { "content-type": "application/json" },
    duplex: "half",
    body: new ReadableStream({ start() {} }),
  });
  await assert.rejects(readBoundedJson(stalled, 256, 10), (e) => e.status === 408);
});
test("credential normalization is consistent and whitespace-only or wrong-type values fail", () => {
  const password = " a unique password ";
  assert.deepEqual(
    validateEmailCredentials({ name: " محمد ", email: " Test@Example.Test ", password }, true),
    { name: "محمد", email: "test@example.test", password },
  );
  assert.equal(
    validateEmailCredentials({ email: "TEST@EXAMPLE.TEST", password }, false).password,
    password,
  );
  for (const p of [" ", " ".repeat(20), "weak", null, [], "x".repeat(129)])
    assert.throws(
      () => validateEmailCredentials({ email: "a@example.test", password: p }, false),
      RequestRejected,
    );
  assert.throws(() =>
    validateEmailCredentials({ name: " ", email: "a@example.test", password }, true),
  );
  assert.throws(() => validateEmailCredentials({ name: "Fine", email: " ", password }, true));
});
test("500 repeated public requests hit scope limits before database access; fake forwarding headers do not alter the budget", async () => {
  let connections = 0;
  const api = createApi(
    {
      connect: async () => {
        connections++;
        throw Error("must not connect");
      },
    },
    { handler: async () => new Response(), api: { getSession: async () => null } },
    origin,
  );
  let limited = 0;
  for (let i = 0; i < 500; i++) {
    const response = await api(
      req(
        "/api/public/" + id + "/appointments",
        { ...valid, name: " " },
        { "x-forwarded-for": "synthetic-" + i },
      ),
    );
    if (response.status === 429) {
      limited++;
      assert.ok(response.headers.get("retry-after"));
    } else assert.equal(response.status, 400);
  }
  assert.equal(limited, 470);
  assert.equal(connections, 0);
});
test("credentials invalid at the API boundary; unconfigured auth paths denied and expired sessions fail before DB", async () => {
  let handled = 0,
    connected = 0;
  const api = createApi(
    {
      connect: async () => {
        connected++;
        throw Error("unexpected");
      },
    },
    {
      handler: async () => {
        handled++;
        return Response.json({ ok: true });
      },
      api: {
        getSession: async () => ({
          user: { id: "a", emailVerified: true },
          session: { id: "s", expiresAt: new Date(0) },
        }),
      },
    },
    origin,
  );
  assert.equal(
    (
      await api(
        req("/api/auth/sign-up/email", {
          name: " ",
          email: "a@example.test",
          password: "valid-password",
        }),
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await api(
        req("/api/auth/sign-in/email", { email: "a@example.test", password: " ".repeat(20) }),
      )
    ).status,
    400,
  );
  assert.equal((await api(req("/api/auth/unknown", {}))).status, 404);
  assert.equal((await api(new Request(origin + "/api/workspaces"))).status, 401);
  assert.equal(handled, 0);
  assert.equal(connected, 0);
});
test("request guard prevents framing and unsafe browser capabilities; cookies survive response wrapping", () => {
  const headers = new Headers();
  headers.append("Set-Cookie", "one=a; HttpOnly");
  headers.append("Set-Cookie", "two=b; Secure");
  const result = secureResponse(
    new Response("ok", { headers }),
    new Request("https://bookslot.example"),
    true,
  );
  assert.equal(result.headers.get("x-frame-options"), "DENY");
  assert.equal(result.headers.get("cache-control"), "no-store, private");
  assert.ok(result.headers.get("strict-transport-security"));
  assert.deepEqual(result.headers.getSetCookie(), ["one=a; HttpOnly", "two=b; Secure"]);
  assert.ok(
    !sessionIsCurrent({
      user: { id: "x", emailVerified: true },
      session: { id: "s", expiresAt: "bad" },
    }),
  );
  assert.equal(initialsOf("😊 محمد"), "😊م");
});
test("receipt lookup uses the original operation capability, tenant-bound query, and minimal projection", async () => {
  let reads = 0;
  const connection = {
    query: async (sql, values) => {
      if (sql.startsWith("SELECT id,status")) {
        reads++;
        assert.deepEqual(values, [id, key]);
        return {
          rows: [{ id: serviceId, status: "Confirmed", customer_email: "should-not-be-returned" }],
        };
      }
      return { rows: [] };
    },
    release() {},
  };
  const api = createApi(
    { connect: async () => connection },
    { handler: async () => new Response(), api: { getSession: async () => null } },
    origin,
  );
  const invalid = await api(
    req("/api/public/" + id + "/booking-status", { idempotencyKey: "invalid" }),
  );
  assert.equal(invalid.status, 400);
  assert.equal(reads, 0);
  const response = await api(req("/api/public/" + id + "/booking-status", { idempotencyKey: key }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { found: true, id: serviceId, status: "Confirmed" });
  assert.equal(reads, 1);
});
