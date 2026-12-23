import { createHash, randomBytes, randomUUID } from "node:crypto";
import { rows, BookingFailure } from "./booking-contract.ts";
import {
  inTenantTransaction,
  type TransactionConnection,
  type TransactionPool,
} from "./transaction.ts";
import {
  isRecord,
  onlyKeys,
  readBoundedJson,
  RequestBudget,
  RequestRejected,
  sessionIsCurrent,
} from "./request-guard.ts";
import type { Authentication } from "./api.ts";
import { appointmentDirectoryPage } from "./appointment-queries.ts";
import { customerDirectoryPage } from "./customer-queries.ts";
import { AccessDenied } from "./authorization.ts";

const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const receipt = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
const digest = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const privateJson = (value: unknown, status = 200) =>
  Response.json(value, {
    status,
    headers: {
      "cache-control": "no-store, private",
      pragma: "no-cache",
      "x-content-type-options": "nosniff",
    },
  });
const bad = (status: number, message: string) => privateJson({ error: message }, status);
const userTransaction = <T>(
  pool: TransactionPool,
  userId: string,
  work: (connection: TransactionConnection) => Promise<T>,
) => inTenantTransaction(pool, "user-list", work, userId);

export type DeletionState = "requested" | "queued" | "completed" | "cancelled" | "blocked";
export type DeletionResult = { requestId: string; state: DeletionState; executeAt: number | null };

export async function accountCredentialFingerprint(pool: TransactionPool, userId: string) {
  return userTransaction(pool, userId, async (connection) => {
    const [account] = await rows<{ password: string | null }>(
      connection,
      `SELECT password FROM account WHERE "userId"=$1 AND "providerId"='credential' FOR SHARE`,
      [userId],
    );
    return account?.password || null;
  });
}

async function unchangedCredential(
  connection: TransactionConnection,
  userId: string,
  fingerprint: string,
) {
  const [account] = await rows<{ password: string | null }>(
    connection,
    `SELECT password FROM account WHERE "userId"=$1 AND "providerId"='credential' FOR UPDATE`,
    [userId],
  );
  if (!account?.password || account.password !== fingerprint)
    throw new RequestRejected(
      409,
      "Your account credentials changed. Sign in again before continuing.",
    );
}

export async function requestAccountDeletion(
  pool: TransactionPool,
  input: {
    userId: string;
    operationId: string;
    receipt: string;
    fingerprint: string;
    now?: number;
  },
): Promise<DeletionResult> {
  if (!uuid(input.operationId) || !receipt(input.receipt) || !input.fingerprint)
    throw new RequestRejected(400, "Check the deletion request details.");
  const now = input.now ?? Date.now(),
    receiptHash = digest(input.receipt),
    requestHash = digest(
      `${input.userId}\n${input.operationId}\n${receiptHash}\nshared-workspace-records-retained-v1`,
    );
  return userTransaction(pool, input.userId, async (connection) => {
    await unchangedCredential(connection, input.userId, input.fingerprint);
    await connection.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('bookslot.account.deletion:'||$1,0))",
      [input.userId],
    );
    const [existing] = await rows<{
      id: string;
      state: DeletionState;
      execute_after: Date | null;
      request_hash: string;
      receipt_hash: string;
    }>(
      connection,
      `SELECT id,state,execute_after,request_hash,receipt_hash FROM account_deletion_requests WHERE user_id=$1 AND operation_id=$2 FOR UPDATE`,
      [input.userId, input.operationId],
    );
    if (existing) {
      if (existing.request_hash !== requestHash || existing.receipt_hash !== receiptHash)
        throw new RequestRejected(
          409,
          "This deletion request was already submitted with different details.",
        );
      return {
        requestId: existing.id,
        state: existing.state,
        executeAt: existing.execute_after ? new Date(existing.execute_after).getTime() : null,
      };
    }
    const [open] = await rows<{ id: string; state: DeletionState; execute_after: Date | null }>(
      connection,
      `SELECT id,state,execute_after FROM account_deletion_requests WHERE user_id=$1 AND state IN ('requested','queued') FOR UPDATE`,
      [input.userId],
    );
    if (open) throw new RequestRejected(409, "An account deletion request is already active.");
    const id = randomUUID();
    await connection.query(
      `INSERT INTO account_deletion_requests(id,user_id,operation_id,request_hash,receipt_hash,state,created_at)
       VALUES($1,$2,$3,$4,$5,'requested',$6)`,
      [id, input.userId, input.operationId, requestHash, receiptHash, new Date(now)],
    );
    await connection.query(
      "INSERT INTO account_deletion_events(request_id,event,occurred_at) VALUES($1,'requested',$2)",
      [id, new Date(now)],
    );
    return { requestId: id, state: "requested", executeAt: null };
  });
}

export async function confirmAccountDeletion(
  pool: TransactionPool,
  input: {
    userId: string;
    requestId: string;
    receipt: string;
    fingerprint: string;
    now?: number;
    graceMs?: number;
  },
): Promise<DeletionResult> {
  if (!uuid(input.requestId) || !receipt(input.receipt) || !input.fingerprint)
    throw new RequestRejected(400, "Check the deletion confirmation details.");
  const now = input.now ?? Date.now(),
    graceMs = input.graceMs ?? 24 * 60 * 60_000;
  if (!Number.isInteger(graceMs) || graceMs < 60_000 || graceMs > 7 * 86400_000)
    throw new RequestRejected(400, "Deletion timing is unavailable.");
  return userTransaction(pool, input.userId, async (connection) => {
    await unchangedCredential(connection, input.userId, input.fingerprint);
    const [request] = await rows<{
      id: string;
      state: DeletionState;
      receipt_hash: string;
      execute_after: Date | null;
    }>(
      connection,
      `SELECT id,state,receipt_hash,execute_after FROM account_deletion_requests WHERE id=$1 AND user_id=$2 FOR UPDATE`,
      [input.requestId, input.userId],
    );
    if (!request || request.receipt_hash !== digest(input.receipt))
      throw new RequestRejected(404, "The deletion request is unavailable.");
    if (request.state === "queued")
      return {
        requestId: request.id,
        state: request.state,
        executeAt: new Date(request.execute_after!).getTime(),
      };
    if (request.state !== "requested")
      throw new RequestRejected(409, "This deletion request can no longer be confirmed.");
    const owners = await rows<{ organization_id: string }>(
      connection,
      `SELECT organization_id FROM memberships WHERE user_id=$1 AND active AND role='owner' ORDER BY organization_id LIMIT 1`,
      [input.userId],
    );
    if (owners.length)
      throw new RequestRejected(
        409,
        "Transfer or close every workspace you own before confirming account deletion.",
      );
    const executeAt = now + graceMs;
    await connection.query(
      `UPDATE account_deletion_requests SET state='queued',confirmed_at=$2,execute_after=$3 WHERE id=$1`,
      [request.id, new Date(now), new Date(executeAt)],
    );
    await connection.query(
      "INSERT INTO account_deletion_events(request_id,event,occurred_at) VALUES($1,'confirmed',$2)",
      [request.id, new Date(now)],
    );
    await connection.query(`DELETE FROM session WHERE "userId"=$1`, [input.userId]);
    return { requestId: request.id, state: "queued", executeAt };
  });
}

export async function cancelAccountDeletion(
  pool: TransactionPool,
  token: string,
  now = Date.now(),
) {
  if (!receipt(token)) throw new RequestRejected(404, "The deletion request is unavailable.");
  const tokenHash = digest(token);
  const connection = await pool.connect();
  let began = false,
    broken: Error | undefined;
  try {
    await connection.query("BEGIN");
    began = true;
    await connection.query("SET LOCAL statement_timeout='10s'");
    await connection.query("SET LOCAL lock_timeout='3s'");
    await connection.query("SELECT set_config('bookslot.deletion_receipt_hash',$1,true)", [
      tokenHash,
    ]);
    const [request] = await rows<{
      id: string;
      state: DeletionState;
      user_id: string;
      execute_after: Date | null;
    }>(
      connection,
      `SELECT id,state,user_id,execute_after FROM account_deletion_requests WHERE receipt_hash=$1 FOR UPDATE`,
      [tokenHash],
    );
    if (
      !request ||
      !["requested", "queued"].includes(request.state) ||
      (request.execute_after && new Date(request.execute_after).getTime() <= now)
    )
      throw new RequestRejected(
        404,
        "The deletion request is unavailable or its grace period ended.",
      );
    await connection.query("SELECT set_config('bookslot.user_id',$1,true)", [request.user_id]);
    await connection.query(
      `UPDATE account_deletion_requests SET state='cancelled',cancelled_at=$2,receipt_hash=repeat('0',64) WHERE id=$1`,
      [request.id, new Date(now)],
    );
    await connection.query(
      "INSERT INTO account_deletion_events(request_id,event,occurred_at) VALUES($1,'cancelled',$2)",
      [request.id, new Date(now)],
    );
    await connection.query("COMMIT");
    return { requestId: request.id, state: "cancelled" as const };
  } catch (error) {
    if (began) {
      try {
        await connection.query("ROLLBACK");
      } catch {
        broken = new Error("Account deletion cancellation rollback failed");
      }
    } else broken = new Error("Account deletion cancellation transaction could not begin");
    throw error;
  } finally {
    connection.release(broken);
  }
}

export async function readAccountDeletionStatus(
  pool: TransactionPool,
  userId: string,
  requestId: string,
) {
  if (!uuid(requestId)) throw new RequestRejected(400, "Check the deletion request.");
  return userTransaction(pool, userId, async (connection) => {
    const [request] = await rows<{
      id: string;
      state: DeletionState;
      created_at: Date;
      execute_after: Date | null;
      cancelled_at: Date | null;
      completed_at: Date | null;
    }>(
      connection,
      `SELECT id,state,created_at,execute_after,cancelled_at,completed_at FROM account_deletion_requests WHERE id=$1 AND user_id=$2`,
      [requestId, userId],
    );
    if (!request) throw new RequestRejected(404, "The deletion request is unavailable.");
    const events = await rows<{ event: string; occurred_at: Date }>(
      connection,
      `SELECT event,occurred_at FROM account_deletion_events WHERE request_id=$1 ORDER BY occurred_at,id`,
      [requestId],
    );
    return {
      requestId: request.id,
      state: request.state,
      createdAt: new Date(request.created_at).getTime(),
      executeAt: request.execute_after ? new Date(request.execute_after).getTime() : null,
      cancelledAt: request.cancelled_at ? new Date(request.cancelled_at).getTime() : null,
      completedAt: request.completed_at ? new Date(request.completed_at).getTime() : null,
      events: events.map((event) => ({
        type: event.event,
        at: new Date(event.occurred_at).getTime(),
      })),
    };
  });
}

export async function readAccountDeletionReceiptStatus(pool: TransactionPool, token: string) {
  if (!receipt(token)) throw new RequestRejected(404, "The deletion receipt is unavailable.");
  const connection = await pool.connect();
  let began = false,
    broken: Error | undefined;
  try {
    await connection.query("BEGIN");
    began = true;
    await connection.query("SET LOCAL statement_timeout='10s'");
    await connection.query("SET LOCAL lock_timeout='3s'");
    await connection.query("SELECT set_config('bookslot.deletion_receipt_hash',$1,true)", [
      digest(token),
    ]);
    const [request] = await rows<{
      id: string;
      user_id: string;
      state: DeletionState;
      created_at: Date;
      execute_after: Date | null;
      cancelled_at: Date | null;
      completed_at: Date | null;
    }>(
      connection,
      "SELECT id,user_id,state,created_at,execute_after,cancelled_at,completed_at FROM account_deletion_requests WHERE receipt_hash=$1",
      [digest(token)],
    );
    if (!request) throw new RequestRejected(404, "The deletion receipt is unavailable.");
    await connection.query("SELECT set_config('bookslot.user_id',$1,true)", [request.user_id]);
    const events = await rows<{ event: string; occurred_at: Date }>(
      connection,
      "SELECT event,occurred_at FROM account_deletion_events WHERE request_id=$1 ORDER BY occurred_at,id",
      [request.id],
    );
    await connection.query("COMMIT");
    return {
      requestId: request.id,
      state: request.state,
      createdAt: new Date(request.created_at).getTime(),
      executeAt: request.execute_after ? new Date(request.execute_after).getTime() : null,
      cancelledAt: request.cancelled_at ? new Date(request.cancelled_at).getTime() : null,
      completedAt: request.completed_at ? new Date(request.completed_at).getTime() : null,
      events: events.map((event) => ({
        type: event.event,
        at: new Date(event.occurred_at).getTime(),
      })),
    };
  } catch (error) {
    if (began) {
      try {
        await connection.query("ROLLBACK");
      } catch {
        broken = new Error("Account deletion receipt status rollback failed");
      }
    } else broken = new Error("Account deletion receipt status transaction could not begin");
    throw error;
  } finally {
    connection.release(broken);
  }
}

export async function accountDeletionIsQueued(pool: TransactionPool, userId: string) {
  return userTransaction(pool, userId, async (connection) => {
    const [request] = await rows<{ active: boolean }>(
      connection,
      `SELECT true AS active FROM account_deletion_requests WHERE user_id=$1 AND state='queued' LIMIT 1`,
      [userId],
    );
    return Boolean(request);
  });
}

export async function accountDeletionEmailIsQueued(pool: TransactionPool, email: string) {
  const normalized = email.trim().toLowerCase();
  const [user] = await inTenantTransaction(pool, "auth-signin", (connection) =>
    rows<{ id: string }>(connection, `SELECT id FROM "user" WHERE email=$1 LIMIT 1`, [normalized]),
  );
  return user ? accountDeletionIsQueued(pool, user.id) : false;
}

export async function createAccountExportGrant(
  pool: TransactionPool,
  input: { userId: string; sessionId: string; now?: number },
) {
  const now = input.now ?? Date.now(),
    token = randomBytes(32).toString("base64url"),
    tokenHash = digest(token);
  const result = await userTransaction(pool, input.userId, async (connection) => {
    await connection.query(
      `UPDATE account_export_grants SET revoked_at=$2 WHERE user_id=$1 AND session_id=$3 AND revoked_at IS NULL`,
      [input.userId, new Date(now), input.sessionId],
    );
    await connection.query(
      `INSERT INTO account_export_grants(token_hash,user_id,session_id,created_at,expires_at) VALUES($1,$2,$3,$4,$5)`,
      [tokenHash, input.userId, input.sessionId, new Date(now), new Date(now + 15 * 60_000)],
    );
    const workspaces = await rows<{ id: string; name: string; role: string }>(
      connection,
      `SELECT o.id::text AS id,o.name,m.role FROM organizations o JOIN memberships m ON m.organization_id=o.id WHERE m.user_id=$1 AND m.active ORDER BY o.created_at,o.id LIMIT 500`,
      [input.userId],
    );
    return workspaces;
  });
  return { token, expiresAt: now + 15 * 60_000, workspaces: result };
}

export async function accountExportGrantActive(
  pool: TransactionPool,
  input: { userId: string; sessionId: string; token: string; now?: number },
) {
  if (!receipt(input.token)) return false;
  return userTransaction(pool, input.userId, async (connection) => {
    const [grant] = await rows<{ active: boolean }>(
      connection,
      `SELECT true AS active FROM account_export_grants WHERE token_hash=$1 AND user_id=$2 AND session_id=$3 AND revoked_at IS NULL AND expires_at>$4`,
      [digest(input.token), input.userId, input.sessionId, new Date(input.now ?? Date.now())],
    );
    return Boolean(grant);
  });
}

async function verifyPassword(auth: Authentication, request: Request, value: unknown) {
  if (typeof value !== "string" || value.length < 12 || value.length > 128 || !value.trim())
    throw new RequestRejected(400, "Enter your current password.");
  if (!auth.api.verifyPassword)
    throw new RequestRejected(503, "Password confirmation is unavailable.");
  let response: Response;
  try {
    response = await auth.api.verifyPassword({
      headers: request.headers,
      body: { password: value },
      asResponse: true,
    });
  } catch {
    throw new RequestRejected(403, "Password confirmation failed.");
  }
  if (!response.ok)
    throw new RequestRejected(
      response.status >= 500 ? 503 : 403,
      response.status >= 500
        ? "Password confirmation is unavailable."
        : "Password confirmation failed.",
    );
  const result: unknown = await response.json();
  if (!isRecord(result) || result["status"] !== true)
    throw new RequestRejected(403, "Password confirmation failed.");
}

export function createAccountDataHandler(
  pool: TransactionPool,
  auth: Authentication,
  origin: string,
) {
  const budget = new RequestBudget();
  return async (request: Request): Promise<Response> => {
    try {
      const path = new URL(request.url).pathname;
      if (
        ![
          "/api/account/deletion/request",
          "/api/account/deletion/confirm",
          "/api/account/deletion/cancel",
          "/api/account/deletion/status",
          "/api/account/export/start",
          "/api/account/export/page",
        ].includes(path)
      )
        return bad(404, "Not found");
      if (request.method !== "POST") return bad(405, "Method not allowed");
      if (request.headers.get("origin") !== origin) return bad(403, "Untrusted origin");
      const input = await readBoundedJson(request, path.endsWith("/page") ? 8192 : 4096);
      budget.take("account:data:all", 120);
      if (path === "/api/account/deletion/cancel") {
        if (!isRecord(input) || !onlyKeys(input, ["receipt"]) || !receipt(input["receipt"]))
          throw new RequestRejected(400, "Check the deletion receipt.");
        return privateJson(await cancelAccountDeletion(pool, input["receipt"]));
      }
      if (
        path === "/api/account/deletion/status" &&
        isRecord(input) &&
        onlyKeys(input, ["receipt"])
      ) {
        if (!receipt(input["receipt"]))
          throw new RequestRejected(400, "Check the deletion receipt.");
        return privateJson(await readAccountDeletionReceiptStatus(pool, input["receipt"]));
      }
      const session = await auth.api.getSession({ headers: request.headers });
      if (!sessionIsCurrent(session, true)) return bad(401, "Authentication required");
      if (path === "/api/account/export/page")
        budget.take("account:export:page:" + session.user.id, 1200, 15 * 60_000);
      else budget.take("account:data:user:" + session.user.id, 30, 15 * 60_000);
      if (path === "/api/account/deletion/status") {
        if (!isRecord(input) || !onlyKeys(input, ["requestId"]))
          throw new RequestRejected(400, "Check the deletion request.");
        return privateJson(
          await readAccountDeletionStatus(pool, session.user.id, String(input["requestId"] ?? "")),
        );
      }
      if (path === "/api/account/deletion/request") {
        if (
          !isRecord(input) ||
          !onlyKeys(input, ["operationId", "receipt", "password", "acknowledgeSharedData"]) ||
          !uuid(input["operationId"]) ||
          !receipt(input["receipt"]) ||
          input["acknowledgeSharedData"] !== true
        )
          throw new RequestRejected(
            400,
            "Review the shared workspace data and deletion consequences first.",
          );
        const fingerprint = await accountCredentialFingerprint(pool, session.user.id);
        await verifyPassword(auth, request, input["password"]);
        if (!fingerprint)
          throw new RequestRejected(
            409,
            "Password-based deletion confirmation is unavailable for this account.",
          );
        return privateJson(
          await requestAccountDeletion(pool, {
            userId: session.user.id,
            operationId: input["operationId"],
            receipt: input["receipt"],
            fingerprint,
          }),
        );
      }
      if (path === "/api/account/deletion/confirm") {
        if (
          !isRecord(input) ||
          !onlyKeys(input, ["requestId", "receipt", "password", "acknowledgeConsequences"]) ||
          !uuid(input["requestId"]) ||
          !receipt(input["receipt"]) ||
          input["acknowledgeConsequences"] !== true
        )
          throw new RequestRejected(400, "Review the deletion consequences before confirming.");
        const fingerprint = await accountCredentialFingerprint(pool, session.user.id);
        await verifyPassword(auth, request, input["password"]);
        if (!fingerprint)
          throw new RequestRejected(
            409,
            "Password-based deletion confirmation is unavailable for this account.",
          );
        return privateJson(
          await confirmAccountDeletion(pool, {
            userId: session.user.id,
            requestId: input["requestId"],
            receipt: input["receipt"],
            fingerprint,
          }),
        );
      }
      if (path === "/api/account/export/start") {
        if (!isRecord(input) || !onlyKeys(input, ["password"]))
          throw new RequestRejected(400, "Enter your current password to start an export.");
        const fingerprint = await accountCredentialFingerprint(pool, session.user.id);
        await verifyPassword(auth, request, input["password"]);
        if (!fingerprint)
          throw new RequestRejected(403, "Password confirmation is unavailable for this account.");
        return privateJson(
          await createAccountExportGrant(pool, {
            userId: session.user.id,
            sessionId: session.session.id,
          }),
        );
      }
      if (path === "/api/account/export/page") {
        if (
          !isRecord(input) ||
          !onlyKeys(input, ["token", "workspaceId", "kind", "cursor"]) ||
          !receipt(input["token"]) ||
          !uuid(input["workspaceId"]) ||
          !["appointments", "customers"].includes(String(input["kind"])) ||
          (input["cursor"] !== undefined &&
            (typeof input["cursor"] !== "string" || input["cursor"].length > 4096))
        )
          throw new RequestRejected(400, "Check the export page details.");
        if (
          !(await accountExportGrantActive(pool, {
            userId: session.user.id,
            sessionId: session.session.id,
            token: input["token"],
          }))
        )
          throw new RequestRejected(
            410,
            "This export link expired or was revoked. Start a new export.",
          );
        const identity = {
          userId: session.user.id,
          sessionId: session.session.id,
          expiresAt: new Date(session.session.expiresAt).getTime(),
          revoked: false,
        };
        const pageInput = {
          ...(typeof input["cursor"] === "string" ? { cursor: input["cursor"] } : {}),
          limit: 100,
        };
        const page =
          input["kind"] === "appointments"
            ? await appointmentDirectoryPage(pool, input["workspaceId"], identity, {
                ...pageInput,
                when: "all",
              })
            : await customerDirectoryPage(pool, input["workspaceId"], identity, pageInput);
        return privateJson({ workspaceId: input["workspaceId"], kind: input["kind"], ...page });
      }
      return bad(404, "Not found");
    } catch (error) {
      if (error instanceof RequestRejected) return bad(error.status, error.message);
      if (error instanceof BookingFailure)
        return bad(
          error.code === "NOT_FOUND" ? 404 : error.code === "CONFLICT" ? 409 : 400,
          error.message,
        );
      if (error instanceof AccessDenied)
        return bad(404, "The requested account data is unavailable.");
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        String(error.code) === "23514" &&
        "constraint" in error &&
        error.constraint === "account_deletion_pending"
      )
        return bad(
          409,
          "Account deletion is pending. Cancel it during the grace period to sign in again.",
        );
      if (
        error &&
        typeof error === "object" &&
        "constraint" in error &&
        error.constraint === "account_deletion_one_open"
      )
        return bad(409, "An account deletion request is already active.");
      const correlationId = randomUUID();
      console.error(JSON.stringify({ event: "account.data.unconfirmed", correlationId }));
      return bad(
        503,
        "The account data service could not confirm this request. Refresh before retrying.",
      );
    }
  };
}

export async function processAccountDeletionBatch(
  pool: TransactionPool,
  options: { workerId: string; now?: number; batchSize?: number },
) {
  if (!uuid(options.workerId)) throw new Error("Account deletion worker unavailable");
  const now = new Date(options.now ?? Date.now()),
    batchSize = options.batchSize ?? 4;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 20)
    throw new Error("Account deletion worker unavailable");
  const connection = await pool.connect();
  let began = false,
    broken: Error | undefined;
  try {
    await connection.query("BEGIN");
    began = true;
    await connection.query("SET LOCAL statement_timeout='10s'");
    await connection.query("SET LOCAL lock_timeout='3s'");
    await connection.query("SELECT set_config('bookslot.job_role','worker',true)");
    const requests = await rows<{ id: string }>(
      connection,
      `SELECT id FROM account_deletion_requests WHERE state='queued' AND execute_after<=$1 ORDER BY execute_after,id LIMIT $2`,
      [now, batchSize],
    );
    const results: { requestId: string; status: string }[] = [];
    for (const request of requests) {
      const [result] = await rows<{ status: string }>(
        connection,
        "SELECT bookslot_finalize_account_deletion($1,$2) AS status",
        [request.id, now],
      );
      results.push({ requestId: request.id, status: result?.status ?? "absent" });
    }
    await connection.query("COMMIT");
    return { processed: results.length, results };
  } catch (error) {
    if (began) {
      try {
        await connection.query("ROLLBACK");
      } catch {
        broken = new Error("Account deletion worker rollback failed");
      }
    } else broken = new Error("Account deletion worker transaction could not begin");
    throw error;
  } finally {
    connection.release(broken);
  }
}
