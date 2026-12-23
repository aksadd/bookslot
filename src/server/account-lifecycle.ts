import { randomUUID } from "node:crypto";
import { getCurrentAdapter, runWithTransaction } from "@better-auth/core/context";
import type { DBAdapter } from "@better-auth/core/db/adapter";
import type { Authentication } from "./api.ts";
import {
  isRecord,
  onlyKeys,
  readBoundedJson,
  RequestBudget,
  RequestRejected,
  sessionIsCurrent,
} from "./request-guard.ts";
import {
  isAccountMutationDatabase,
  withAccountMutationIsolation,
} from "./account-mutation-transaction.ts";

type ProofInput = { headers: Headers; asResponse: true };
export type AccountLifecycleAuthentication = Authentication & {
  $context?: Promise<{ adapter: DBAdapter; options: { database?: unknown } }>;
  api: Authentication["api"] & {
    changePassword?: (
      input: ProofInput & {
        body: { currentPassword: string; newPassword: string; revokeOtherSessions: true };
      },
    ) => Promise<Response>;
    updateUser?: (input: ProofInput & { body: { name: string } }) => Promise<Response>;
  };
};
const password = (value: unknown): value is string =>
  typeof value === "string" && value.length >= 12 && value.length <= 128 && value.trim().length > 0;
export function validateAccountPasswordChange(input: unknown): {
  currentPassword: string;
  newPassword: string;
} {
  if (
    !isRecord(input) ||
    !onlyKeys(input, ["currentPassword", "newPassword"]) ||
    !password(input["currentPassword"]) ||
    !password(input["newPassword"])
  )
    throw new RequestRejected(
      400,
      "Check the current and new password. Use12–128 characters and at least one non-space character.",
    );
  return { currentPassword: input["currentPassword"], newPassword: input["newPassword"] };
}
export function validateAccountNameChange(input: unknown): {
  currentPassword: string;
  name: string;
  expectedName: string;
} {
  if (
    !isRecord(input) ||
    !onlyKeys(input, ["currentPassword", "name", "expectedName"]) ||
    !password(input["currentPassword"]) ||
    typeof input["name"] !== "string" ||
    input["name"].trim().length < 1 ||
    input["name"].length > 200 ||
    typeof input["expectedName"] !== "string" ||
    input["expectedName"].length > 200
  )
    throw new RequestRejected(400, "Check your name and current password.");
  return {
    currentPassword: input["currentPassword"],
    name: input["name"].trim(),
    expectedName: input["expectedName"],
  };
}
class LibraryRejected extends Error {
  status: number;
  constructor(status: number) {
    super("Account operation rejected");
    this.status = status;
  }
}
const rejectResponse = async (response: Response) => {
  if (!response.ok) throw new LibraryRejected(response.status);
  const result: unknown = await response.clone().json();
  return result;
};
const json = (value: unknown, status = 200) =>
  Response.json(value, {
    status,
    headers: { "cache-control": "no-store, private", "x-content-type-options": "nosniff" },
  });
const success = (value: unknown, response?: Response) => {
  const headers = new Headers(response?.headers);
  headers.delete("content-length");
  headers.set("content-type", "application/json");
  headers.set("cache-control", "no-store, private");
  return new Response(JSON.stringify(value), { status: 200, headers });
};
/** Native library proof and mutations only; no external delivery, email change or arbitrary profile fields. */
export function createAccountLifecycleHandler(
  auth: AccountLifecycleAuthentication,
  origin: string,
) {
  const budget = new RequestBudget();
  return async (request: Request): Promise<Response> => {
    try {
      const path = new URL(request.url).pathname;
      if (!["/api/account/password/change", "/api/account/profile/name"].includes(path))
        return json({ error: "Not found" }, 404);
      if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
      if (request.headers.get("origin") !== origin) return json({ error: "Untrusted origin" }, 403);
      // The application wrapper checks idle/absolute policy before any SDK transaction holds locks.
      const session = await auth.api.getSession({ headers: request.headers });
      if (!sessionIsCurrent(session, true)) return json({ error: "Authentication required" }, 401);
      budget.take("account:change:all", 120);
      budget.take("account:change:" + session.user.id, 5, 15 * 60000);
      const input = await readBoundedJson(request, 4096),
        changingPassword = path.endsWith("password/change");
      const command = changingPassword
        ? validateAccountPasswordChange(input)
        : validateAccountNameChange(input);
      if (
        !auth.$context ||
        !auth.api.changePassword ||
        !auth.api.updateUser ||
        !auth.api.verifyPassword
      )
        return json({ error: "Account changes are unavailable" }, 503);
      const context = await auth.$context;
      if (
        !isAccountMutationDatabase(context.options.database) ||
        context.adapter.options?.adapterConfig.transaction === false
      )
        return json({ error: "Account changes are unavailable" }, 503);
      return await withAccountMutationIsolation(() =>
        runWithTransaction(context.adapter, async () => {
          if ("newPassword" in command) {
            const response = await auth.api.changePassword!({
              headers: request.headers,
              body: { ...command, revokeOtherSessions: true },
              asResponse: true,
            });
            await rejectResponse(response);
            // Cookie/result remain private until the outer transaction has actually committed.
            return success({ status: true, sessionChanged: true }, response);
          }
          const proof = await auth.api.verifyPassword!({
            headers: request.headers,
            body: { password: command.currentPassword },
            asResponse: true,
          });
          const confirmed = await rejectResponse(proof);
          if (!isRecord(confirmed) || confirmed["status"] !== true) throw new LibraryRejected(403);
          const adapter = await getCurrentAdapter(context.adapter);
          const user = await adapter.findOne<{ id: string; name: string }>({
            model: "user",
            where: [{ field: "id", value: session.user.id }],
          });
          if (!user) throw new LibraryRejected(401);
          if (user.name === command.name) return success({ status: true, name: user.name });
          if (user.name !== command.expectedName)
            throw new RequestRejected(
              409,
              "Your profile changed in another session. Refresh before saving.",
            );
          const response = await auth.api.updateUser!({
            headers: request.headers,
            body: { name: command.name },
            asResponse: true,
          });
          const result = await rejectResponse(response);
          if (!isRecord(result) || result["status"] !== true) throw new LibraryRejected(503);
          return success({ status: true, name: command.name }, response);
        }),
      );
    } catch (error) {
      if (error instanceof RequestRejected) return json({ error: error.message }, error.status);
      if (error instanceof LibraryRejected && error.status < 500)
        return json(
          {
            error:
              error.status === 401
                ? "Authentication required"
                : "The current password was not accepted, or this account changed. Refresh before retrying.",
          },
          error.status === 401 ? 401 : 403,
        );
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        ["40001", "40P01"].includes(String(error.code))
      )
        return json(
          {
            error:
              "Your account changed during this request. Refresh and retry with the current password.",
          },
          409,
        );
      if (
        error &&
        typeof error === "object" &&
        "statusCode" in error &&
        [400, 401, 403].includes(Number(error.statusCode))
      )
        return json(
          {
            error:
              "The current password was not accepted, or this account changed. Refresh before retrying.",
          },
          Number(error.statusCode) === 401 ? 401 : 403,
        );
      const correlationId = randomUUID();
      console.error(JSON.stringify({ event: "account.change.unconfirmed", correlationId }));
      return json(
        {
          error:
            "The account change could not be confirmed. Refresh your account or try signing in with the new password before starting another change.",
          correlationId,
        },
        503,
      );
    }
  };
}
