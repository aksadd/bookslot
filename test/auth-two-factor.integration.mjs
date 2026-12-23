import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { migrateTestDatabase } from "../tools/migrate-test-database.mjs";
import { createAuth } from "../src/server/auth.ts";
import { createApi } from "../src/server/api.ts";
import { syntheticAuthInbox } from "./auth-inbox.mjs";

test(
  "two-factor authentication: verified enrollment, protected sign-in and one-time recovery",
  { skip: !process.env.DATABASE_TEST_MIGRATOR_URL && "Disposable DB roles required" },
  async (t) => {
    await migrateTestDatabase();
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    t.after(() => t.mock.timers.reset());
    const owner = new Pool({ connectionString: process.env.DATABASE_TEST_MIGRATOR_URL, max: 2 });
    const runtime = new Pool({ connectionString: process.env.DATABASE_TEST_URL, max: 4 });
    const origin = "http://localhost:3100";
    const email = `mfa-${randomUUID()}@example.test`;
    const password = "  Synthetic MFA account password 123  ";
    const inbox = syntheticAuthInbox();
    const auth = createAuth(runtime, {
      baseURL: origin,
      secret: randomBytes(48).toString("hex"),
      delivery: inbox,
    });
    const api = createApi(runtime, auth, origin);
    const request = (path, body, cookie) =>
      new Request(origin + path, {
        method: "POST",
        headers: { origin, "content-type": "application/json", ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      });
    const activeCookies = (response) =>
      response.headers
        .getSetCookie()
        .filter((value) => !/max-age\s*=\s*0/i.test(value))
        .map((value) => value.split(";")[0])
        .filter((value) => value.includes("=") && value.slice(value.indexOf("=") + 1) !== "")
        .join("; ");
    const makeTotp = async (uri) => {
      const encoded = new URL(uri).searchParams.get("secret");
      assert.ok(encoded);
      return createOTP(base32.decode(encoded), { digits: 6, period: 30 }).totp();
    };
    let userId, setupURI, backupCode;
    try {
      await t.test("verified account enrolls only after proof of TOTP possession", async () => {
        const signup = await api(
          request("/api/auth/sign-up/email", {
            email,
            password,
            name: "Synthetic MFA operator",
          }),
        );
        assert.equal(signup.status, 200);
        const verifyMail = inbox.take("verification", email);
        const token = new URLSearchParams(new URL(verifyMail.url).hash.slice(1)).get("verify");
        assert.ok(token);
        const identity = (await owner.query('SELECT id FROM "user" WHERE email=$1', [email]))
          .rows[0];
        assert.ok(identity);
        userId = identity.id;
        assert.equal(
          (await api(request("/api/account/verify-email", { email, token }))).status,
          200,
        );
        const login = await api(request("/api/auth/sign-in/email", { email, password }));
        assert.equal(login.status, 200);
        const cookie = activeCookies(login);
        assert.ok(cookie.includes("session_token"));
        const current = await api(
          new Request(origin + "/api/auth/get-session", { headers: { cookie } }),
        );
        assert.equal(current.status, 200);
        const before = await current.json();
        assert.equal(before.user.twoFactorEnabled, false);

        const rejected = await api(
          request("/api/auth/two-factor/enable", { password, method: "otp" }, cookie),
        );
        assert.equal(rejected.status, 400);
        const enabled = await api(request("/api/auth/two-factor/enable", { password }, cookie));
        assert.equal(enabled.status, 200);
        assert.equal(enabled.headers.get("cache-control"), "no-store, private");
        const setup = await enabled.json();
        assert.equal(setup.method, "totp");
        assert.equal("token" in setup, false);
        assert.ok(Array.isArray(setup.backupCodes) && setup.backupCodes.length >= 8);
        assert.equal(new URL(setup.totpURI).protocol, "otpauth:");
        setupURI = setup.totpURI;

        const stored = (
          await owner.query(
            'SELECT secret,"backupCodes",verified FROM "twoFactor" WHERE "userId"=$1',
            [userId],
          )
        ).rows[0];
        assert.ok(stored);
        assert.equal(stored.verified, false);
        assert.equal(
          stored.secret.includes(new URL(setup.totpURI).searchParams.get("secret")),
          false,
        );
        assert.equal(
          setup.backupCodes.some((value) => stored.backupCodes.includes(value)),
          false,
        );
        const stillDisabled = (
          await owner.query('SELECT "twoFactorEnabled" FROM "user" WHERE id=$1', [userId])
        ).rows[0];
        assert.equal(stillDisabled.twoFactorEnabled, false);

        const validCode = await makeTotp(setupURI);
        const invalidCode = validCode === "000001" ? "000002" : "000001";
        assert.equal(
          (await api(request("/api/auth/two-factor/verify-totp", { code: invalidCode }, cookie)))
            .status,
          401,
        );
        const verified = await api(
          request("/api/auth/two-factor/verify-totp", { code: validCode }, cookie),
        );
        assert.equal(verified.status, 200);
        const verifyBody = await verified.json();
        assert.deepEqual(verifyBody, { status: true });
        assert.equal("token" in verifyBody, false);
        const verifiedCookie = activeCookies(verified);
        assert.ok(verifiedCookie.includes("session_token"));
        const after = await api(
          new Request(origin + "/api/auth/get-session", { headers: { cookie: verifiedCookie } }),
        );
        assert.equal((await after.json()).user.twoFactorEnabled, true);
        const regenerated = await api(
          request("/api/auth/two-factor/generate-backup-codes", { password }, verifiedCookie),
        );
        assert.equal(regenerated.status, 200);
        const recovery = await regenerated.json();
        assert.equal("token" in recovery, false);
        assert.equal(recovery.status, true);
        assert.ok(Array.isArray(recovery.backupCodes) && recovery.backupCodes.length >= 8);
        backupCode = recovery.backupCodes[0];
        const storedRecovery = (
          await owner.query('SELECT "backupCodes" FROM "twoFactor" WHERE "userId"=$1', [userId])
        ).rows[0];
        assert.ok(storedRecovery);
        assert.equal(storedRecovery.backupCodes.includes(backupCode), false);
      });

      await t.test(
        "five failed challenges lock out TOTP and recovery until the cooldown ends",
        async () => {
          t.mock.timers.tick(11_000);
          for (let attempt = 0; attempt < 5; attempt++) {
            if (attempt > 0) t.mock.timers.tick(61_000);
            const login = await api(request("/api/auth/sign-in/email", { email, password }));
            assert.equal(login.status, 200);
            const challenge = activeCookies(login);
            assert.ok(challenge.includes("two_factor"));
            const correct = await makeTotp(setupURI);
            const incorrect = correct === "000001" ? "000002" : "000001";
            const rejected = await api(
              request("/api/auth/two-factor/verify-totp", { code: incorrect }, challenge),
            );
            assert.equal(rejected.status, 401);
          }
          const lock = (
            await owner.query(
              'SELECT "failedVerificationCount","lockedUntil" FROM "twoFactor" WHERE "userId"=$1',
              [userId],
            )
          ).rows[0];
          assert.equal(lock.failedVerificationCount, 5);
          assert.ok(new Date(lock.lockedUntil).getTime() > Date.now());

          t.mock.timers.tick(61_000);
          const lockedLogin = await api(request("/api/auth/sign-in/email", { email, password }));
          assert.equal(lockedLogin.status, 200);
          const lockedChallenge = activeCookies(lockedLogin);
          const lockedTotp = await api(
            request(
              "/api/auth/two-factor/verify-totp",
              { code: await makeTotp(setupURI) },
              lockedChallenge,
            ),
          );
          assert.equal(lockedTotp.status, 429);
          const lockedRecovery = await api(
            request(
              "/api/auth/two-factor/verify-backup-code",
              { code: backupCode },
              lockedChallenge,
            ),
          );
          assert.equal(lockedRecovery.status, 429);

          t.mock.timers.tick(15 * 60_000 + 1_000);
          const recoveredLogin = await api(request("/api/auth/sign-in/email", { email, password }));
          assert.equal(recoveredLogin.status, 200);
          const recovered = await api(
            request(
              "/api/auth/two-factor/verify-totp",
              { code: await makeTotp(setupURI) },
              activeCookies(recoveredLogin),
            ),
          );
          assert.equal(recovered.status, 200);
          const reset = (
            await owner.query(
              'SELECT "failedVerificationCount","lockedUntil" FROM "twoFactor" WHERE "userId"=$1',
              [userId],
            )
          ).rows[0];
          assert.equal(reset.failedVerificationCount, 0);
          assert.equal(reset.lockedUntil, null);
        },
      );

      await t.test("sign-in needs a one-use challenge and one-time backup code", async () => {
        t.mock.timers.tick(11_000);
        const initial = await api(request("/api/auth/sign-in/email", { email, password }));
        assert.equal(initial.status, 200);
        const pendingCookie = activeCookies(initial);
        assert.ok(pendingCookie.includes("two_factor"));
        assert.equal(pendingCookie.includes("session_token"), false);
        const pendingSession = await api(
          new Request(origin + "/api/auth/get-session", { headers: { cookie: pendingCookie } }),
        );
        assert.equal(await pendingSession.json(), null);
        const validCode = await makeTotp(setupURI);
        const verified = await api(
          request("/api/auth/two-factor/verify-totp", { code: validCode }, pendingCookie),
        );
        assert.equal(verified.status, 200);
        assert.deepEqual(await verified.json(), { status: true });
        const sessionCookie = activeCookies(verified);
        assert.ok(sessionCookie.includes("session_token"));
        t.mock.timers.tick(11_000);
        assert.equal(
          (
            await api(
              request(
                "/api/auth/two-factor/verify-totp",
                { code: await makeTotp(setupURI) },
                pendingCookie,
              ),
            )
          ).status,
          401,
        );

        const logout = await api(request("/api/auth/sign-out", {}, sessionCookie));
        assert.equal(logout.status, 200);
        t.mock.timers.tick(11_000);
        const next = await api(request("/api/auth/sign-in/email", { email, password }));
        const recoveryChallenge = activeCookies(next);
        assert.ok(recoveryChallenge.includes("two_factor"));
        const recovery = await api(
          request(
            "/api/auth/two-factor/verify-backup-code",
            { code: backupCode },
            recoveryChallenge,
          ),
        );
        assert.equal(recovery.status, 200);
        assert.deepEqual(await recovery.json(), { status: true });
        const recoverySession = activeCookies(recovery);
        assert.ok(recoverySession.includes("session_token"));
        assert.equal((await api(request("/api/auth/sign-out", {}, recoverySession))).status, 200);
        t.mock.timers.tick(11_000);
        const replayChallenge = await api(request("/api/auth/sign-in/email", { email, password }));
        assert.equal(
          (
            await api(
              request(
                "/api/auth/two-factor/verify-backup-code",
                { code: backupCode },
                activeCookies(replayChallenge),
              ),
            )
          ).status,
          401,
        );
      });

      await t.test(
        "password reauth disables MFA and removes its encrypted factor record",
        async () => {
          t.mock.timers.tick(11_000);
          const signIn = await api(request("/api/auth/sign-in/email", { email, password }));
          assert.equal(signIn.status, 200);
          const challengeCookie = activeCookies(signIn);
          const factor = (
            await owner.query('SELECT secret FROM "twoFactor" WHERE "userId"=$1', [userId])
          ).rows[0];
          assert.ok(factor);
          const currentCode = await makeTotp(setupURI);
          const verified = await api(
            request("/api/auth/two-factor/verify-totp", { code: currentCode }, challengeCookie),
          );
          assert.equal(verified.status, 200);
          const cookie = activeCookies(verified);
          const missingPassword = await api(request("/api/auth/two-factor/disable", {}, cookie));
          assert.equal(missingPassword.status, 400);
          const disabled = await api(request("/api/auth/two-factor/disable", { password }, cookie));
          assert.equal(disabled.status, 200);
          const state = (
            await owner.query('SELECT "twoFactorEnabled" FROM "user" WHERE id=$1', [userId])
          ).rows[0];
          assert.equal(state.twoFactorEnabled, false);
          assert.equal(
            (
              await owner.query('SELECT count(*)::int AS n FROM "twoFactor" WHERE "userId"=$1', [
                userId,
              ])
            ).rows[0].n,
            0,
          );
        },
      );
    } finally {
      if (userId) {
        await owner.query('DELETE FROM "user" WHERE id=$1', [userId]);
      }
      await runtime.end();
      await owner.end();
    }
  },
);

async function makeTotp(uri) {
  const encoded = new URL(uri).searchParams.get("secret");
  assert.ok(encoded);
  return createOTP(base32.decode(encoded), { digits: 6, period: 30 }).totp();
}
