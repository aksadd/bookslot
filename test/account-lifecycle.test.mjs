import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createAccountLifecycleHandler,
  validateAccountPasswordChange,
  validateAccountNameChange,
} from "../src/server/account-lifecycle.ts";
const origin = "http://localhost:3100",
  proof = "  Exact synthetic password 123  ";
test("account changes preserve password bytes and reject credential/identity injection", () => {
  assert.deepEqual(
    validateAccountPasswordChange({ currentPassword: proof, newPassword: proof + " new" }),
    { currentPassword: proof, newPassword: proof + " new" },
  );
  for (const invalid of [
    { currentPassword: " ".repeat(20), newPassword: proof },
    { currentPassword: proof, newPassword: "x".repeat(129) },
    { currentPassword: proof, newPassword: proof, userId: "foreign" },
  ])
    assert.throws(() => validateAccountPasswordChange(invalid));
  assert.equal(
    validateAccountNameChange({ currentPassword: proof, name: " 李 😀 ", expectedName: "Original" })
      .name,
    "李 😀",
  );
  for (const invalid of [
    { currentPassword: proof, name: "", expectedName: "Original" },
    { currentPassword: proof, name: "A", expectedName: "Original", email: "other@example.test" },
  ])
    assert.throws(() => validateAccountNameChange(invalid));
});
test("account changes require origin/session/strict input and a registered transaction-capable native adapter", async () => {
  let session = null,
    calls = 0;
  const auth = {
    handler: async () => Response.json({}),
    $context: Promise.resolve({
      adapter: { options: { adapterConfig: { transaction: true } } },
      options: { database: {} },
    }),
    api: {
      getSession: async () => session,
      changePassword: async () => {
        calls++;
        return Response.json({ status: true });
      },
      updateUser: async () => {
        calls++;
        return Response.json({ status: true });
      },
      verifyPassword: async () => {
        calls++;
        return Response.json({ status: true });
      },
    },
  };
  const handle = createAccountLifecycleHandler(auth, origin);
  const post = (body, source = origin) =>
    handle(
      new Request(origin + "/api/account/password/change", {
        method: "POST",
        headers: { origin: source, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  const input = { currentPassword: proof, newPassword: proof + " new" };
  assert.equal((await post(input, "https://untrusted.example")).status, 403);
  assert.equal((await post(input)).status, 401);
  session = {
    user: { id: "user", emailVerified: true },
    session: { id: "session", expiresAt: new Date(Date.now() + 60000) },
  };
  assert.equal((await post({ ...input, userId: "foreign" })).status, 400);
  assert.equal((await post(input)).status, 503);
  assert.equal(calls, 0);
});
