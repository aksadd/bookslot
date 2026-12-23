import { test } from "node:test";
import assert from "node:assert/strict";
import {
  accountExportGrantActive,
  createAccountDataHandler,
  processAccountDeletionBatch,
} from "../src/server/account-data.ts";

const origin = "http://localhost:3100";
const auth = {
  handler: async () => Response.json({}),
  api: {
    getSession: async () => null,
    verifyPassword: async () => Response.json({ status: true }),
  },
};
const unavailablePool = {
  connect: async () => {
    throw new Error("database should not be touched");
  },
};
const request = (path, { method = "POST", body = "{}", requestOrigin = origin } = {}) =>
  new Request(origin + path, {
    method,
    headers: {
      ...(requestOrigin ? { origin: requestOrigin } : {}),
      "content-type": "application/json",
    },
    ...(method === "GET" || method === "HEAD" ? {} : { body }),
  });

test("account data endpoints enforce origin, method, authentication and strict capabilities", async () => {
  const handle = createAccountDataHandler(unavailablePool, auth, origin);
  assert.equal(
    (
      await handle(
        request("/api/account/deletion/request", { requestOrigin: "https://outside.invalid" }),
      )
    ).status,
    403,
  );
  assert.equal(
    (await handle(request("/api/account/deletion/request", { method: "GET" }))).status,
    405,
  );
  assert.equal((await handle(request("/api/account/export/start"))).status, 401);
  assert.equal(
    (
      await handle(
        request("/api/account/deletion/cancel", { body: JSON.stringify({ receipt: "short" }) }),
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await handle(
        request("/api/account/deletion/cancel", {
          body: JSON.stringify({ receipt: "A".repeat(43), userId: "foreign" }),
        }),
      )
    ).status,
    400,
  );
  assert.equal((await handle(request("/api/account/unimplemented"))).status, 404);
});

test("account worker and export capability reject malformed scopes without database access", async () => {
  assert.equal(
    await accountExportGrantActive(unavailablePool, {
      userId: "user",
      sessionId: "session",
      token: "malformed",
    }),
    false,
  );
  await assert.rejects(() => processAccountDeletionBatch(unavailablePool, { workerId: "invalid" }));
  await assert.rejects(() =>
    processAccountDeletionBatch(unavailablePool, {
      workerId: "00000000-0000-4000-8000-000000000001",
      batchSize: 21,
    }),
  );
});
