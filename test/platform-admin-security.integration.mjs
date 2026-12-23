import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { migrateTestDatabase } from "../tools/migrate-test-database.mjs";
import { createAuth } from "../src/server/auth.ts";
import { createApi } from "../src/server/api.ts";
import { inTenantTransaction } from "../src/server/transaction.ts";
import { inOutboxTransaction, processOutboxBatch } from "../src/server/outbox-worker.ts";
import { platformAdminMfaRequiredForUser, platformHealth } from "../src/server/platform-admin.ts";
import { syntheticAuthInbox } from "./auth-inbox.mjs";

test(
  "platform admin: independent grant, real TOTP proof, recent reauth, privileged session and RLS",
  { skip: !process.env.DATABASE_TEST_MIGRATOR_URL && "Disposable DB roles required" },
  async (t) => {
    await migrateTestDatabase();
    t.mock.timers.enable({
      apis: ["Date"],
      now: Math.floor(Date.now() / 30_000) * 30_000 + 5_000,
    });
    t.after(() => t.mock.timers.reset());
    const owner = new Pool({ connectionString: process.env.DATABASE_TEST_MIGRATOR_URL, max: 2 });
    const runtime = new Pool({ connectionString: process.env.DATABASE_TEST_URL, max: 4 });
    const worker = new Pool({ connectionString: process.env.BOOKSLOT_TEST_JOB_WORKER_URL, max: 2 });
    const origin = "http://localhost:3100";
    const email = `platform-admin-${randomUUID()}@example.test`;
    const password = "  Synthetic platform operator password 123  ";
    const inbox = syntheticAuthInbox();
    const auth = createAuth(runtime, {
      baseURL: origin,
      secret: randomBytes(48).toString("hex"),
      delivery: inbox,
    });
    const api = createApi(runtime, auth, origin);
    const request = (path, body, cookie) =>
      new Request(origin + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { origin, "content-type": "application/json", ...(cookie ? { cookie } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const activeCookies = (response) =>
      response.headers
        .getSetCookie()
        .filter((value) => !/max-age\s*=\s*0/i.test(value))
        .map((value) => value.split(";")[0])
        .filter((value) => value.includes("=") && value.slice(value.indexOf("=") + 1) !== "")
        .join("; ");
    const totp = async (uri) => {
      const secret = new URL(uri).searchParams.get("secret");
      assert.ok(secret);
      return createOTP(base32.decode(secret), { digits: 6, period: 30 }).totp();
    };
    let userId;
    let unenrolledUserId;
    let cookie;
    let setupURI;
    let jobsOrganizationId;
    let deniedOperationRequestId;
    let initialGlobalPaused;
    try {
      initialGlobalPaused = (
        await inOutboxTransaction(owner, randomUUID(), "operator", (connection) =>
          connection.query("SELECT paused FROM outbox_worker_control WHERE singleton=true"),
        )
      ).rows[0]?.paused;
      const signup = await api(
        request("/api/auth/sign-up/email", { email, password, name: "Synthetic platform admin" }),
      );
      assert.equal(signup.status, 200);
      const verification = inbox.take("verification", email);
      const token = new URLSearchParams(new URL(verification.url).hash.slice(1)).get("verify");
      assert.ok(token);
      const user = (await owner.query('SELECT id FROM "user" WHERE email=$1', [email])).rows[0];
      assert.ok(user);
      userId = user.id;
      assert.equal((await api(request("/api/account/verify-email", { email, token }))).status, 200);

      const login = await api(request("/api/auth/sign-in/email", { email, password }));
      assert.equal(login.status, 200);
      cookie = activeCookies(login);
      assert.ok(cookie.includes("session_token"));
      const enabled = await api(request("/api/auth/two-factor/enable", { password }, cookie));
      assert.equal(enabled.status, 200);
      setupURI = (await enabled.json()).totpURI;
      const enrollment = await api(
        request("/api/auth/two-factor/verify-totp", { code: await totp(setupURI) }, cookie),
      );
      assert.equal(enrollment.status, 200);
      cookie = activeCookies(enrollment);

      const unenrolledEmail = `platform-unenrolled-${randomUUID()}@example.test`;
      const unenrolledPassword = "  Synthetic unenrolled password 456  ";
      const unenrolledSignup = await api(
        request("/api/auth/sign-up/email", {
          email: unenrolledEmail,
          password: unenrolledPassword,
          name: "Unenrolled operator candidate",
        }),
      );
      assert.equal(unenrolledSignup.status, 200);
      const unenrolledVerification = inbox.take("verification", unenrolledEmail);
      const unenrolledToken = new URLSearchParams(
        new URL(unenrolledVerification.url).hash.slice(1),
      ).get("verify");
      assert.ok(unenrolledToken);
      const unenrolledUser = (
        await owner.query('SELECT id FROM "user" WHERE email=$1', [unenrolledEmail])
      ).rows[0];
      assert.ok(unenrolledUser);
      unenrolledUserId = unenrolledUser.id;
      assert.equal(
        (
          await api(
            request("/api/account/verify-email", {
              email: unenrolledEmail,
              token: unenrolledToken,
            }),
          )
        ).status,
        200,
      );
      await owner.query(
        `INSERT INTO platform_admin_grants(user_id,permission,approval_reference,expires_at)
         VALUES($1,'platform.health.read','synthetic unenrolled fixture',$2)`,
        [unenrolledUserId, new Date(Date.now() + 60 * 60_000)],
      );
      t.mock.timers.tick(11_000);
      const unenrolledLogin = await api(
        request("/api/auth/sign-in/email", {
          email: unenrolledEmail,
          password: unenrolledPassword,
        }),
      );
      assert.equal(unenrolledLogin.status, 200);
      const unenrolledCookie = activeCookies(unenrolledLogin);
      const unenrolledAccess = await api(
        request("/api/platform-admin/access", undefined, unenrolledCookie),
      );
      assert.equal(unenrolledAccess.status, 409);
      assert.match((await unenrolledAccess.json()).message, /verified two-factor method/i);

      await t.test("workspace ownership gives no implicit platform permission", async () => {
        const denied = await api(request("/api/platform-admin/session", undefined, cookie));
        assert.equal(denied.status, 403);
        assert.equal(await platformAdminMfaRequiredForUser(runtime, userId), false);
        const runtimeVisible = await runtime.query(
          "SELECT permission FROM platform_admin_grants WHERE user_id=$1",
          [userId],
        );
        assert.deepEqual(runtimeVisible.rows, []);
        await assert.rejects(
          runtime.query(
            `INSERT INTO platform_admin_grants(user_id,permission,approval_reference,expires_at)
             VALUES($1,'platform.health.read','runtime-forbidden-test',$2)`,
            [userId, new Date(Date.now() + 60_000)],
          ),
          (error) => error?.code === "42501",
        );
      });

      await owner.query(
        `INSERT INTO platform_admin_grants(user_id,permission,approval_reference,expires_at)
         VALUES($1,'platform.health.read','synthetic integration test grant',$2)`,
        [userId, new Date(Date.now() + 60 * 60_000)],
      );
      const eligible = await api(request("/api/platform-admin/access", undefined, cookie));
      assert.equal(eligible.status, 200);

      await t.test("grant, current password and genuine TOTP are all required", async () => {
        const deniedPassword = await api(
          request(
            "/api/platform-admin/session/open",
            { currentPassword: "short", code: await totp(setupURI) },
            cookie,
          ),
        );
        assert.equal(deniedPassword.status, 400, "password below the minimum is rejected early");
        const wrongPassword = await api(
          request(
            "/api/platform-admin/session/open",
            { currentPassword: "  Incorrect operator password 123  ", code: await totp(setupURI) },
            cookie,
          ),
        );
        assert.equal(wrongPassword.status, 403);
        const validCode = await totp(setupURI);
        const opened = await api(
          request(
            "/api/platform-admin/session/open",
            { currentPassword: password, code: validCode },
            cookie,
          ),
        );
        assert.equal(opened.status, 200, JSON.stringify(await opened.clone().json()));
        const context = await opened.json();
        assert.equal(context.audience, "platform-admin");
        assert.deepEqual(context.permissions, ["platform.health.read"]);
        assert.ok(new Date(context.expiresAt).getTime() <= Date.now() + 30 * 60_000);
        const status = await api(request("/api/platform-admin/session/status", undefined, cookie));
        assert.equal(status.status, 200);
        assert.equal((await status.json()).reauthRequired, false);
        const liveness = await api(request("/api/health/live", undefined, cookie));
        assert.equal(liveness.status, 200);
        assert.deepEqual(await liveness.json(), { status: "live" });
        const health = await api(request("/api/platform-admin/health", undefined, cookie));
        assert.equal(health.status, 200);
        const healthValue = await health.json();
        assert.equal(healthValue.database, "available");
        assert.ok(healthValue.databaseBytes > 0);
        assert.equal(typeof healthValue.connections, "number");
        assert.equal(typeof healthValue.jobs.queued, "number");
        assert.ok(healthValue.process.requestCount > 0);
        assert.equal(healthValue.provider.state, "not configured");
        assert.equal(healthValue.backups.state, "not monitored");
        deniedOperationRequestId = randomUUID();
        const deniedOperation = await api(
          request(
            "/api/platform-admin/jobs/action",
            {
              action: "global.pause",
              reason: "Test denied operator safely",
              requestId: deniedOperationRequestId,
            },
            cookie,
          ),
        );
        assert.equal(deniedOperation.status, 403);
        assert.equal(
          (await api(request("/api/platform-admin/audit", undefined, cookie))).status,
          403,
        );
        assert.equal(
          (await api(request("/api/platform-admin/jobs", undefined, cookie))).status,
          403,
        );
        const wrongCode = validCode === "000001" ? "000002" : "000001";
        const wrongTotp = await api(
          request(
            "/api/platform-admin/session/open",
            { currentPassword: password, code: wrongCode },
            cookie,
          ),
        );
        assert.equal(wrongTotp.status, 403);
      });

      await t.test(
        "fresh MFA platform jobs grant gates redacted job reads, audited scoped controls and generation-safe retry",
        async () => {
          await owner.query(
            `INSERT INTO platform_admin_grants(user_id,permission,approval_reference,expires_at)
             VALUES($1,'platform.jobs.read','synthetic job read grant',$2),
               ($1,'platform.jobs.operate','synthetic job operations grant',$2),
               ($1,'platform.audit.read','synthetic platform audit grant',$2)`,
            [userId, new Date(Date.now() + 60 * 60_000)],
          );
          jobsOrganizationId = randomUUID();
          const aggregateId = randomUUID();
          await inTenantTransaction(owner, jobsOrganizationId, (connection) =>
            connection.query(
              `INSERT INTO organizations(id,slug,name,timezone,preferences)
               VALUES($1,$2,'Synthetic job tenant','UTC','{}'::jsonb)`,
              [jobsOrganizationId, `job-${jobsOrganizationId.slice(0, 8)}`],
            ),
          );
          const makeJob = async (state, suffix, lastError = null) => {
            const outboxId = randomUUID();
            const jobId = randomUUID();
            const operationId = randomUUID();
            await inTenantTransaction(owner, jobsOrganizationId, (connection) =>
              connection.query(
                `INSERT INTO outbox(id,organization_id,kind,aggregate_id,payload)
                 VALUES($1,$2,$3,$4,jsonb_build_object('operationId',$5::uuid))`,
                [outboxId, jobsOrganizationId, `platform.test.${suffix}`, aggregateId, operationId],
              ),
            );
            await inOutboxTransaction(worker, jobsOrganizationId, "worker", async (connection) => {
              await connection.query(
                `INSERT INTO outbox_jobs(organization_id,outbox_id,id,consumer,event_kind,aggregate_id,operation_id,
                  event_created_at,state,due_at,expires_at,next_attempt_at,attempts,finished_at,last_error_code)
                 SELECT $1,$2,$3,'test.platform',o.kind,o.aggregate_id,$6,o.created_at,$4,
                  clock_timestamp()-interval '1 minute',clock_timestamp()+interval '7 days',clock_timestamp(),
                  CASE WHEN $4='dead' THEN 5 ELSE 0 END,
                  CASE WHEN $4='dead' THEN clock_timestamp() ELSE NULL END,$5
                 FROM outbox o WHERE o.id=$2`,
                [jobsOrganizationId, outboxId, jobId, state, lastError, operationId],
              );
            });
            if (state === "dead")
              await inOutboxTransaction(worker, jobsOrganizationId, "worker", (connection) =>
                connection.query(
                  `INSERT INTO outbox_job_attempts(organization_id,job_id,attempt_generation,attempt,fence,
                    started_at,finished_at,state,error_code)
                   VALUES($1,$2,0,5,5,clock_timestamp()-interval '1 minute',clock_timestamp(),'dead','attempts-exhausted')`,
                  [jobsOrganizationId, jobId],
                ),
              );
            return jobId;
          };
          const retryId = await makeJob("dead", "retry", "attempts-exhausted");
          const cancelId = await makeJob("queued", "cancel");
          const quarantineId = await makeJob("queued", "quarantine");
          const activeSession = await auth.api.getSession({ headers: new Headers({ cookie }) });
          assert.ok(activeSession);
          const piiReasonRequestId = randomUUID();
          await inTenantTransaction(runtime, "platform-admin", (connection) =>
            connection.query("SELECT bookslot_platform_job_denial_v1($1,$2,$3,$4,$5,$6,$7)", [
              userId,
              activeSession.session.id,
              "global.resume",
              null,
              null,
              "Contact account ops@example.test for details",
              piiReasonRequestId,
            ]),
          );
          const dbAuthorization = await inTenantTransaction(
            owner,
            "platform-admin",
            async (connection) =>
              connection.query(
                `SELECT bookslot_platform_admin_authorized($1,$2,'platform.jobs.read') AS allowed,
                  EXISTS(SELECT 1 FROM platform_admin_sessions s WHERE s.user_id=$1 AND s.auth_session_id=$2
                    AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
                    AND s.mfa_verified_at<=clock_timestamp() AND s.reauthenticated_at<=clock_timestamp()
                    AND s.mfa_verified_at>clock_timestamp()-interval '30 minutes'
                    AND s.reauthenticated_at>clock_timestamp()-interval '5 minutes') AS session_ok,
                  EXISTS(SELECT 1 FROM platform_admin_grants g WHERE g.user_id=$1 AND g.permission='platform.jobs.read'
                    AND g.revoked_at IS NULL AND g.expires_at>clock_timestamp()) AS grant_ok,
                  EXISTS(SELECT 1 FROM "user" u JOIN "twoFactor" t ON t."userId"=u.id
                    WHERE u.id=$1 AND u."twoFactorEnabled" AND t.verified IS TRUE) AS factor_ok`,
                [userId, activeSession.session.id],
              ),
            userId,
          );
          assert.equal(dbAuthorization.rows[0].allowed, true, JSON.stringify(dbAuthorization.rows));
          const page = await api(
            request(
              `/api/platform-admin/jobs?organizationId=${jobsOrganizationId}`,
              undefined,
              cookie,
            ),
          );
          assert.equal(page.status, 200, JSON.stringify(await page.clone().json()));
          const pageValue = await page.json();
          assert.equal(pageValue.globallyPaused, initialGlobalPaused);
          assert.ok(
            pageValue.jobs.some((job) => job.job_id === retryId),
            JSON.stringify({ retryId, count: pageValue.jobs.length }),
          );
          const retryProjection = pageValue.jobs.find((job) => job.job_id === retryId);
          assert.match(retryProjection.operation_id, /^[0-9a-f-]{36}$/i);
          assert.equal(typeof retryProjection.event_created_at, "string");
          assert.equal(typeof retryProjection.created_at, "string");
          assert.equal(retryProjection.tenant_paused, false);
          assert.equal(JSON.stringify(pageValue).includes('"payload"'), false);

          const operate = (action, organizationId, jobId, requestId = randomUUID()) =>
            api(
              request(
                "/api/platform-admin/jobs/action",
                {
                  action,
                  ...(organizationId ? { organizationId } : {}),
                  ...(jobId ? { jobId } : {}),
                  reason: `Test ${action} safely`,
                  requestId,
                },
                cookie,
              ),
            );
          const idempotentRequestId = randomUUID();
          for (const [action, organizationId, jobId] of [
            ["global.pause", undefined, undefined],
            ["global.resume", undefined, undefined],
            ["tenant.pause", jobsOrganizationId, undefined],
            ["tenant.resume", jobsOrganizationId, undefined],
            ["job.retry", jobsOrganizationId, retryId],
            ["job.cancel", jobsOrganizationId, cancelId],
            ["job.quarantine", jobsOrganizationId, quarantineId],
          ]) {
            const result = await operate(
              action,
              organizationId,
              jobId,
              action === "global.pause" ? idempotentRequestId : undefined,
            );
            assert.equal(
              result.status,
              200,
              `${action}: ${JSON.stringify(await result.clone().json())}`,
            );
            if (action === "tenant.pause") {
              const paused = await api(
                request(
                  `/api/platform-admin/jobs?organizationId=${jobsOrganizationId}`,
                  undefined,
                  cookie,
                ),
              );
              assert.equal(paused.status, 200);
              const pausedPage = await paused.json();
              assert.ok(pausedPage.jobs.every((job) => job.tenant_paused === true));
            }
          }
          const replay = await operate("global.pause", undefined, undefined, idempotentRequestId);
          assert.equal(replay.status, 200, "a duplicate request ID returns the prior operation");
          const globalState = await inOutboxTransaction(
            owner,
            randomUUID(),
            "operator",
            (connection) =>
              connection.query("SELECT paused FROM outbox_worker_control WHERE singleton=true"),
          );
          assert.equal(globalState.rows[0].paused, false, "duplicate did not reapply the mutation");
          const auditPage = await api(request("/api/platform-admin/audit", undefined, cookie));
          assert.equal(auditPage.status, 200, JSON.stringify(await auditPage.clone().json()));
          const auditValue = await auditPage.json();
          const ownActions = auditValue.events.filter((event) => event.actor_user_id === userId);
          assert.equal(ownActions.length, 9);
          assert.equal(ownActions.filter((event) => event.outcome === "applied").length, 7);
          assert.equal(ownActions.filter((event) => event.outcome === "denied").length, 2);
          assert.ok(ownActions.every((event) => event.permission === "platform.jobs.operate"));
          assert.ok(ownActions.every((event) => /^[0-9a-f-]{36}$/i.test(event.request_id)));
          assert.ok(ownActions.some((event) => event.before_state && event.after_state));
          assert.equal(
            ownActions.find((event) => event.request_id === deniedOperationRequestId)?.outcome,
            "denied",
          );
          assert.equal(
            ownActions.find((event) => event.request_id === piiReasonRequestId)?.reason,
            "[redacted]",
          );
          assert.equal(JSON.stringify(auditValue).includes('"payload"'), false);
          const retried = await inOutboxTransaction(
            owner,
            jobsOrganizationId,
            "operator",
            (connection) =>
              connection.query(
                "SELECT state,attempts,attempt_generation FROM outbox_jobs WHERE organization_id=$1 AND id=$2",
                [jobsOrganizationId, retryId],
              ),
          );
          assert.deepEqual(retried.rows[0], {
            state: "retry",
            attempts: 0,
            attempt_generation: 1,
          });
          const consumed = await processOutboxBatch(
            worker,
            {
              ready: true,
              supportsIdempotency: true,
              consumer: "test.platform",
              eventKinds: ["platform.test.retry"],
              async validate() {
                return "ready";
              },
              async execute() {
                return { status: "completed" };
              },
              async reconcile() {
                return { status: "absent" };
              },
            },
            {
              organizationId: jobsOrganizationId,
              approvedTenants: [jobsOrganizationId],
              workerId: randomUUID(),
              batchSize: 4,
              concurrency: 1,
              clock: () => Date.now() + 60_000,
            },
          );
          assert.equal(consumed.completed, 1, JSON.stringify(consumed));
          const jobs = await inOutboxTransaction(
            owner,
            jobsOrganizationId,
            "operator",
            (connection) =>
              connection.query(
                "SELECT id,state,attempts,attempt_generation FROM outbox_jobs WHERE organization_id=$1 ORDER BY id",
                [jobsOrganizationId],
              ),
          );
          assert.deepEqual(
            Object.fromEntries(
              jobs.rows.map((job) => [job.id, [job.state, job.attempts, job.attempt_generation]]),
            ),
            {
              [retryId]: ["completed", 1, 1],
              [cancelId]: ["cancelled", 0, 0],
              [quarantineId]: ["quarantined", 0, 0],
            },
          );
          const attempts = await inOutboxTransaction(
            owner,
            jobsOrganizationId,
            "operator",
            (connection) =>
              connection.query(
                "SELECT count(*)::int AS n FROM outbox_job_attempts WHERE organization_id=$1 AND job_id=$2",
                [jobsOrganizationId, retryId],
              ),
          );
          assert.equal(
            attempts.rows[0].n,
            2,
            "old and retry-generation attempt evidence both survive",
          );
          assert.equal(
            (
              await owner.query(
                "SELECT count(*)::int AS n FROM platform_admin_job_actions WHERE actor_user_id=$1",
                [userId],
              )
            ).rows[0].n,
            7,
          );
          await assert.rejects(
            runtime.query("SELECT id FROM outbox_jobs WHERE organization_id=$1", [
              jobsOrganizationId,
            ]),
            (error) => error?.code === "42501",
          );
          await assert.rejects(
            runtime.query("SELECT id FROM platform_admin_job_actions"),
            (error) => error?.code === "42501",
          );
          await assert.rejects(
            runtime.query("SELECT id FROM platform_admin_denied_actions"),
            (error) => error?.code === "42501",
          );
        },
      );

      await t.test(
        "recent reauthentication expires and can be refreshed with the password",
        async () => {
          const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
          assert.ok(session);
          const identity = {
            userId: session.user.id,
            sessionId: session.session.id,
            expiresAt: new Date(session.session.expiresAt).getTime(),
            revoked: false,
          };
          await assert.rejects(
            platformHealth(runtime, identity, Date.now() + 6 * 60_000),
            (error) => error?.name === "AccessDenied",
          );
          const failed = await api(
            request(
              "/api/platform-admin/session/reauth",
              { currentPassword: "  Incorrect operator password 123  " },
              cookie,
            ),
          );
          assert.equal(failed.status, 403);
          const refreshed = await api(
            request("/api/platform-admin/session/reauth", { currentPassword: password }, cookie),
          );
          assert.equal(refreshed.status, 200, JSON.stringify(await refreshed.clone().json()));
          assert.equal((await refreshed.json()).audience, "platform-admin");
          const disable = await api(request("/api/auth/two-factor/disable", { password }, cookie));
          assert.equal(disable.status, 409);
          assert.equal((await disable.json()).error, "PLATFORM_ADMIN_MFA_REQUIRED");
          await assert.rejects(
            owner.query('UPDATE "user" SET "twoFactorEnabled"=false WHERE id=$1', [userId]),
            (error) =>
              error?.code === "23514" && error?.constraint === "platform_admin_mfa_required",
          );
          await owner.query(
            "UPDATE platform_admin_grants SET granted_at=clock_timestamp()-interval '2 hours',expires_at=clock_timestamp()-interval '1 hour' WHERE user_id=$1",
            [userId],
          );
          assert.equal(
            (await api(request("/api/platform-admin/health", undefined, cookie))).status,
            403,
          );
          await owner.query(
            "UPDATE platform_admin_grants SET granted_at=clock_timestamp(),expires_at=clock_timestamp()+interval '1 hour' WHERE user_id=$1",
            [userId],
          );
        },
      );

      await t.test(
        "closing or revoking the independent grant removes privileged access",
        async () => {
          const closed = await api(request("/api/platform-admin/session/close", {}, cookie));
          assert.equal(closed.status, 200);
          assert.deepEqual(await closed.json(), { closed: true });
          assert.equal(
            (await api(request("/api/platform-admin/health", undefined, cookie))).status,
            403,
          );
          await owner.query(
            "UPDATE platform_admin_grants SET revoked_at=clock_timestamp() WHERE user_id=$1",
            [userId],
          );
          assert.equal(await platformAdminMfaRequiredForUser(runtime, userId), false);
          assert.equal(
            (await api(request("/api/platform-admin/session", undefined, cookie))).status,
            403,
          );
        },
      );
    } finally {
      if (typeof initialGlobalPaused === "boolean")
        await inOutboxTransaction(owner, randomUUID(), "operator", (connection) =>
          connection.query(
            "UPDATE outbox_worker_control SET paused=$1,updated_at=clock_timestamp() WHERE singleton=true",
            [initialGlobalPaused],
          ),
        );
      if (userId)
        await owner.query("DELETE FROM platform_admin_job_actions WHERE actor_user_id=$1", [
          userId,
        ]);
      if (userId)
        await owner.query("DELETE FROM platform_admin_denied_actions WHERE actor_user_id=$1", [
          userId,
        ]);
      const cleanup = [userId, unenrolledUserId].filter(Boolean);
      if (cleanup.length)
        await owner.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [cleanup]);
      await runtime.end();
      await worker.end();
      await owner.end();
    }
  },
);
