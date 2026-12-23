import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createAuth } from "../src/server/auth.ts";
import { createApi } from "../src/server/api.ts";
import { syntheticAuthInbox } from "./auth-inbox.mjs";
import {
  requireVerifiedIdentity,
  VerificationRequired,
} from "../src/server/identity-verification.ts";

test("supported BetterAuth verification and recovery with synthetic in-memory delivery (not PostgreSQL evidence)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.after(() => t.mock.timers.reset());
  const origin = "http://localhost:3100",
    db = { user: [], session: [], account: [], verification: [] },
    inbox = syntheticAuthInbox();
  const auth = createAuth(memoryAdapter(db), {
    baseURL: origin,
    secret: randomBytes(48).toString("hex"),
    delivery: inbox,
  });
  const pool = {
    connect() {
      assert.fail("Account-library routes must not acquire a tenant DB connection");
    },
  };
  const api = createApi(pool, auth, origin),
    email = "auth-flow@example.test",
    password = "  Deliberate password bytes 123  ",
    newPassword = "  Replacement password bytes 456  ";
  const request = (path, body, cookie) =>
    new Request(origin + path, {
      method: "POST",
      headers: { origin, "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
  const cookies = (response) =>
    response.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
  let verification, firstCookie, secondCookie, resetToken;
  await t.test(
    "registration canonicalizes email, preserves password bytes and issues no unverified session",
    async () => {
      const response = await api(
        request("/api/auth/sign-up/email", {
          name: "Synthetic auth user",
          email: "  AUTH-FLOW@Example.test  ",
          password,
        }),
      );
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.token, null);
      assert.deepEqual(result, { status: true, verificationRequired: true, token: null });
      assert.equal(db.user.find((user) => user.email === email).email, email);
      assert.equal(db.user.find((user) => user.email === email).emailVerified, false);
      assert.equal(
        (await api(request("/api/auth/sign-in/email", { email, password }))).status,
        403,
      );
      assert.equal(await auth.api.getSession({ headers: new Headers() }), null);
      verification = inbox.take("verification", email);
      assert.equal(new URL(verification.url).origin, origin);
      assert.equal(new URL(verification.url).pathname, "/settings");
      assert.equal(new URL(verification.url).searchParams.has("token"), false);
    },
  );
  await t.test(
    "only valid library verification enables sign-in; replay never issues another session",
    async () => {
      assert.equal(
        (await api(request("/api/account/verify-email", { email, token: "W".repeat(43) }))).status,
        400,
      );
      const token = new URLSearchParams(new URL(verification.url).hash.slice(1)).get("verify");
      const verified = await api(request("/api/account/verify-email", { email, token }));
      assert.equal(verified.status, 200);
      assert.ok(!cookies(verified).includes("session_token="));
      assert.equal((await api(request("/api/account/verify-email", { email, token }))).status, 400);
      const bad = await api(
        request("/api/auth/sign-in/email", { email, password: password.trim() }),
      );
      assert.equal(bad.status, 401);
      t.mock.timers.tick(11000);
      const first = await api(request("/api/auth/sign-in/email", { email, password }));
      t.mock.timers.tick(11000);
      const second = await api(request("/api/auth/sign-in/email", { email, password }));
      assert.equal(first.status, 200);
      assert.equal(second.status, 200);
      firstCookie = cookies(first);
      secondCookie = cookies(second);
      assert.notEqual(firstCookie, secondCookie);
    },
  );
  await t.test(
    "recovery uses the same generic result for known/unknown contacts and rejects untrusted redirect input",
    async () => {
      const known = await api(request("/api/auth/request-password-reset", { email })),
        unknown = await api(
          request("/api/auth/request-password-reset", { email: "missing@example.test" }),
        );
      assert.equal(known.status, 200);
      assert.equal(unknown.status, 200);
      assert.deepEqual(await known.json(), await unknown.json());
      assert.equal(
        (
          await api(
            request("/api/auth/request-password-reset", {
              email,
              redirectTo: "https://untrusted.example",
            }),
          )
        ).status,
        400,
      );
      const mail = inbox.take("recovery", email);
      resetToken = new URLSearchParams(new URL(mail.url).hash.slice(1)).get("reset");
      assert.ok(resetToken);
      assert.equal(new URL(mail.url).origin, origin);
      assert.equal(
        (
          await api(
            request("/api/auth/reset-password", { token: resetToken, newPassword: " ".repeat(12) }),
          )
        ).status,
        400,
      );
      assert.equal(
        (
          await api(
            request("/api/auth/reset-password", {
              token: "wrong-reset-for-synthetic",
              newPassword,
            }),
          )
        ).status,
        400,
      );
    },
  );
  await t.test(
    "one accepted reset revokes both existing sessions and requires the exact new password",
    async () => {
      const result = await api(
        request("/api/auth/reset-password", { token: resetToken, newPassword }),
      );
      assert.equal(result.status, 200);
      assert.equal(
        (await api(request("/api/auth/reset-password", { token: resetToken, newPassword }))).status,
        400,
      );
      for (const cookie of [firstCookie, secondCookie])
        assert.equal(await auth.api.getSession({ headers: new Headers({ cookie }) }), null);
      t.mock.timers.tick(11000);
      assert.equal(
        (await api(request("/api/auth/sign-in/email", { email, password }))).status,
        401,
      );
      t.mock.timers.tick(11000);
      assert.equal(
        (await api(request("/api/auth/sign-in/email", { email, password: newPassword }))).status,
        200,
      );
      assert.equal(inbox.take("password-changed", email).url, undefined);
    },
  );
  await t.test(
    "missing delivery fails closed before registration and canonical verification gates reject stale claims",
    async () => {
      const disabled = createAuth(memoryAdapter({}), {
        baseURL: origin,
        secret: randomBytes(48).toString("hex"),
      });
      const disabledApi = createApi(pool, disabled, origin);
      assert.equal(
        (
          await disabledApi(
            request("/api/auth/sign-up/email", {
              name: "No delivery",
              email: "disabled@example.test",
              password,
            }),
          )
        ).status,
        503,
      );
      assert.equal(
        (await disabledApi(request("/api/auth/request-password-reset", { email }))).status,
        503,
      );
      for (const verified of [false, undefined])
        await assert.rejects(
          requireVerifiedIdentity(
            { query: async () => ({ rows: verified === undefined ? [] : [{ verified }] }) },
            "synthetic",
          ),
          (e) => e instanceof VerificationRequired,
        );
      await requireVerifiedIdentity(
        { query: async () => ({ rows: [{ verified: true }] }) },
        "synthetic",
      );
    },
  );
  await t.test(
    "expired recovery keeps the old password and simultaneous reset use accepts only one change",
    async () => {
      await api(request("/api/auth/request-password-reset", { email }));
      const expired = new URLSearchParams(
        new URL(inbox.take("recovery", email).url).hash.slice(1),
      ).get("reset");
      t.mock.timers.tick(20 * 60000 + 1);
      assert.equal(
        (
          await api(
            request("/api/auth/reset-password", {
              token: expired,
              newPassword: "Next replacement secret 789",
            }),
          )
        ).status,
        400,
      );
      t.mock.timers.tick(11000);
      assert.equal(
        (await api(request("/api/auth/sign-in/email", { email, password: newPassword }))).status,
        200,
      );
      await api(request("/api/auth/request-password-reset", { email }));
      const token = new URLSearchParams(
        new URL(inbox.take("recovery", email).url).hash.slice(1),
      ).get("reset");
      const results = await Promise.all(
        Array.from({ length: 2 }, () =>
          api(
            request("/api/auth/reset-password", {
              token,
              newPassword: "Next replacement secret 789",
            }),
          ),
        ),
      );
      assert.deepEqual(results.map((result) => result.status).sort(), [200, 400]);
    },
  );
  await t.test(
    "verification tokens are digest-stored, rotated on resend, email-bound and consumed once",
    async () => {
      const address = "single-use@example.test";
      assert.equal(
        (
          await api(
            request("/api/auth/sign-up/email", {
              name: "Synthetic one-use user",
              email: address,
              password,
            }),
          )
        ).status,
        200,
      );
      const first = new URLSearchParams(
        new URL(inbox.take("verification", address).url).hash.slice(1),
      ).get("verify");
      assert.match(first, /^[A-Za-z0-9_-]{43}$/);
      assert.ok(db.verification.every((record) => !record.value.includes(first)));
      assert.equal(
        (await api(request("/api/auth/send-verification-email", { email: address }))).status,
        200,
      );
      const second = new URLSearchParams(
        new URL(inbox.take("verification", address).url).hash.slice(1),
      ).get("verify");
      assert.notEqual(first, second);
      t.mock.timers.tick(61000);
      assert.equal(
        (await api(request("/api/account/verify-email", { email: address, token: first }))).status,
        400,
      );
      assert.equal(
        (
          await api(
            request("/api/account/verify-email", {
              email: "wrong-identity@example.test",
              token: second,
            }),
          )
        ).status,
        400,
      );
      t.mock.timers.tick(61000);
      const results = await Promise.all(
        Array.from({ length: 2 }, () =>
          api(
            request("/api/account/verify-email", { email: address.toUpperCase(), token: second }),
          ),
        ),
      );
      assert.deepEqual(results.map((result) => result.status).sort(), [200, 400]);
      assert.equal(db.user.find((user) => user.email === address).emailVerified, true);
      assert.equal(
        (
          await api(
            request("/api/auth/email-otp/send-verification-otp", {
              email: address,
              type: "sign-in",
            }),
          )
        ).status,
        404,
      );
    },
  );
  await t.test("expired email verification cannot verify an unverified account", async () => {
    const unverified = "expired-flow@example.test";
    assert.equal(
      (
        await api(
          request("/api/auth/sign-up/email", {
            name: "Synthetic expired user",
            email: unverified,
            password,
          }),
        )
      ).status,
      200,
    );
    const token = new URLSearchParams(
      new URL(inbox.take("verification", unverified).url).hash.slice(1),
    ).get("verify");
    t.mock.timers.tick(3600001);
    assert.equal(
      (await api(request("/api/account/verify-email", { email: unverified, token }))).status,
      400,
    );
    assert.equal(db.user.find((user) => user.email === unverified).emailVerified, false);
    assert.equal(
      (await api(request("/api/auth/sign-in/email", { email: unverified, password }))).status,
      403,
    );
  });
});
