import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { migrateTestDatabase } from "../tools/migrate-test-database.mjs";
import { createAuth } from "../src/server/auth.ts";
import { createApi } from "../src/server/api.ts";
import {
  accountExportGrantActive,
  processAccountDeletionBatch,
} from "../src/server/account-data.ts";
import { syntheticAuthInbox } from "./auth-inbox.mjs";
import { inTenantTransaction } from "../src/server/transaction.ts";

try {
  process.loadEnvFile(".env.test-jobs.local");
} catch (error) {
  if (error.code !== "ENOENT") throw new Error("Unable to read local test worker configuration");
}

test(
  "account data: real PostgreSQL exports, deletion proof, owner guard, cancellation, restricted worker and retained workspace records",
  { skip: !process.env.DATABASE_TEST_MIGRATOR_URL && "Disposable DB roles required" },
  async (t) => {
    await migrateTestDatabase();
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    t.after(() => t.mock.timers.reset());
    const owner = new Pool({ connectionString: process.env.DATABASE_TEST_MIGRATOR_URL, max: 3 }),
      runtime = new Pool({ connectionString: process.env.DATABASE_TEST_URL, max: 4 }),
      worker = new Pool({ connectionString: process.env.BOOKSLOT_TEST_JOB_WORKER_URL, max: 2 });
    const origin = "http://localhost:3100",
      email = `account-data-${randomUUID()}@example.test`,
      password = "  Synthetic account data password 123  ",
      inbox = syntheticAuthInbox(),
      workspaceId = randomUUID(),
      foreignWorkspaceId = randomUUID(),
      managerId = randomUUID();
    let userId = "",
      cookie = "",
      deletionRequestId = "";
    const auth = createAuth(runtime, {
        baseURL: origin,
        secret: randomBytes(48).toString("hex"),
        delivery: inbox,
      }),
      api = createApi(runtime, auth, origin),
      post = (path, body, sessionCookie = "") =>
        api(
          new Request(origin + path, {
            method: "POST",
            headers: {
              origin,
              "content-type": "application/json",
              ...(sessionCookie ? { cookie: sessionCookie } : {}),
            },
            body: JSON.stringify(body),
          }),
        ),
      activeCookies = (response) =>
        response.headers
          .getSetCookie()
          .map((value) => value.split(";")[0])
          .join("; "),
      login = async () => {
        t.mock.timers.tick(11_000);
        const response = await post("/api/auth/sign-in/email", { email, password });
        return response;
      };
    try {
      await t.test("deletion worker has only purpose-role and column-level access", async () => {
        const role = (
          await worker.query(`
            SELECT r.rolsuper,r.rolbypassrls,r.rolcreatedb,r.rolcreaterole,
              has_column_privilege(current_user,'account_deletion_requests','id','SELECT') AS id_read,
              has_column_privilege(current_user,'account_deletion_requests','state','SELECT') AS state_read,
              has_column_privilege(current_user,'account_deletion_requests','execute_after','SELECT') AS due_read,
              has_table_privilege(current_user,'account_deletion_requests','SELECT') AS table_read,
              has_table_privilege(current_user,'appointments','SELECT') AS appointment_read,
              has_function_privilege(current_user,'bookslot_finalize_account_deletion(uuid,timestamptz)','EXECUTE') AS finalize
            FROM pg_roles r WHERE r.rolname=current_user
          `)
        ).rows[0];
        const memberships = (
          await worker.query(`
            SELECT g.rolname FROM pg_auth_members m JOIN pg_roles g ON g.oid=m.roleid
            WHERE m.member=(SELECT oid FROM pg_roles WHERE rolname=current_user) ORDER BY g.rolname
          `)
        ).rows.map((row) => row.rolname);
        assert.deepEqual(role, {
          rolsuper: false,
          rolbypassrls: false,
          rolcreatedb: false,
          rolcreaterole: false,
          id_read: true,
          state_read: true,
          due_read: true,
          table_read: false,
          appointment_read: false,
          finalize: true,
        });
        assert.deepEqual(memberships, ["bookslot_job_worker"]);
      });

      assert.equal(
        (await post("/api/auth/sign-up/email", { email, password, name: "Synthetic export owner" }))
          .status,
        200,
      );
      userId = (await owner.query('SELECT id FROM "user" WHERE email=$1', [email])).rows[0].id;
      const verification = inbox.take("verification", email),
        verificationToken = new URLSearchParams(new URL(verification.url).hash.slice(1)).get(
          "verify",
        );
      assert.ok(verificationToken);
      assert.equal(
        (await post("/api/account/verify-email", { email, token: verificationToken })).status,
        200,
      );
      const signedIn = await login();
      assert.equal(signedIn.status, 200);
      cookie = activeCookies(signedIn);
      assert.ok(cookie);

      await owner.query(
        `INSERT INTO "user"(id,name,email,"emailVerified") VALUES($1,'Synthetic retained workspace owner',$2,true)`,
        [managerId, `${managerId}@example.test`],
      );
      await owner.query(
        `INSERT INTO organizations(id,slug,name,timezone,preferences) VALUES($1,$2,'Account data retained workspace','UTC','{}'),($3,$4,'Foreign export workspace','UTC','{}')`,
        [workspaceId, `retain-${workspaceId}`, foreignWorkspaceId, `foreign-${foreignWorkspaceId}`],
      );
      await owner.query(
        `INSERT INTO memberships(organization_id,user_id,role,active) VALUES($1,$2,'owner',true),($1,$3,'manager',true),($4,$3,'owner',true)`,
        [workspaceId, userId, managerId, foreignWorkspaceId],
      );

      await t.test(
        "fresh password proof issues a short-lived, session-bound export limited to readable workspaces",
        async () => {
          const denied = await post(
            "/api/account/export/start",
            { password: "  Wrong account data password 456  " },
            cookie,
          );
          assert.equal(denied.status, 403);
          const response = await post("/api/account/export/start", { password }, cookie);
          assert.equal(response.status, 200);
          const exported = await response.json();
          assert.equal(exported.workspaces.length, 1);
          assert.equal(exported.workspaces[0].id, workspaceId);
          assert.ok(
            !JSON.stringify(exported).match(
              /accessToken|refreshToken|idToken|backupCodes|password|token_hash/i,
            ),
          );
          const hash = createHash("sha256").update(exported.token).digest("hex"),
            stored = (
              await owner.query(
                "SELECT token_hash,user_id,session_id FROM account_export_grants WHERE token_hash=$1",
                [hash],
              )
            ).rows[0];
          assert.ok(stored);
          assert.notEqual(stored.token_hash, exported.token);
          assert.equal(stored.user_id, userId);
          assert.equal(
            await accountExportGrantActive(runtime, {
              userId,
              sessionId: stored.session_id,
              token: exported.token,
            }),
            true,
          );
          const page = await post(
            "/api/account/export/page",
            { token: exported.token, workspaceId, kind: "appointments" },
            cookie,
          );
          assert.equal(page.status, 200);
          assert.deepEqual((await page.json()).appointments, []);
          const foreign = await post(
            "/api/account/export/page",
            { token: exported.token, workspaceId: foreignWorkspaceId, kind: "customers" },
            cookie,
          );
          assert.equal(foreign.status, 404);
          assert.equal(
            await accountExportGrantActive(runtime, {
              userId,
              sessionId: stored.session_id,
              token: exported.token,
              now: Date.now() + 16 * 60_000,
            }),
            false,
          );
        },
      );

      const firstReceipt = randomBytes(32).toString("base64url"),
        firstOperation = randomUUID(),
        requestBody = {
          operationId: firstOperation,
          receipt: firstReceipt,
          password,
          acknowledgeSharedData: true,
        };
      await t.test(
        "deletion request is proof-gated and idempotent; the last active owner cannot confirm it",
        async () => {
          const denied = await post(
            "/api/account/deletion/request",
            { ...requestBody, acknowledgeSharedData: false },
            cookie,
          );
          assert.equal(denied.status, 400);
          const response = await post("/api/account/deletion/request", requestBody, cookie);
          assert.equal(response.status, 200);
          const result = await response.json();
          deletionRequestId = result.requestId;
          assert.equal(result.state, "requested");
          const duplicate = await post("/api/account/deletion/request", requestBody, cookie);
          assert.deepEqual(await duplicate.json(), result);
          const ownerRows = await inTenantTransaction(
            runtime,
            "user-list",
            async (connection) =>
              (
                await connection.query(
                  "SELECT organization_id,role FROM memberships WHERE user_id=$1 AND active AND role='owner' ORDER BY organization_id LIMIT 1",
                  [userId],
                )
              ).rows,
            userId,
          );
          assert.equal(ownerRows.length, 1);
          const ownerBlocked = await post(
            "/api/account/deletion/confirm",
            {
              requestId: deletionRequestId,
              receipt: firstReceipt,
              password,
              acknowledgeConsequences: true,
            },
            cookie,
          );
          assert.equal(ownerBlocked.status, 409, JSON.stringify(await ownerBlocked.clone().json()));
          assert.match((await ownerBlocked.json()).error, /transfer or close/i);
          assert.equal(
            (
              await (
                await post("/api/account/deletion/status", { requestId: deletionRequestId }, cookie)
              ).json()
            ).state,
            "requested",
          );
        },
      );

      // Model the already implemented ownership transfer. The original owner retains manager access until deletion.
      await owner.query(
        "UPDATE memberships SET role='owner' WHERE organization_id=$1 AND user_id=$2",
        [workspaceId, managerId],
      );
      await owner.query(
        "UPDATE memberships SET role='manager' WHERE organization_id=$1 AND user_id=$2",
        [workspaceId, userId],
      );
      const cancelledRequest = await post("/api/account/deletion/cancel", {
        receipt: firstReceipt,
      });
      assert.equal(cancelledRequest.status, 200);
      assert.equal((await cancelledRequest.json()).state, "cancelled");
      const receipt = randomBytes(32).toString("base64url"),
        operationId = randomUUID(),
        request = await post(
          "/api/account/deletion/request",
          { operationId, receipt, password, acknowledgeSharedData: true },
          cookie,
        );
      assert.equal(request.status, 200);
      const requestData = await request.json();
      const queued = await post(
        "/api/account/deletion/confirm",
        {
          requestId: requestData.requestId,
          receipt,
          password,
          acknowledgeConsequences: true,
        },
        cookie,
      );
      assert.equal(queued.status, 200);
      const scheduled = await queued.json();
      assert.equal(scheduled.state, "queued");
      deletionRequestId = requestData.requestId;
      const receiptStatus = await post("/api/account/deletion/status", { receipt });
      assert.equal(receiptStatus.status, 200);
      assert.equal((await receiptStatus.json()).state, "queued");
      await assert.rejects(
        () =>
          runtime.query("SELECT bookslot_finalize_account_deletion($1,$2)", [
            scheduled.requestId,
            new Date(scheduled.executeAt + 1),
          ]),
        (error) => error.code === "42501",
      );
      assert.equal(await auth.api.getSession({ headers: new Headers({ cookie }) }), null);
      const blockedLogin = await login();
      assert.equal(blockedLogin.status, 409);
      assert.equal(
        await accountExportGrantActive(runtime, {
          userId,
          sessionId: "invalid-session",
          token: "A".repeat(43),
        }),
        false,
      );
      const execution = await processAccountDeletionBatch(worker, {
        workerId: randomUUID(),
        now: scheduled.executeAt + 1,
        batchSize: 20,
      });
      assert.ok(
        execution.results.some(
          (result) => result.requestId === scheduled.requestId && result.status === "completed",
        ),
      );
      const identity = (
        await owner.query('SELECT name,email,"emailVerified",image FROM "user" WHERE id=$1', [
          userId,
        ])
      ).rows[0];
      assert.deepEqual(identity, {
        name: "Deleted account",
        email: `deleted+${userId.replaceAll("-", "")}@deleted.invalid`,
        emailVerified: false,
        image: null,
      });
      assert.equal(
        (await owner.query('SELECT count(*)::int AS n FROM account WHERE "userId"=$1', [userId]))
          .rows[0].n,
        0,
      );
      assert.equal(
        (await owner.query('SELECT count(*)::int AS n FROM session WHERE "userId"=$1', [userId]))
          .rows[0].n,
        0,
      );
      assert.equal(
        (
          await owner.query('SELECT count(*)::int AS n FROM "twoFactor" WHERE "userId"=$1', [
            userId,
          ])
        ).rows[0].n,
        0,
      );
      assert.equal(
        (
          await owner.query(
            "SELECT count(*)::int AS n FROM memberships WHERE organization_id=$1 AND user_id=$2",
            [workspaceId, userId],
          )
        ).rows[0].n,
        0,
      );
      assert.equal(
        (
          await owner.query("SELECT count(*)::int AS n FROM organizations WHERE id=$1", [
            workspaceId,
          ])
        ).rows[0].n,
        1,
      );
      assert.equal(
        (
          await owner.query(
            "SELECT role FROM memberships WHERE organization_id=$1 AND user_id=$2",
            [workspaceId, managerId],
          )
        ).rows[0].role,
        "owner",
      );
      assert.equal(
        (
          await owner.query(
            "SELECT event FROM account_deletion_events WHERE request_id=$1 ORDER BY occurred_at,id",
            [scheduled.requestId],
          )
        ).rows.at(-1).event,
        "completed",
      );

      const signupAgain = await post("/api/auth/sign-up/email", {
        email: email.toUpperCase(),
        password,
        name: "Fresh re-registration",
      });
      assert.equal(signupAgain.status, 200);
      const freshId = (await owner.query('SELECT id FROM "user" WHERE email=$1', [email])).rows[0]
        .id;
      assert.notEqual(freshId, userId);
      assert.equal(
        (
          await owner.query("SELECT count(*)::int AS n FROM memberships WHERE user_id=$1", [
            freshId,
          ])
        ).rows[0].n,
        0,
      );
    } finally {
      if (userId)
        await owner.query(
          "DELETE FROM account_deletion_events WHERE request_id IN (SELECT id FROM account_deletion_requests WHERE user_id=$1)",
          [userId],
        );
      if (userId)
        await owner.query("DELETE FROM account_deletion_requests WHERE user_id=$1", [userId]);
      await owner.query("DELETE FROM memberships WHERE organization_id=ANY($1::uuid[])", [
        [workspaceId, foreignWorkspaceId],
      ]);
      await owner.query("DELETE FROM organizations WHERE id=ANY($1::uuid[])", [
        [workspaceId, foreignWorkspaceId],
      ]);
      await owner.query('DELETE FROM "user" WHERE id=ANY($1::text[]) OR email=$2', [
        [userId, managerId].filter(Boolean),
        email,
      ]);
      await worker.end();
      await runtime.end();
      await owner.end();
    }
  },
);
