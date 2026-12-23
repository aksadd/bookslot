import { randomUUID, createHash } from "node:crypto";
import { createPublicBooking, rows, BookingFailure, type PublicBooking } from "./booking.ts";
import { inTenantTransaction, type TransactionPool } from "./transaction.ts";
import { requireWorkspacePermission, AccessDenied, type Membership } from "./authorization.ts";
import { createWorkspace, workspaceCreationStatus, type WorkspaceSetup } from "./workspace.ts";
import {
  completeWorkspaceOnboarding,
  getWorkspaceOnboarding,
  saveWorkspaceOnboardingStep,
  startWorkspaceOnboarding,
} from "./workspace-onboarding.ts";
import {
  acceptWorkspaceInvitation,
  createWorkspaceInvitation,
  listWorkspaceInvitations,
  resendWorkspaceInvitation,
  revokeWorkspaceInvitation,
} from "./workspace-invitations.ts";
import { readPublicBusiness, readPublicMonth } from "./public-business.ts";
import {
  RequestBudget,
  RequestRejected,
  isRecord,
  onlyKeys,
  readBoundedJson,
  sessionIsCurrent,
  validateEmailCredentials,
  secureResponse,
  validateAccountEmail,
  validateAccountToken,
  validateEmailVerification,
} from "./request-guard.ts";
import { workspaceSnapshot } from "./workspace-snapshot.ts";
import { appointmentOverviewPage } from "./overview-queries.ts";
import { appointmentLens } from "./lens-queries.ts";
import { executePublicationCommand } from "./publication-commands.ts";
import { createAccountLifecycleHandler } from "./account-lifecycle.ts";
import { parseAccountAuditCursor, readAccountAuditPage } from "./account-audit.ts";
import { accountDeletionEmailIsQueued, createAccountDataHandler } from "./account-data.ts";
import {
  accountSessionPage,
  validateSessionRevocation,
  ownedSessionToken,
} from "./session-management.ts";
import {
  executeAppointmentCommand,
  readAppointmentCommandReceipt,
  CommandFailure,
} from "./appointment-commands.ts";
import { workspaceAvailability } from "./workspace-availability.ts";
import {
  cancelWorkspaceWaitlistEntry,
  joinWorkspaceWaitlist,
  listWorkspaceWaitlist,
  returnReleasedSlotToPublic,
  skipWaitlistCandidateForSlot,
} from "./waitlist.ts";
import { issueWaitlistVerificationLink, verifyWaitlistContact } from "./waitlist-verification.ts";
import {
  expireDueRecoveryOffers,
  issueRecoveryOffer,
  respondToRecoveryOffer,
} from "./recovery-offers.ts";
import { executeResourceCommand } from "./resource-commands.ts";
import { executeCustomerCommand } from "./customer-commands.ts";
import { customerDirectoryPage, customerHistoryPage } from "./customer-queries.ts";
import {
  exportTenantAudit,
  parseTenantAuditCursor,
  readTenantAuditPage,
  recordTenantCommandDenial,
} from "./tenant-audit.ts";
import {
  appointmentDirectoryPage,
  appointmentDetailPage,
  appointmentCalendarPage,
} from "./appointment-queries.ts";
import { VerificationRequired } from "./identity-verification.ts";
import {
  ownerMfaPolicyRequiredForUser,
  setWorkspaceOwnerMfaPolicy,
  workspaceOwnerMfaPolicy,
} from "./workspace-security.ts";
import {
  cancelWorkspaceOwnerTransfer,
  listWorkspaceMembers,
  readWorkspaceOwnerTransfer,
  requestWorkspaceOwnerTransfer,
  respondWorkspaceOwnerTransfer,
  updateWorkspaceMember,
} from "./workspace-members.ts";
import {
  closePlatformAdminSession,
  inspectPlatformAdminSession,
  openPlatformAdminSession,
  platformAdminMfaRequiredForUser,
  platformAdminPrerequisites,
  platformAuditPage,
  platformHealth,
  operatePlatformJob,
  platformJobsPage,
  type PlatformJobAction,
  readPlatformAdminSession,
  reauthenticatePlatformAdminSession,
} from "./platform-admin.ts";
import {
  issueManagementLink,
  revokeManagementLink,
  exchangeManagementLink,
  readManagedAppointment,
  managedAvailability,
  changeManagedAppointment,
  ManagementUnavailable,
} from "./customer-management.ts";
import { OperationalMetrics } from "./operational-metrics.ts";
import { readAccountPreferences, saveAccountPreferences } from "./account-preferences.ts";
import {
  createSupportTicket,
  listSupportTickets,
  readSupportTicket,
  supportTicketUserAction,
  platformSupportPage,
  platformSupportTicket,
  platformSupportAction,
  platformSupportOperators,
} from "./support-tickets.ts";

export interface Authentication {
  deliveryReady?: boolean;
  persistentDatabase?: boolean;
  sendWorkspaceInvitation?: (input: {
    to: string;
    workspaceId: string;
    token: string;
  }) => Promise<void>;
  handler(request: Request): Promise<Response>;
  api: {
    verifyPassword?: (input: {
      headers: Headers;
      body: { password: string };
      asResponse: true;
    }) => Promise<Response>;
    verifyTOTP?: (input: {
      headers: Headers;
      body: { code: string };
      asResponse: true;
    }) => Promise<Response>;
    getSession(input: { headers: Headers }): Promise<null | {
      user: {
        id: string;
        emailVerified?: boolean;
        name?: string;
        email?: string;
        twoFactorEnabled?: boolean | null | undefined;
      };
      session: { id: string; expiresAt: Date };
    }>;
  };
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const json = (value: unknown, status = 200) =>
  Response.json(value, {
    status,
    headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
const accountThemeCookie = (theme: string, origin: string) =>
  `bookslot-theme=${theme}; Path=/; Max-Age=31536000; SameSite=Lax${new URL(origin).protocol === "https:" ? "; Secure" : ""}`;
const withAccountTheme = (response: Response, theme: string, origin: string) => {
  const headers = new Headers(response.headers);
  headers.append("set-cookie", accountThemeCookie(theme, origin));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};
const privateAuthJson = (response: Response, request: Request, value: unknown) => {
  const headers = new Headers(response.headers);
  headers.set("content-type", "application/json; charset=utf-8");
  headers.set("cache-control", "no-store, private");
  headers.set("pragma", "no-cache");
  return secureResponse(
    new Response(JSON.stringify(value), { status: response.status, headers }),
    request,
    true,
  );
};

async function passwordProof(auth: Authentication, request: Request, password: string) {
  if (!auth.api.verifyPassword) return json({ error: "Password confirmation unavailable" }, 503);
  let proof: Response;
  try {
    proof = await auth.api.verifyPassword({
      headers: request.headers,
      body: { password },
      asResponse: true,
    });
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "statusCode" in error &&
      [400, 401, 403].includes(Number(error.statusCode))
    )
      return json({ error: "Password confirmation failed" }, 403);
    throw error;
  }
  if (!proof.ok) {
    if (proof.status >= 500) return json({ error: "Password confirmation unavailable" }, 503);
    return json({ error: "Password confirmation failed" }, 403);
  }
  const confirmation: unknown = await proof.json().catch(() => null);
  if (!isRecord(confirmation) || confirmation["status"] !== true)
    return json({ error: "Password confirmation unavailable" }, 503);
  return null;
}

export function createApi(
  pool: TransactionPool,
  auth: Authentication,
  origin: string,
  options: {
    allowedRecipients?: readonly string[];
    poolStats?: () => { total: number; idle: number; waiting: number; max: number };
  } = {},
) {
  const metrics = new OperationalMetrics();
  const forwardAuthentication = async (request: Request) => {
    try {
      const response = await auth.handler(request);
      if (response.status < 500) return response;
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "constraint" in error &&
        error.constraint === "account_deletion_pending"
      )
        return json(
          {
            error:
              "Account deletion is pending. Cancel it during the grace period to sign in again.",
          },
          409,
        );
      /* Unexpected library errors are logged only at this redacted boundary. */
    }
    const correlationId = randomUUID();
    console.error(JSON.stringify({ event: "api.failure", correlationId }));
    return json({ error: "Request failed", correlationId }, 500);
  };
  const budget = new RequestBudget();
  const accountLifecycle = createAccountLifecycleHandler(auth, origin);
  const accountData = createAccountDataHandler(pool, auth, origin);
  let active = 0;
  const handle = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const auditRequest = request.clone();
    try {
      if (url.pathname === "/api/health/live" && request.method === "GET")
        return json({ status: "live" });
      if (url.pathname === "/api/account/security/events") {
        if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
        const accountSession = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(accountSession, true))
          return json({ error: "Authentication required" }, 401);
        budget.take("account:audit:" + accountSession.user.id, 30);
        const rawLimit = url.searchParams.get("limit");
        const limit = rawLimit === null ? 50 : Number(rawLimit);
        if (
          (rawLimit !== null && (!/^[1-9][0-9]{0,2}$/.test(rawLimit) || limit > 100)) ||
          [...url.searchParams.keys()].some((key) => !["limit", "cursor"].includes(key))
        )
          throw new RequestRejected(400, "Check the account history page details");
        const rawCursor = url.searchParams.get("cursor");
        const cursor = rawCursor === null ? null : parseAccountAuditCursor(rawCursor);
        if (rawCursor !== null && !cursor)
          throw new RequestRejected(400, "Check the account history page details");
        return json(
          await readAccountAuditPage(
            pool,
            accountSession.user.id,
            accountSession.session.id,
            limit,
            cursor,
          ),
        );
      }
      if (
        url.pathname === "/api/account/preferences" &&
        (request.method === "GET" || request.method === "PUT")
      ) {
        const accountSession = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(accountSession, true))
          return json({ error: "Authentication required" }, 401);
        budget.take("account:preferences:" + accountSession.user.id, 30);
        if (request.method === "GET") {
          const preferences = await readAccountPreferences(pool, accountSession.user.id);
          return withAccountTheme(json(preferences), preferences.theme, origin);
        }
        const input = await readBoundedJson(request, 4096);
        if (
          !isRecord(input) ||
          !onlyKeys(input, ["expectedVersion", "locale", "theme", "notifications"]) ||
          !Number.isSafeInteger(input["expectedVersion"]) ||
          (input["locale"] !== "en" && input["locale"] !== "fr" && input["locale"] !== "ar") ||
          (input["theme"] !== "system" &&
            input["theme"] !== "light" &&
            input["theme"] !== "dark") ||
          !isRecord(input["notifications"]) ||
          !onlyKeys(input["notifications"], [
            "appointmentReminders",
            "securityAlerts",
            "marketingEmail",
          ]) ||
          typeof input["notifications"]["appointmentReminders"] !== "boolean" ||
          typeof input["notifications"]["securityAlerts"] !== "boolean" ||
          typeof input["notifications"]["marketingEmail"] !== "boolean"
        )
          throw new RequestRejected(400, "Check the account preference values");
        const preferences = await saveAccountPreferences(pool, accountSession.user.id, {
          expectedVersion: Number(input["expectedVersion"]),
          locale: input["locale"],
          theme: input["theme"],
          notifications: {
            appointmentReminders: input["notifications"]["appointmentReminders"],
            securityAlerts: input["notifications"]["securityAlerts"],
            marketingEmail: input["notifications"]["marketingEmail"],
          },
        });
        return withAccountTheme(json(preferences), preferences.theme, origin);
      }
      if (
        ["POST", "PUT", "PATCH", "DELETE"].includes(request.method) &&
        request.headers.get("origin") !== origin
      )
        return json({ error: "Untrusted origin" }, 403);
      if (["/api/account/password/change", "/api/account/profile/name"].includes(url.pathname))
        return accountLifecycle(request);
      if (
        url.pathname.startsWith("/api/account/deletion/") ||
        url.pathname.startsWith("/api/account/export/")
      )
        return accountData(request);
      if (url.pathname.startsWith("/api/auth/")) {
        budget.take("auth:all", 120);
        const path = url.pathname;
        const twoFactorRoutes: ReadonlyMap<
          string,
          "enable" | "verify-totp" | "verify-backup-code" | "generate-backup-codes" | "disable"
        > = new Map([
          ["/api/auth/two-factor/enable", "enable"],
          ["/api/auth/two-factor/verify-totp", "verify-totp"],
          ["/api/auth/two-factor/verify-backup-code", "verify-backup-code"],
          ["/api/auth/two-factor/generate-backup-codes", "generate-backup-codes"],
          ["/api/auth/two-factor/disable", "disable"],
        ] as const);
        const twoFactorAction = twoFactorRoutes.get(path);
        if (twoFactorAction) {
          if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
          budget.take("auth:two-factor:" + path, 10, 60_000);
          const input = await readBoundedJson(request, 2048);
          if (!isRecord(input)) throw new RequestRejected(400, "Check the verification details");
          let body: Record<string, unknown>;
          if (twoFactorAction === "enable" || twoFactorAction === "disable") {
            if (
              !onlyKeys(input, ["password"]) ||
              typeof input["password"] !== "string" ||
              input["password"].length < 12 ||
              input["password"].length > 128 ||
              !input["password"].trim()
            )
              throw new RequestRejected(400, "Check your password");
            body =
              twoFactorAction === "enable"
                ? { password: input["password"], method: "totp", issuer: "Bookslot" }
                : { password: input["password"] };
          } else if (twoFactorAction === "generate-backup-codes") {
            if (
              !onlyKeys(input, ["password"]) ||
              typeof input["password"] !== "string" ||
              input["password"].length < 12 ||
              input["password"].length > 128 ||
              !input["password"].trim()
            )
              throw new RequestRejected(400, "Check your password");
            body = { password: input["password"] };
          } else {
            if (
              !onlyKeys(input, ["code"]) ||
              typeof input["code"] !== "string" ||
              input["code"].length < 6 ||
              input["code"].length > 64
            )
              throw new RequestRejected(400, "Check your verification code");
            body = { code: input["code"] };
          }
          if (twoFactorAction === "disable") {
            const session = await auth.api.getSession({ headers: request.headers });
            if (sessionIsCurrent(session, true)) {
              if (await ownerMfaPolicyRequiredForUser(pool, session.user.id))
                return json({ error: "OWNER_MFA_REQUIRED" }, 409);
              if (await platformAdminMfaRequiredForUser(pool, session.user.id))
                return json({ error: "PLATFORM_ADMIN_MFA_REQUIRED" }, 409);
            }
          }
          const headers = new Headers(request.headers);
          headers.delete("content-length");
          const response = await forwardAuthentication(
            new Request(request.url, { method: "POST", headers, body: JSON.stringify(body) }),
          );
          if (!response.ok) return secureResponse(response, request, true);
          if (twoFactorAction === "verify-totp" || twoFactorAction === "verify-backup-code")
            return privateAuthJson(response, request, { status: true });
          const result: unknown = await response
            .clone()
            .json()
            .catch(() => null);
          if (!isRecord(result))
            return json({ error: "Authentication operation unavailable" }, 502);
          if (twoFactorAction === "enable") {
            if (
              result["method"] !== "totp" ||
              typeof result["totpURI"] !== "string" ||
              !Array.isArray(result["backupCodes"]) ||
              result["backupCodes"].some((code) => typeof code !== "string")
            )
              return json({ error: "Authentication operation unavailable" }, 502);
            return privateAuthJson(response, request, {
              method: "totp",
              totpURI: result["totpURI"],
              backupCodes: result["backupCodes"],
            });
          }
          if (twoFactorAction === "generate-backup-codes") {
            if (
              result["status"] !== true ||
              !Array.isArray(result["backupCodes"]) ||
              result["backupCodes"].some((code) => typeof code !== "string")
            )
              return json({ error: "Authentication operation unavailable" }, 502);
            return privateAuthJson(response, request, {
              status: true,
              backupCodes: result["backupCodes"],
            });
          }
          return privateAuthJson(response, request, { status: true });
        }
        if (
          request.method === "POST" &&
          (path === "/api/auth/sign-up/email" || path === "/api/auth/sign-in/email")
        ) {
          budget.take("auth:credentials", 60);
          const credentials = validateEmailCredentials(
            await readBoundedJson(request, 4096),
            path.endsWith("sign-up/email"),
          );
          if (path.endsWith("sign-up/email")) {
            if (options.allowedRecipients && !options.allowedRecipients.includes(credentials.email))
              return json({ error: "Private staging" }, 403);
            if (auth.deliveryReady === false)
              return json({ error: "Account email delivery unavailable" }, 503);
            budget.take(
              "auth:signup:" + createHash("sha256").update(credentials.email).digest("hex"),
              5,
              3600000,
            );
          }
          if (
            path.endsWith("sign-in/email") &&
            auth.persistentDatabase === true &&
            (await accountDeletionEmailIsQueued(pool, credentials.email))
          )
            return json(
              {
                error:
                  "Account deletion is pending. Cancel it during the grace period to sign in again.",
              },
              409,
            );
          const headers = new Headers(request.headers);
          headers.delete("content-length");
          const response = await forwardAuthentication(
            new Request(request.url, {
              method: "POST",
              headers,
              body: JSON.stringify(credentials),
            }),
          );
          if (!path.endsWith("sign-up/email")) {
            if (!response.ok) return response;
            // The browser only needs the cookie, never the library bearer token or raw profile.
            const outgoing = new Headers(response.headers);
            outgoing.delete("content-length");
            outgoing.set("content-type", "application/json");
            if (path.endsWith("sign-in/email")) {
              let theme = "system";
              try {
                const cookie = response.headers
                  .getSetCookie()
                  .map((value) => value.split(";", 1)[0])
                  .join("; ");
                if (cookie) {
                  const current = await auth.api.getSession({ headers: new Headers({ cookie }) });
                  if (sessionIsCurrent(current, true))
                    theme = (await readAccountPreferences(pool, current.user.id)).theme;
                }
              } catch {
                theme = "system";
              }
              outgoing.append("set-cookie", accountThemeCookie(theme, origin));
            }
            return new Response(JSON.stringify({ status: true }), {
              status: response.status,
              headers: outgoing,
            });
          }
          const acknowledgement = () =>
            json({ status: true, verificationRequired: true, token: null });
          if (response.ok) return acknowledgement();
          // The library may report a unique-race loser as FAILED_TO_CREATE_USER.
          // Return the same non-session acknowledgement only if a canonical identity really exists.
          if ([409, 422].includes(response.status)) {
            const failure: unknown = await response
              .clone()
              .json()
              .catch(() => null);
            if (
              isRecord(failure) &&
              ["FAILED_TO_CREATE_USER", "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL"].includes(
                String(failure["code"]),
              )
            ) {
              const exists = await inTenantTransaction(pool, "auth-signup", async (connection) => {
                const [record] = await rows<{ present: boolean }>(
                  connection,
                  'SELECT EXISTS(SELECT 1 FROM "user" WHERE email=$1) AS present',
                  [credentials.email],
                );
                return record?.present === true;
              });
              if (exists) return acknowledgement();
            }
          }
          return response;
        }
        if (
          request.method === "POST" &&
          ["/api/auth/send-verification-email", "/api/auth/request-password-reset"].includes(path)
        ) {
          const email = validateAccountEmail(await readBoundedJson(request, 1024));
          if (options.allowedRecipients && !options.allowedRecipients.includes(email))
            return json({ error: "Private staging" }, 403);
          if (auth.deliveryReady === false)
            return json({ error: "Account email delivery unavailable" }, 503);
          budget.take("auth:mail:" + createHash("sha256").update(email).digest("hex"), 5, 3600000);
          const headers = new Headers(request.headers);
          headers.delete("content-length");
          const response = await forwardAuthentication(
            new Request(request.url, {
              method: "POST",
              headers,
              body: JSON.stringify({
                email,
                ...(path.endsWith("request-password-reset")
                  ? { redirectTo: origin + "/settings?section=account" }
                  : { callbackURL: origin + "/settings?section=account" }),
              }),
            }),
          );
          // Known and unknown contacts receive exactly the same public result.
          return response.ok
            ? json({
                status: true,
                message: "If this address can receive an account email, check its inbox.",
              })
            : json(
                { error: "Account email request unavailable. Please retry later." },
                response.status >= 500 ? 503 : 400,
              );
        }
        if (path === "/api/auth/reset-password" && request.method === "POST") {
          budget.take("auth:reset", 30);
          const input = validateAccountToken(await readBoundedJson(request, 8192), true),
            headers = new Headers(request.headers);
          headers.delete("content-length");
          return forwardAuthentication(
            new Request(request.url, { method: "POST", headers, body: JSON.stringify(input) }),
          );
        }
        if (path === "/api/auth/get-session" && request.method === "GET") {
          const session = await auth.api.getSession({ headers: request.headers });
          if (!sessionIsCurrent(session)) return json(null);
          return json({
            user: {
              id: session.user.id,
              ...(typeof session.user.name === "string" ? { name: session.user.name } : {}),
              ...(typeof session.user.email === "string" ? { email: session.user.email } : {}),
              emailVerified: session.user.emailVerified === true,
              ...(typeof session.user.twoFactorEnabled === "boolean"
                ? { twoFactorEnabled: session.user.twoFactorEnabled }
                : {}),
            },
            session: { id: session.session.id, expiresAt: session.session.expiresAt },
          });
        }
        if (path === "/api/auth/sign-out" && request.method === "POST") {
          await readBoundedJson(request, 1024);
          const headers = new Headers(request.headers);
          headers.delete("content-length");
          const response = await forwardAuthentication(
            new Request(request.url, { method: "POST", headers, body: "{}" }),
          );
          return response.ok ? withAccountTheme(response, "system", origin) : response;
        }
        return json({ error: "Authentication operation unavailable" }, 404);
      }
      if (url.pathname.startsWith("/api/platform-admin/")) {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(session, true))
          return json({ error: "Authentication required" }, 401);
        const identity = {
          userId: session.user.id,
          sessionId: session.session.id,
          expiresAt: new Date(session.session.expiresAt).getTime(),
          revoked: false,
        };
        if (url.pathname === "/api/platform-admin/access" && request.method === "GET") {
          budget.take("platform-admin:access:" + session.user.id, 30);
          return json(await platformAdminPrerequisites(pool, session.user.id));
        }
        if (url.pathname === "/api/platform-admin/session/status" && request.method === "GET") {
          budget.take("platform-admin:session:status:" + session.user.id, 30);
          return json(await inspectPlatformAdminSession(pool, identity));
        }
        if (url.pathname === "/api/platform-admin/session" && request.method === "GET") {
          budget.take("platform-admin:session:read:" + session.user.id, 30);
          return json(await readPlatformAdminSession(pool, identity));
        }
        if (url.pathname === "/api/platform-admin/session/open" && request.method === "POST") {
          budget.take("platform-admin:open:" + session.user.id, 5, 15 * 60_000);
          const input = await readBoundedJson(request, 4096);
          if (
            !isRecord(input) ||
            !onlyKeys(input, ["currentPassword", "code"]) ||
            typeof input["currentPassword"] !== "string" ||
            input["currentPassword"].length < 12 ||
            input["currentPassword"].length > 128 ||
            !input["currentPassword"].trim() ||
            typeof input["code"] !== "string" ||
            input["code"].length < 6 ||
            input["code"].length > 64
          )
            throw new RequestRejected(400, "Check the administrator verification details");
          await platformAdminPrerequisites(pool, session.user.id);
          const proofError = await passwordProof(auth, request, input["currentPassword"]);
          if (proofError) return proofError;
          if (!auth.api.verifyTOTP)
            return json({ error: "Administrator MFA verification unavailable" }, 503);
          let totpProof: Response;
          try {
            totpProof = await auth.api.verifyTOTP({
              headers: request.headers,
              body: { code: input["code"] },
              asResponse: true,
            });
          } catch (error) {
            if (
              error &&
              typeof error === "object" &&
              "statusCode" in error &&
              [400, 401, 403].includes(Number(error.statusCode))
            )
              return json({ error: "Administrator MFA verification failed" }, 403);
            throw error;
          }
          if (!totpProof.ok) {
            if (totpProof.status >= 500)
              return json({ error: "Administrator MFA verification unavailable" }, 503);
            return json({ error: "Administrator MFA verification failed" }, 403);
          }
          return json(await openPlatformAdminSession(pool, identity));
        }
        if (url.pathname === "/api/platform-admin/session/reauth" && request.method === "POST") {
          budget.take("platform-admin:reauth:" + session.user.id, 5, 15 * 60_000);
          const input = await readBoundedJson(request, 2048);
          if (
            !isRecord(input) ||
            !onlyKeys(input, ["currentPassword"]) ||
            typeof input["currentPassword"] !== "string" ||
            input["currentPassword"].length < 12 ||
            input["currentPassword"].length > 128 ||
            !input["currentPassword"].trim()
          )
            throw new RequestRejected(400, "Check your current password");
          const proofError = await passwordProof(auth, request, input["currentPassword"]);
          if (proofError) return proofError;
          return json(await reauthenticatePlatformAdminSession(pool, identity));
        }
        if (url.pathname === "/api/platform-admin/session/close" && request.method === "POST") {
          budget.take("platform-admin:close:" + session.user.id, 30);
          await readBoundedJson(request, 1024);
          return json(await closePlatformAdminSession(pool, identity));
        }
        if (url.pathname === "/api/platform-admin/health" && request.method === "GET") {
          budget.take("platform-admin:health:" + session.user.id, 30);
          return json({
            ...(await platformHealth(pool, identity)),
            process: metrics.snapshot(),
            pool: options.poolStats?.() ?? null,
            version: /^[A-Za-z0-9._+-]{1,80}$/.test(process.env["BOOKSLOT_BUILD_VERSION"] ?? "")
              ? process.env["BOOKSLOT_BUILD_VERSION"]
              : null,
          });
        }
        if (url.pathname === "/api/platform-admin/jobs" && request.method === "GET") {
          budget.take("platform-admin:jobs:read:" + session.user.id, 60);
          const rawLimit = url.searchParams.get("limit");
          const limit = rawLimit === null ? 50 : Number(rawLimit);
          if (!Number.isInteger(limit) || limit < 1 || limit > 100)
            return json({ error: "Invalid page size" }, 400);
          const beforeAt = url.searchParams.get("beforeAt") || undefined;
          const beforeId = url.searchParams.get("beforeId") || undefined;
          if (!!beforeAt !== !!beforeId) return json({ error: "Invalid page cursor" }, 400);
          const organizationId = url.searchParams.get("organizationId") || undefined;
          if (organizationId && !uuid.test(organizationId))
            return json({ error: "Invalid tenant filter" }, 400);
          return json(
            await platformJobsPage(pool, identity, {
              limit,
              ...(organizationId ? { organizationId } : {}),
              ...(beforeAt ? { beforeAt } : {}),
              ...(beforeId ? { beforeId } : {}),
            }),
          );
        }
        if (url.pathname === "/api/platform-admin/audit" && request.method === "GET") {
          budget.take("platform-admin:audit:read:" + session.user.id, 30);
          const rawLimit = url.searchParams.get("limit");
          const limit = rawLimit === null ? 50 : Number(rawLimit);
          if (!Number.isInteger(limit) || limit < 1 || limit > 100)
            return json({ error: "Invalid page size" }, 400);
          const beforeAt = url.searchParams.get("beforeAt") || undefined;
          const beforeId = url.searchParams.get("beforeId") || undefined;
          if (!!beforeAt !== !!beforeId) return json({ error: "Invalid page cursor" }, 400);
          return json(
            await platformAuditPage(pool, identity, {
              limit,
              ...(beforeAt ? { beforeAt } : {}),
              ...(beforeId ? { beforeId } : {}),
            }),
          );
        }
        const supportTicket = /^\/api\/platform-admin\/support\/([0-9a-f-]+)(?:\/action)?$/.exec(
          url.pathname,
        );
        if (url.pathname === "/api/platform-admin/support" && request.method === "GET") {
          budget.take("platform-admin:support:read:" + session.user.id, 60);
          const rawLimit = url.searchParams.get("limit");
          const limit = rawLimit === null ? 50 : Number(rawLimit);
          const beforeAt = url.searchParams.get("beforeAt") || undefined;
          const beforeId = url.searchParams.get("beforeId") || undefined;
          const state = url.searchParams.get("state") || undefined;
          if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !!beforeAt !== !!beforeId)
            throw new RequestRejected(400, "Invalid support ticket page");
          return json(
            await platformSupportPage(pool, identity, {
              limit,
              ...(state
                ? { state: state as "open" | "waiting_on_support" | "waiting_on_user" | "closed" }
                : {}),
              ...(beforeAt ? { beforeAt, beforeId: beforeId! } : {}),
            }),
          );
        }
        if (url.pathname === "/api/platform-admin/support/operators" && request.method === "GET") {
          budget.take("platform-admin:support:operators:" + session.user.id, 30);
          return json(await platformSupportOperators(pool, identity));
        }
        if (
          supportTicket &&
          uuid.test(supportTicket[1]!) &&
          request.method === "GET" &&
          !url.pathname.endsWith("/action")
        ) {
          budget.take("platform-admin:support:detail:" + session.user.id, 90);
          return json(await platformSupportTicket(pool, identity, supportTicket[1]!));
        }
        if (
          supportTicket &&
          uuid.test(supportTicket[1]!) &&
          request.method === "POST" &&
          url.pathname.endsWith("/action")
        ) {
          budget.take("platform-admin:support:operate:" + session.user.id, 30, 60_000);
          const input = await readBoundedJson(request, 8192);
          return json(await platformSupportAction(pool, identity, supportTicket[1]!, input));
        }
        if (url.pathname === "/api/platform-admin/jobs/action" && request.method === "POST") {
          budget.take("platform-admin:jobs:operate:" + session.user.id, 15, 60_000);
          const input = await readBoundedJson(request, 4096);
          if (
            !isRecord(input) ||
            !onlyKeys(input, ["action", "organizationId", "jobId", "reason", "requestId"]) ||
            typeof input["action"] !== "string" ||
            typeof input["reason"] !== "string" ||
            (input["requestId"] !== undefined &&
              (typeof input["requestId"] !== "string" || !uuid.test(input["requestId"]))) ||
            (input["organizationId"] !== undefined &&
              typeof input["organizationId"] !== "string") ||
            (input["jobId"] !== undefined && typeof input["jobId"] !== "string")
          )
            throw new RequestRejected(400, "Check the operator action details");
          return json(
            await operatePlatformJob(pool, identity, {
              action: input["action"] as PlatformJobAction,
              reason: input["reason"],
              ...(typeof input["requestId"] === "string" ? { requestId: input["requestId"] } : {}),
              ...(typeof input["organizationId"] === "string"
                ? { organizationId: input["organizationId"] }
                : {}),
              ...(typeof input["jobId"] === "string" ? { jobId: input["jobId"] } : {}),
            }),
          );
        }
        return json({ error: "Not found" }, 404);
      }
      const supportRoute = /^\/api\/support\/tickets(?:\/([0-9a-f-]+)(?:\/(action))?)?$/.exec(
        url.pathname,
      );
      if (supportRoute && (!supportRoute[1] || uuid.test(supportRoute[1]!))) {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(session, true))
          return json({ error: "Authentication required" }, 401);
        budget.take("support:tickets:" + session.user.id, 30, 60_000);
        const identity = {
          userId: session.user.id,
          sessionId: session.session.id,
          expiresAt: new Date(session.session.expiresAt).getTime(),
          revoked: false,
        };
        if (request.method === "GET" && !supportRoute[1]) {
          const organizationId = url.searchParams.get("organizationId") || "";
          if (!uuid.test(organizationId)) throw new RequestRejected(400, "Workspace required");
          return json(await listSupportTickets(pool, organizationId, identity));
        }
        if (request.method === "GET" && supportRoute[1] && !supportRoute[2]) {
          const organizationId = url.searchParams.get("organizationId") || "";
          if (!uuid.test(organizationId)) throw new RequestRejected(400, "Workspace required");
          return json(await readSupportTicket(pool, organizationId, identity, supportRoute[1]));
        }
        if (request.method === "POST" && !supportRoute[1]) {
          const input = await readBoundedJson(request, 8192);
          if (
            !isRecord(input) ||
            typeof input["organizationId"] !== "string" ||
            !uuid.test(input["organizationId"])
          )
            throw new RequestRejected(400, "Workspace required");
          const { organizationId, ...command } = input;
          const ticket = await createSupportTicket(pool, organizationId, identity, command);
          return json(ticket, 201);
        }
        if (request.method === "POST" && supportRoute[1] && supportRoute[2] === "action") {
          const input = await readBoundedJson(request, 8192);
          if (
            !isRecord(input) ||
            typeof input["organizationId"] !== "string" ||
            !uuid.test(input["organizationId"])
          )
            throw new RequestRejected(400, "Workspace required");
          const { organizationId, ...command } = input;
          return json(
            await supportTicketUserAction(
              pool,
              organizationId as string,
              identity,
              supportRoute[1],
              command,
            ),
          );
        }
        return json({ error: "Method not allowed" }, 405);
      }
      const accountSessions = /^\/api\/account\/sessions\/(search|revoke)$/.exec(url.pathname);
      if (accountSessions && request.method === "POST") {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(session, true))
          return json({ error: "Authentication required" }, 401);
        budget.take("account:sessions:all", 120);
        const input = await readBoundedJson(request, 8192);
        if (accountSessions[1] === "search") {
          budget.take("account:sessions:read:" + session.user.id, 60);
          return json(await accountSessionPage(pool, session.user.id, session.session.id, input));
        }
        budget.take("account:sessions:confirm:" + session.user.id, 5, 15 * 60000);
        const command = validateSessionRevocation(input);
        if (!auth.api.verifyPassword)
          return json({ error: "Password confirmation unavailable" }, 503);
        let proof: Response;
        try {
          proof = await auth.api.verifyPassword({
            headers: request.headers,
            body: { password: command.password },
            asResponse: true,
          });
        } catch (error) {
          if (
            error &&
            typeof error === "object" &&
            "statusCode" in error &&
            [400, 401, 403].includes(Number(error.statusCode))
          )
            return json({ error: "Password confirmation failed" }, 403);
          throw error;
        }
        if (!proof.ok) {
          if (proof.status >= 500) throw new Error("Password confirmation unavailable");
          return json({ error: "Password confirmation failed" }, 403);
        }
        const confirmation: unknown = await proof.json();
        if (!isRecord(confirmation) || confirmation["status"] !== true)
          throw new Error("Password confirmation unavailable");
        const token =
          command.mode === "one"
            ? await ownedSessionToken(pool, session.user.id, command.sessionId!)
            : null;
        if (command.mode === "one" && !token) return json({ status: true, currentRevoked: false });
        const path =
          command.mode === "one"
            ? "revoke-session"
            : command.mode === "all"
              ? "revoke-sessions"
              : "revoke-other-sessions";
        const headers = new Headers(request.headers);
        headers.delete("content-length");
        const response = await forwardAuthentication(
          new Request(origin + "/api/auth/" + path, {
            method: "POST",
            headers,
            body: JSON.stringify(command.mode === "one" ? { token } : {}),
          }),
        );
        if (!response.ok)
          return json(
            {
              error:
                "Session revocation could not be confirmed. Refresh your sessions before retrying.",
            },
            response.status,
          );
        const result: unknown = await response.json();
        if (!isRecord(result) || result["status"] !== true)
          return json(
            {
              error:
                "Session revocation could not be confirmed. Refresh your sessions before retrying.",
            },
            503,
          );
        const outgoing = new Headers(response.headers);
        outgoing.delete("content-length");
        outgoing.set("content-type", "application/json");
        return new Response(
          JSON.stringify({
            status: true,
            currentRevoked:
              command.mode === "all" ||
              (command.mode === "one" && command.sessionId === session.session.id),
          }),
          { status: 200, headers: outgoing },
        );
      }
      if (url.pathname === "/api/account/verify-email" && request.method === "POST") {
        budget.take("auth:verify", 60);
        const input = validateEmailVerification(await readBoundedJson(request, 8192));
        const headers = new Headers(request.headers);
        headers.delete("content-length");
        return forwardAuthentication(
          new Request(origin + "/api/auth/email-otp/verify-email", {
            method: "POST",
            headers,
            body: JSON.stringify({ email: input.email, otp: input.token }),
          }),
        );
      }
      if (url.pathname === "/api/workspaces" && request.method === "GET") {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(session, true))
          return json({ error: "Authentication required" }, 401);
        const workspaces = await inTenantTransaction(
          pool,
          "user-list",
          async (connection) =>
            rows(
              connection,
              `SELECT o.id,o.name,o.slug,o.published,o.version,o.event_token AS "eventCursor",m.role FROM organizations o
            JOIN memberships m ON m.organization_id=o.id WHERE m.user_id=$1 AND m.active ORDER BY o.created_at,o.id LIMIT 500`,
              [session.user.id],
            ),
          session.user.id,
        );
        return json({ workspaces });
      }
      if (url.pathname === "/api/account/onboarding") {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(session, true))
          return json({ error: "Authentication required" }, 401);
        if (request.method === "GET") {
          budget.take("setup:onboarding:read:" + session.user.id, 120);
          return json(await getWorkspaceOnboarding(pool, session.user.id));
        }
        if (request.method === "POST") {
          budget.take("setup:onboarding:start:" + session.user.id, 20, 60 * 60 * 1000);
          const input = await readBoundedJson(request, 1024);
          if (
            !isRecord(input) ||
            !onlyKeys(input, ["startFresh"]) ||
            typeof input["startFresh"] !== "boolean"
          )
            throw new BookingFailure("INVALID");
          return json(await startWorkspaceOnboarding(pool, session.user.id, input["startFresh"]));
        }
        return json({ error: "Method not allowed" }, 405);
      }
      if (url.pathname === "/api/account/onboarding/step" && request.method === "POST") {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(session, true))
          return json({ error: "Authentication required" }, 401);
        budget.take("setup:onboarding:step:" + session.user.id, 180);
        const input = await readBoundedJson(request, 8192);
        if (
          !isRecord(input) ||
          !onlyKeys(input, ["draftId", "step", "expectedVersion", "data"]) ||
          typeof input["draftId"] !== "string"
        )
          throw new BookingFailure("INVALID");
        return json(
          await saveWorkspaceOnboardingStep(
            pool,
            session.user.id,
            input["draftId"],
            input["step"],
            input["expectedVersion"],
            input["data"],
          ),
        );
      }
      if (url.pathname === "/api/account/onboarding/complete" && request.method === "POST") {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(session, true))
          return json({ error: "Authentication required" }, 401);
        budget.take("setup:onboarding:complete:" + session.user.id, 20, 60 * 60 * 1000);
        const input = await readBoundedJson(request, 1024);
        if (
          !isRecord(input) ||
          !onlyKeys(input, ["draftId", "expectedVersion"]) ||
          typeof input["draftId"] !== "string"
        )
          throw new BookingFailure("INVALID");
        return json(
          await completeWorkspaceOnboarding(
            pool,
            session.user.id,
            input["draftId"],
            input["expectedVersion"],
          ),
          201,
        );
      }
      if (url.pathname === "/api/account/invitations/accept" && request.method === "POST") {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(session, true))
          return json({ error: "Authentication required" }, 401);
        const input = await readBoundedJson(request, 2048);
        if (
          !isRecord(input) ||
          !onlyKeys(input, ["workspaceId", "token"]) ||
          typeof input["workspaceId"] !== "string" ||
          !uuid.test(input["workspaceId"]) ||
          typeof input["token"] !== "string"
        )
          throw new BookingFailure("NOT_FOUND");
        budget.take("workspace:invitation:accept:" + session.user.id, 12, 60000);
        if (typeof session.user.email !== "string") throw new AccessDenied();
        return json(
          await acceptWorkspaceInvitation(
            pool,
            input["workspaceId"],
            {
              userId: session.user.id,
              sessionId: session.session.id,
              expiresAt: new Date(session.session.expiresAt).getTime(),
              revoked: false,
            },
            session.user.email,
            input["token"],
          ),
        );
      }
      const workspaceInvitationRoute =
        /^\/api\/workspace\/([0-9a-f-]+)\/invitations(?:\/([0-9a-f-]+)\/(resend|revoke))?$/.exec(
          url.pathname,
        );
      if (workspaceInvitationRoute && uuid.test(workspaceInvitationRoute[1]!)) {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(session, true))
          return json({ error: "Authentication required" }, 401);
        const organizationId = workspaceInvitationRoute[1]!;
        const invitationId = workspaceInvitationRoute[2];
        const action = workspaceInvitationRoute[3];
        const identity = {
          userId: session.user.id,
          sessionId: session.session.id,
          expiresAt: new Date(session.session.expiresAt).getTime(),
          revoked: false,
        };
        if (!invitationId && request.method === "GET")
          return json({
            ...(await listWorkspaceInvitations(pool, organizationId, identity)),
            deliveryAvailable: auth.deliveryReady === true,
          });
        if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
        budget.take("workspace:invitation:" + session.user.id, 30, 60 * 60 * 1000);
        const input = await readBoundedJson(request, 4096);
        if (invitationId) {
          if (!isRecord(input) || !onlyKeys(input, [])) throw new BookingFailure("INVALID");
          if (action === "revoke")
            return json(
              await revokeWorkspaceInvitation(pool, organizationId, invitationId, identity),
            );
          if (auth.deliveryReady !== true || !auth.sendWorkspaceInvitation)
            return json({ error: "INVITATION_DELIVERY_UNAVAILABLE" }, 503);
          const result = await resendWorkspaceInvitation(
            pool,
            organizationId,
            invitationId,
            identity,
          );
          if (!result.token) throw new Error("Invitation token unavailable");
          try {
            await auth.sendWorkspaceInvitation({
              to: result.email,
              workspaceId: organizationId,
              token: result.token,
            });
          } catch {
            return json({ error: "INVITATION_DELIVERY_UNAVAILABLE" }, 503);
          }
          const { token: _token, created: _created, ...invitation } = result;
          return json({ invitation, queued: true });
        }
        if (
          !isRecord(input) ||
          !onlyKeys(input, ["email", "role", "operationId"]) ||
          typeof input["email"] !== "string" ||
          typeof input["role"] !== "string" ||
          typeof input["operationId"] !== "string"
        )
          throw new BookingFailure("INVALID");
        if (auth.deliveryReady !== true || !auth.sendWorkspaceInvitation)
          return json({ error: "INVITATION_DELIVERY_UNAVAILABLE" }, 503);
        const result = await createWorkspaceInvitation(pool, organizationId, identity, {
          email: input["email"],
          role: input["role"],
          operationId: input["operationId"],
        });
        if (result.created && result.token) {
          try {
            await auth.sendWorkspaceInvitation({
              to: result.email,
              workspaceId: organizationId,
              token: result.token,
            });
          } catch {
            return json({ error: "INVITATION_DELIVERY_UNAVAILABLE" }, 503);
          }
        }
        const { token: _token, created: _created, ...invitation } = result;
        return json({ invitation, queued: result.created });
      }
      const workspaceMembersRoute = /^\/api\/workspace\/([0-9a-f-]+)\/members(?:\/([^/]+))?$/.exec(
        url.pathname,
      );
      if (workspaceMembersRoute && uuid.test(workspaceMembersRoute[1]!)) {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(session, true))
          return json({ error: "Authentication required" }, 401);
        const identity = {
          userId: session.user.id,
          sessionId: session.session.id,
          expiresAt: new Date(session.session.expiresAt).getTime(),
          revoked: false,
        };
        if (request.method === "GET" && !workspaceMembersRoute[2]) {
          budget.take("workspace:members:read:" + session.user.id, 60);
          return json(await listWorkspaceMembers(pool, workspaceMembersRoute[1]!, identity));
        }
        if (request.method === "POST" && workspaceMembersRoute[2]) {
          budget.take("workspace:members:change:" + session.user.id, 10, 60 * 60 * 1000);
          let targetUserId: string;
          try {
            targetUserId = decodeURIComponent(workspaceMembersRoute[2]);
          } catch {
            throw new RequestRejected(400, "Check the member identifier");
          }
          const input = await readBoundedJson(request, 4096);
          if (
            !isRecord(input) ||
            !onlyKeys(input, ["role", "active", "staffId", "expectedVersion", "currentPassword"]) ||
            typeof input["active"] !== "boolean" ||
            !Number.isInteger(input["expectedVersion"]) ||
            Number(input["expectedVersion"]) < 1 ||
            typeof input["currentPassword"] !== "string" ||
            input["currentPassword"].length < 12 ||
            input["currentPassword"].length > 128 ||
            !input["currentPassword"].trim()
          )
            throw new RequestRejected(400, "Check the member update");
          const proofError = await passwordProof(auth, request, input["currentPassword"]);
          if (proofError) return proofError;
          return json(
            await updateWorkspaceMember(pool, workspaceMembersRoute[1]!, identity, targetUserId, {
              ...(input["role"] !== undefined ? { role: input["role"] } : {}),
              active: input["active"],
              ...(input["staffId"] !== undefined ? { staffId: input["staffId"] } : {}),
              expectedVersion: input["expectedVersion"],
            }),
          );
        }
        return json({ error: "Method not allowed" }, 405);
      }
      const ownerTransferRoute =
        /^\/api\/workspace\/([0-9a-f-]+)\/owner-transfer(?:\/([0-9a-f-]+)\/(accept|cancel))?$/.exec(
          url.pathname,
        );
      if (ownerTransferRoute && uuid.test(ownerTransferRoute[1]!)) {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(session, true))
          return json({ error: "Authentication required" }, 401);
        const organizationId = ownerTransferRoute[1]!;
        const identity = {
          userId: session.user.id,
          sessionId: session.session.id,
          expiresAt: new Date(session.session.expiresAt).getTime(),
          revoked: false,
        };
        if (request.method === "GET" && !ownerTransferRoute[2]) {
          budget.take("workspace:owner-transfer:read:" + session.user.id, 60);
          return json(await readWorkspaceOwnerTransfer(pool, organizationId, identity));
        }
        if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
        budget.take("workspace:owner-transfer:change:" + session.user.id, 8, 60 * 60 * 1000);
        const input = await readBoundedJson(request, 4096);
        if (!isRecord(input) || typeof input["currentPassword"] !== "string")
          throw new RequestRejected(400, "Check the ownership request");
        const currentPassword = input["currentPassword"];
        if (currentPassword.length < 12 || currentPassword.length > 128 || !currentPassword.trim())
          throw new RequestRejected(400, "Check your current password");
        const proofError = await passwordProof(auth, request, currentPassword);
        if (proofError) return proofError;
        if (!ownerTransferRoute[2]) {
          if (
            !onlyKeys(input, [
              "targetUserId",
              "operationId",
              "expectedVersion",
              "currentPassword",
            ]) ||
            typeof input["targetUserId"] !== "string" ||
            typeof input["operationId"] !== "string" ||
            !Number.isInteger(input["expectedVersion"])
          )
            throw new RequestRejected(400, "Check the ownership request");
          return json(
            await requestWorkspaceOwnerTransfer(pool, organizationId, identity, {
              targetUserId: input["targetUserId"],
              operationId: input["operationId"],
              expectedVersion: input["expectedVersion"],
            }),
          );
        }
        if (!onlyKeys(input, ["consent", "currentPassword"]))
          throw new RequestRejected(400, "Check the ownership decision");
        return json(
          ownerTransferRoute[3] === "accept"
            ? await respondWorkspaceOwnerTransfer(
                pool,
                organizationId,
                ownerTransferRoute[2],
                identity,
                input["consent"],
              )
            : await cancelWorkspaceOwnerTransfer(
                pool,
                organizationId,
                ownerTransferRoute[2],
                identity,
              ),
        );
      }
      const ownerMfaPolicyRoute = /^\/api\/workspace\/([0-9a-f-]+)\/security\/owner-mfa$/.exec(
        url.pathname,
      );
      if (ownerMfaPolicyRoute && uuid.test(ownerMfaPolicyRoute[1]!)) {
        if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
        const session = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(session, true))
          return json({ error: "Authentication required" }, 401);
        budget.take("workspace:owner-mfa:" + session.user.id, 8, 60 * 60 * 1000);
        const input = await readBoundedJson(request, 4096);
        if (
          !isRecord(input) ||
          !onlyKeys(input, ["required", "expectedVersion", "currentPassword"]) ||
          typeof input["required"] !== "boolean" ||
          !Number.isInteger(input["expectedVersion"]) ||
          Number(input["expectedVersion"]) < 1 ||
          typeof input["currentPassword"] !== "string" ||
          input["currentPassword"].length < 12 ||
          input["currentPassword"].length > 128 ||
          !input["currentPassword"].trim()
        )
          throw new RequestRejected(400, "Check the owner security settings");
        const organizationId = ownerMfaPolicyRoute[1]!;
        const identity = {
          userId: session.user.id,
          sessionId: session.session.id,
          expiresAt: new Date(session.session.expiresAt).getTime(),
          revoked: false,
        };
        await workspaceOwnerMfaPolicy(pool, organizationId, identity);
        const proofError = await passwordProof(auth, request, input["currentPassword"]);
        if (proofError) return proofError;
        return json(
          await setWorkspaceOwnerMfaPolicy(pool, organizationId, identity, {
            required: input["required"],
            expectedVersion: input["expectedVersion"],
          }),
        );
      }
      if (url.pathname === "/api/workspaces/creation-status" && request.method === "POST") {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(session, true))
          return json({ error: "Authentication required" }, 401);
        budget.take("setup:status:" + session.user.id, 120);
        const input = await readBoundedJson(request, 1024);
        if (!isRecord(input) || !onlyKeys(input, ["operationId"]))
          throw new BookingFailure("INVALID");
        return json(await workspaceCreationStatus(pool, session.user.id, input["operationId"]));
      }
      const publicRoute = /^\/api\/public\/([0-9a-f-]+)\/(config|slots|availability)$/.exec(
        url.pathname,
      );
      if (publicRoute && uuid.test(publicRoute[1]!) && request.method === "GET") {
        budget.take("public:read:all", 600);
        budget.take("public:read:" + publicRoute[1]!.toLowerCase(), 180);
        if (publicRoute[2] === "availability") {
          const serviceId = url.searchParams.get("serviceId") || "",
            staffId = url.searchParams.get("staffId") || "",
            month = url.searchParams.get("month") || "";
          if (!uuid.test(serviceId) || (staffId && !uuid.test(staffId)))
            return json({ error: "Invalid selection" }, 400);
          return json(await readPublicMonth(pool, publicRoute[1]!, { serviceId, staffId, month }));
        }
        const selection =
          publicRoute[2] === "slots"
            ? {
                serviceId: url.searchParams.get("serviceId") || "",
                staffId: url.searchParams.get("staffId") || "",
                date: url.searchParams.get("date") || "",
              }
            : undefined;
        if (selection && (!uuid.test(selection.serviceId) || !uuid.test(selection.staffId)))
          return json({ error: "Invalid selection" }, 400);
        return json(await readPublicBusiness(pool, publicRoute[1]!, selection));
      }
      if (url.pathname === "/api/public/waitlist/verify" && request.method === "POST") {
        budget.take("waitlist:verify:all", 120);
        const input = await readBoundedJson(request, 2048);
        if (
          !isRecord(input) ||
          !onlyKeys(input, ["workspaceId", "entryId", "token"]) ||
          typeof input["workspaceId"] !== "string" ||
          !uuid.test(input["workspaceId"]) ||
          typeof input["entryId"] !== "string" ||
          !uuid.test(input["entryId"]) ||
          typeof input["token"] !== "string" ||
          !/^[A-Za-z0-9_-]{43}$/.test(input["token"])
        )
          return json({ error: "Verification link is invalid or expired." }, 404);
        budget.take("waitlist:verify:" + input["workspaceId"], 20, 60_000);
        return json(
          await verifyWaitlistContact(pool, input["workspaceId"], input["entryId"], input["token"]),
        );
      }
      if (url.pathname === "/api/public/waitlist/offer" && request.method === "POST") {
        budget.take("waitlist:offer:all", 120);
        const input = await readBoundedJson(request, 2048);
        if (
          !isRecord(input) ||
          typeof input["workspaceId"] !== "string" ||
          !uuid.test(input["workspaceId"])
        )
          return json({ error: "Offer link is invalid or expired." }, 404);
        budget.take("waitlist:offer:" + input["workspaceId"], 20, 60_000);
        return json(await respondToRecoveryOffer(pool, input));
      }
      const waitlistVerification =
        /^\/api\/workspace\/([0-9a-f-]+)\/waitlist\/([0-9a-f-]+)\/verification$/.exec(url.pathname);
      if (
        waitlistVerification &&
        uuid.test(waitlistVerification[1]!) &&
        uuid.test(waitlistVerification[2]!) &&
        request.method === "POST"
      ) {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(session, true))
          return json({ error: "Authentication required" }, 401);
        budget.take("waitlist:verification-issue:" + session.user.id, 20, 60_000);
        const input = await readBoundedJson(request, 1024);
        if (!isRecord(input) || !onlyKeys(input, [])) throw new BookingFailure("INVALID");
        return json(
          await issueWaitlistVerificationLink(
            pool,
            waitlistVerification[1]!,
            waitlistVerification[2]!,
            {
              userId: session.user.id,
              sessionId: session.session.id,
              expiresAt: new Date(session.session.expiresAt).getTime(),
              revoked: false,
            },
            origin,
          ),
        );
      }
      const issueOfferRoute = /^\/api\/workspace\/([0-9a-f-]+)\/waitlist\/offers$/.exec(
        url.pathname,
      );
      if (issueOfferRoute && uuid.test(issueOfferRoute[1]!) && request.method === "POST") {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(session, true))
          return json({ error: "Authentication required" }, 401);
        budget.take("waitlist:offer-issue:" + session.user.id, 20, 60_000);
        const input = await readBoundedJson(request, 2048);
        return json(
          await issueRecoveryOffer(
            pool,
            issueOfferRoute[1]!,
            {
              userId: session.user.id,
              sessionId: session.session.id,
              expiresAt: new Date(session.session.expiresAt).getTime(),
              revoked: false,
            },
            input,
            origin,
          ),
          201,
        );
      }
      const slotActionRoute =
        /^\/api\/workspace\/([0-9a-f-]+)\/waitlist\/slots\/([0-9a-f-]+)\/(skip|return-public)$/.exec(
          url.pathname,
        );
      if (
        slotActionRoute &&
        uuid.test(slotActionRoute[1]!) &&
        uuid.test(slotActionRoute[2]!) &&
        request.method === "POST"
      ) {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(session, true))
          return json({ error: "Authentication required" }, 401);
        budget.take("waitlist:slot-action:" + session.user.id, 60);
        await expireDueRecoveryOffers(pool, slotActionRoute[1]!);
        const identity = {
          userId: session.user.id,
          sessionId: session.session.id,
          expiresAt: new Date(session.session.expiresAt).getTime(),
          revoked: false,
        };
        const input = await readBoundedJson(request, 2048);
        return json(
          slotActionRoute[3] === "skip"
            ? await skipWaitlistCandidateForSlot(
                pool,
                slotActionRoute[1]!,
                slotActionRoute[2]!,
                identity,
                input,
              )
            : await returnReleasedSlotToPublic(
                pool,
                slotActionRoute[1]!,
                slotActionRoute[2]!,
                identity,
                input,
              ),
        );
      }
      const receiptRoute = /^\/api\/public\/([0-9a-f-]+)\/booking-status$/.exec(url.pathname);
      if (receiptRoute && uuid.test(receiptRoute[1]!) && request.method === "POST") {
        budget.take("public:receipt:all", 240);
        budget.take("public:receipt:" + receiptRoute[1]!.toLowerCase(), 40);
        const input = await readBoundedJson(request, 1024);
        if (
          !isRecord(input) ||
          !onlyKeys(input, ["idempotencyKey"]) ||
          typeof input["idempotencyKey"] !== "string" ||
          !uuid.test(input["idempotencyKey"])
        )
          return json({ error: "INVALID" }, 400);
        const key = input["idempotencyKey"],
          id = receiptRoute[1]!;
        // Only a previously generated high-entropy operation capability can retrieve a receipt.
        // Return no contact, service, appointment time, or customer data.
        return json(
          await inTenantTransaction(pool, id, async (connection) => {
            const [record] = await rows<{ id: string; status: string }>(
              connection,
              "SELECT id,status FROM appointments WHERE organization_id=$1 AND idempotency_key=$2",
              [id, key],
            );
            return record
              ? { found: true, id: record.id, status: record.status }
              : { found: false };
          }),
        );
      }
      const managementPublic =
        /^\/api\/public\/([0-9a-f-]+)\/manage\/(exchange|read|availability|change)$/.exec(
          url.pathname,
        );
      if (managementPublic && uuid.test(managementPublic[1]!) && request.method === "POST") {
        budget.take("management:all", 240);
        budget.take("management:tenant:" + managementPublic[1]!, 90);
        const input = await readBoundedJson(request, 4096);
        if (managementPublic[2] === "exchange")
          return json(await exchangeManagementLink(pool, managementPublic[1]!, input));
        const authorization = request.headers.get("authorization") || "";
        if (!/^Bearer [A-Za-z0-9_-]{43}$/.test(authorization)) throw new ManagementUnavailable();
        const token = authorization.slice(7);
        if (managementPublic[2] === "read") {
          if (!isRecord(input) || !onlyKeys(input, [])) throw new BookingFailure("INVALID");
          return json(await readManagedAppointment(pool, managementPublic[1]!, token));
        }
        return json(
          managementPublic[2] === "availability"
            ? await managedAvailability(pool, managementPublic[1]!, token, input)
            : await changeManagedAppointment(pool, managementPublic[1]!, token, input),
        );
      }
      const managementStaff =
        /^\/api\/workspace\/([0-9a-f-]+)\/management-links\/(issue|revoke)$/.exec(url.pathname);
      if (managementStaff && uuid.test(managementStaff[1]!) && request.method === "POST") {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(session, true))
          return json({ error: "Authentication required" }, 401);
        budget.take("management:staff:" + session.user.id, 20);
        const identity = {
            userId: session.user.id,
            sessionId: session.session.id,
            expiresAt: new Date(session.session.expiresAt).getTime(),
            revoked: false,
          },
          input = await readBoundedJson(request, 1024);
        if (managementStaff[2] === "issue")
          return json(
            await issueManagementLink(pool, managementStaff[1]!, identity, input, origin),
          );
        if (
          !isRecord(input) ||
          !onlyKeys(input, ["appointmentId"]) ||
          typeof input["appointmentId"] !== "string"
        )
          throw new BookingFailure("INVALID");
        return json(
          await revokeManagementLink(pool, managementStaff[1]!, identity, input["appointmentId"]),
        );
      }
      const appointmentRead =
        /^\/api\/workspace\/([0-9a-f-]+)\/appointments\/(search|calendar|overview|lens|([0-9a-f-]+)\/detail)$/.exec(
          url.pathname,
        );
      if (appointmentRead && uuid.test(appointmentRead[1]!) && request.method === "POST") {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(session, true))
          return json({ error: "Authentication required" }, 401);
        budget.take("appointments:read:" + session.user.id, 180);
        const identity = {
          userId: session.user.id,
          sessionId: session.session.id,
          expiresAt: new Date(session.session.expiresAt).getTime(),
          revoked: false,
        };
        const input = await readBoundedJson(request, 8192);
        return json(
          appointmentRead[2] === "lens"
            ? await appointmentLens(pool, appointmentRead[1]!, identity, input)
            : appointmentRead[2] === "overview"
              ? await appointmentOverviewPage(pool, appointmentRead[1]!, identity, input)
              : appointmentRead[2] === "calendar"
                ? await appointmentCalendarPage(pool, appointmentRead[1]!, identity, input)
                : appointmentRead[2] === "search"
                  ? await appointmentDirectoryPage(pool, appointmentRead[1]!, identity, input)
                  : await appointmentDetailPage(
                      pool,
                      appointmentRead[1]!,
                      identity,
                      appointmentRead[3]!,
                      input,
                    ),
        );
      }
      const customersRoute =
        /^\/api\/workspace\/([0-9a-f-]+)\/customers\/(search|([0-9a-f-]+)\/history)$/.exec(
          url.pathname,
        );
      if (customersRoute && uuid.test(customersRoute[1]!) && request.method === "POST") {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(session, true))
          return json({ error: "Authentication required" }, 401);
        budget.take("customers:read:" + session.user.id, 180);
        const identity = {
          userId: session.user.id,
          sessionId: session.session.id,
          expiresAt: new Date(session.session.expiresAt).getTime(),
          revoked: false,
        };
        const input = await readBoundedJson(request, 8192);
        return json(
          customersRoute[2] === "search"
            ? await customerDirectoryPage(pool, customersRoute[1]!, identity, input)
            : await customerHistoryPage(
                pool,
                customersRoute[1]!,
                identity,
                customersRoute[3]!,
                input,
              ),
        );
      }
      const staffAvailability = /^\/api\/workspace\/([0-9a-f-]+)\/availability$/.exec(url.pathname);
      if (staffAvailability && uuid.test(staffAvailability[1]!) && request.method === "GET") {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(session, true))
          return json({ error: "Authentication required" }, 401);
        budget.take("workspace:availability:" + session.user.id, 120);
        const serviceId = url.searchParams.get("serviceId") || "",
          staffId = url.searchParams.get("staffId") || "",
          excludeId = url.searchParams.get("excludeId") || "";
        if (
          !uuid.test(serviceId) ||
          (staffId && !uuid.test(staffId)) ||
          (excludeId && !uuid.test(excludeId))
        )
          throw new BookingFailure("INVALID");
        return json(
          await workspaceAvailability(
            pool,
            staffAvailability[1]!,
            {
              userId: session.user.id,
              sessionId: session.session.id,
              expiresAt: new Date(session.session.expiresAt).getTime(),
              revoked: false,
            },
            {
              serviceId,
              staffId,
              month: url.searchParams.get("month") || "",
              ...(excludeId ? { excludeId } : {}),
            },
          ),
        );
      }
      const waitlistRoute = /^\/api\/workspace\/([0-9a-f-]+)\/waitlist(?:\/([0-9a-f-]+))?$/.exec(
        url.pathname,
      );
      if (
        waitlistRoute &&
        uuid.test(waitlistRoute[1]!) &&
        (!waitlistRoute[2] || uuid.test(waitlistRoute[2]!))
      ) {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(session, true))
          return json({ error: "Authentication required" }, 401);
        const identity = {
          userId: session.user.id,
          sessionId: session.session.id,
          expiresAt: new Date(session.session.expiresAt).getTime(),
          revoked: false,
        };
        if (request.method === "GET" && !waitlistRoute[2]) {
          budget.take("waitlist:read:" + session.user.id, 120);
          await expireDueRecoveryOffers(pool, waitlistRoute[1]!);
          return json(await listWorkspaceWaitlist(pool, waitlistRoute[1]!, identity));
        }
        if (request.method === "POST") {
          budget.take("waitlist:write:" + session.user.id, 60);
          const input = await readBoundedJson(request, 4096);
          if (!waitlistRoute[2]) {
            const result = await joinWorkspaceWaitlist(pool, waitlistRoute[1]!, identity, input);
            return json(result, result.replayed ? 200 : 201);
          }
          return json(
            await cancelWorkspaceWaitlistEntry(
              pool,
              waitlistRoute[1]!,
              identity,
              waitlistRoute[2],
              input,
            ),
          );
        }
        return json({ error: "Method not allowed" }, 405);
      }
      const commandRoute = /^\/api\/workspace\/([0-9a-f-]+)\/(commands|operation-status)$/.exec(
        url.pathname,
      );
      const tenantAuditRoute = /^\/api\/workspace\/([0-9a-f-]+)\/audit(?:\/(export))?$/.exec(
        url.pathname,
      );
      if (tenantAuditRoute && uuid.test(tenantAuditRoute[1]!) && request.method === "GET") {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(session, true))
          return json({ error: "Authentication required" }, 401);
        budget.take("workspace:audit:" + session.user.id, 30);
        const identity = {
          userId: session.user.id,
          sessionId: session.session.id,
          expiresAt: new Date(session.session.expiresAt).getTime(),
          revoked: false,
        };
        const organizationId = tenantAuditRoute[1]!;
        const [member] = await inTenantTransaction(
          pool,
          organizationId,
          (connection) =>
            rows<Membership>(
              connection,
              `SELECT user_id AS "userId",organization_id::text AS "organizationId",role,active,staff_id::text AS "staffId" FROM memberships WHERE organization_id=$1 AND user_id=$2 FOR SHARE`,
              [organizationId, identity.userId],
            ),
          identity.userId,
        );
        requireWorkspacePermission(identity, member ?? null, organizationId, "audit:read");
        const rawCursor = new URL(request.url).searchParams.get("cursor");
        const cursor = rawCursor === null ? null : parseTenantAuditCursor(rawCursor);
        if (rawCursor !== null && cursor === null)
          throw new RequestRejected(400, "Invalid audit page cursor");
        if (tenantAuditRoute[2] === "export") {
          const rawLimit = new URL(request.url).searchParams.get("limit");
          const limit = rawLimit === null ? 1000 : Number(rawLimit);
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
            throw new RequestRejected(400, "Invalid audit export size");
          const result = await exportTenantAudit(pool, organizationId, identity, limit, cursor);
          return new Response(JSON.stringify(result), {
            headers: {
              "content-type": "application/json",
              "cache-control": "no-store",
              "content-disposition": 'attachment; filename="bookslot-audit.json"',
            },
          });
        }
        const rawLimit = new URL(request.url).searchParams.get("limit");
        const limit = rawLimit === null ? 50 : Number(rawLimit);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
          throw new RequestRejected(400, "Invalid audit page size");
        return json(await readTenantAuditPage(pool, organizationId, identity, limit, cursor));
      }
      if (commandRoute && uuid.test(commandRoute[1]!) && request.method === "POST") {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(session, true))
          return json({ error: "Authentication required" }, 401);
        budget.take("workspace:write:" + session.user.id, 120);
        const input = await readBoundedJson(request, 16384);
        if (commandRoute[2] === "operation-status") {
          if (
            !isRecord(input) ||
            !onlyKeys(input, ["operationId"]) ||
            typeof input["operationId"] !== "string"
          )
            throw new BookingFailure("INVALID");
          return json(
            await readAppointmentCommandReceipt(
              pool,
              commandRoute[1]!,
              {
                userId: session.user.id,
                sessionId: session.session.id,
                expiresAt: new Date(session.session.expiresAt).getTime(),
                revoked: false,
              },
              input["operationId"],
            ),
          );
        }
        const identity = {
          userId: session.user.id,
          sessionId: session.session.id,
          expiresAt: new Date(session.session.expiresAt).getTime(),
          revoked: false,
        };
        const execute =
          isRecord(input) && input["kind"] === "business.publication"
            ? executePublicationCommand
            : isRecord(input) &&
                typeof input["kind"] === "string" &&
                ["service.", "staff.", "preferences.", "business."].some((prefix) =>
                  (input["kind"] as string).startsWith(prefix),
                )
              ? executeResourceCommand
              : isRecord(input) &&
                  typeof input["kind"] === "string" &&
                  input["kind"].startsWith("customer.")
                ? executeCustomerCommand
                : executeAppointmentCommand;
        try {
          return json(await execute(pool, commandRoute[1]!, identity, input));
        } catch (error) {
          if (
            error instanceof AccessDenied &&
            isRecord(input) &&
            typeof input["operationId"] === "string" &&
            uuid.test(input["operationId"]) &&
            typeof input["kind"] === "string" &&
            (input["kind"].startsWith("appointment.") ||
              input["kind"].startsWith("customer.") ||
              input["kind"].startsWith("service.") ||
              input["kind"].startsWith("staff.") ||
              input["kind"].startsWith("preferences.") ||
              input["kind"].startsWith("business."))
          )
            await recordTenantCommandDenial(
              pool,
              commandRoute[1]!,
              identity,
              input["operationId"],
              input["kind"],
              input["kind"].startsWith("appointment.") ? "appointments:write" : "business:write",
            );
          throw error;
        }
      }
      const publishRoute = /^\/api\/workspace\/([0-9a-f-]+)\/publish$/.exec(url.pathname);
      if (publishRoute && uuid.test(publishRoute[1]!) && request.method === "POST") {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(session, true))
          return json({ error: "Authentication required" }, 401);
        budget.take("publish:" + session.user.id, 20);
        const id = publishRoute[1]!;
        return json(
          await executePublicationCommand(
            pool,
            id,
            {
              userId: session.user.id,
              sessionId: session.session.id,
              expiresAt: new Date(session.session.expiresAt).getTime(),
              revoked: false,
            },
            await readBoundedJson(request, 2048),
          ),
        );
      }
      if (url.pathname === "/api/workspaces" && request.method === "POST") {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(session, true))
          return json({ error: "Authentication required" }, 401);
        budget.take("setup:" + session.user.id, 10);
        const input = await readBoundedJson(request, 65536);
        let setup = input,
          operationId: string | undefined;
        if (isRecord(input) && "operationId" in input) {
          if (typeof input["operationId"] !== "string" || !uuid.test(input["operationId"]))
            throw new BookingFailure("INVALID");
          const { operationId: op, ...fields } = input;
          operationId = op as string;
          setup = fields;
        }
        const result = await createWorkspace(
          pool,
          session.user.id,
          setup as WorkspaceSetup,
          operationId,
        );
        return json(result, result.replayed ? 200 : 201);
      }
      const route = /^\/api\/(public|workspace)\/([0-9a-f-]+)\/(appointments|snapshot)$/.exec(
        url.pathname,
      );
      if (!route || !uuid.test(route[2]!)) return json({ error: "Not found" }, 404);
      const organizationId = route[2]!;
      if (route[1] === "public" && route[3] === "appointments" && request.method === "POST") {
        budget.take("public:booking:all", 120);
        budget.take("public:booking:" + organizationId.toLowerCase(), 30);
        const input = (await readBoundedJson(request, 16384)) as PublicBooking;
        const result = await createPublicBooking(pool, organizationId, input);
        return json(result, result.replayed ? 200 : 201);
      }
      if (route[1] === "workspace" && request.method === "GET") {
        const session = await auth.api.getSession({ headers: request.headers });
        if (!sessionIsCurrent(session, true))
          return json({ error: "Authentication required" }, 401);
        budget.take("workspace:read:" + session.user.id, 180);
        const page = Number(url.searchParams.get("page") || "0");
        if (!Number.isSafeInteger(page) || page < 0 || page > 100000)
          return json({ error: "Invalid page" }, 400);
        const appointments = await inTenantTransaction(
          pool,
          organizationId,
          async (connection) => {
            const [membership] = await rows<Membership>(
              connection,
              `SELECT user_id AS "userId", organization_id::text AS "organizationId", role, active, staff_id::text AS "staffId" FROM memberships
             WHERE organization_id = $1 AND user_id = $2 FOR SHARE`,
              [organizationId, session.user.id],
            );
            const actor = requireWorkspacePermission(
              {
                userId: session.user.id,
                sessionId: session.session.id,
                expiresAt: new Date(session.session.expiresAt).getTime(),
                revoked: false,
              },
              membership ?? null,
              organizationId,
              "appointments:read",
            );
            if (actor.role === "staff" && !membership?.staffId) throw new AccessDenied();
            if (route[3] === "snapshot")
              return workspaceSnapshot(
                connection,
                organizationId,
                url.searchParams.get("month") || undefined,
                {
                  role: actor.role,
                  staffId: membership?.staffId ?? null,
                  userId: session.user.id,
                  sessionId: session.session.id,
                },
              );
            return rows(
              connection,
              `SELECT id, customer_name, customer_email, starts_at, ends_at, status
            FROM appointments WHERE organization_id = $1 AND ($3::uuid IS NULL OR staff_id=$3) ORDER BY starts_at DESC, id LIMIT 50 OFFSET $2`,
              [organizationId, page * 50, actor.role === "staff" ? membership!.staffId : null],
            );
          },
          session.user.id,
          session.session.id,
        );
        return json(route[3] === "snapshot" ? appointments : { appointments, page });
      }
      return json({ error: "Method not allowed" }, 405);
    } catch (error) {
      if (error instanceof AccessDenied) {
        try {
          const invitationPath =
            /^\/api\/workspace\/([0-9a-f-]+)\/invitations(?:\/([0-9a-f-]+)\/(?:resend|revoke))?$/.exec(
              url.pathname,
            );
          const memberPath = /^\/api\/workspace\/([0-9a-f-]+)\/members\/[^/]+$/.exec(url.pathname);
          const transferPath =
            /^\/api\/workspace\/([0-9a-f-]+)\/owner-transfer(?:\/[0-9a-f-]+\/(?:accept|cancel))?$/.exec(
              url.pathname,
            );
          const ownerMfaPath = /^\/api\/workspace\/([0-9a-f-]+)\/security\/owner-mfa$/.exec(
            url.pathname,
          );
          const waitlistPath = /^\/api\/workspace\/([0-9a-f-]+)\/waitlist(?:\/.*)?$/.exec(
            url.pathname,
          );
          const acceptInvitation = url.pathname === "/api/account/invitations/accept";
          if (
            request.method === "POST" &&
            (invitationPath ||
              memberPath ||
              transferPath ||
              ownerMfaPath ||
              waitlistPath ||
              acceptInvitation)
          ) {
            const session = await auth.api.getSession({ headers: request.headers });
            if (sessionIsCurrent(session, true)) {
              const body = (await auditRequest.json().catch(() => null)) as unknown;
              const input = isRecord(body) ? body : null;
              const organizationId =
                invitationPath?.[1] ||
                memberPath?.[1] ||
                transferPath?.[1] ||
                ownerMfaPath?.[1] ||
                waitlistPath?.[1] ||
                (input && typeof input["workspaceId"] === "string" ? input["workspaceId"] : "");
              const action = invitationPath
                ? "workspace.invitation.denied"
                : memberPath
                  ? "workspace.member-change.denied"
                  : transferPath
                    ? "workspace.owner-transfer.denied"
                    : ownerMfaPath
                      ? "workspace.security-change.denied"
                      : waitlistPath
                        ? "waitlist.change.denied"
                        : "workspace.invitation-accept.denied";
              const permission = ownerMfaPath
                ? "business:write"
                : waitlistPath
                  ? "appointments:write"
                  : "members:invite";
              const operationId =
                input && typeof input["operationId"] === "string" && uuid.test(input["operationId"])
                  ? input["operationId"]
                  : randomUUID();
              if (uuid.test(organizationId))
                await recordTenantCommandDenial(
                  pool,
                  organizationId,
                  {
                    userId: session.user.id,
                    sessionId: session.session.id,
                    expiresAt: new Date(session.session.expiresAt).getTime(),
                    revoked: false,
                  },
                  operationId,
                  action,
                  permission,
                );
            }
          }
        } catch {
          // Keep the denial response generic if the secondary audit connection is unavailable.
        }
      }
      if (error instanceof RequestRejected)
        return new Response(JSON.stringify({ error: error.message }), {
          status: error.status,
          headers: {
            "content-type": "application/json",
            ...(error.retryAfter ? { "retry-after": String(error.retryAfter) } : {}),
          },
        });
      if (error instanceof CommandFailure)
        return json(
          {
            error: error.code,
            message: error.message,
            ...(error.currentVersion ? { currentVersion: error.currentVersion } : {}),
          },
          409,
        );
      if (error instanceof AccessDenied) return json({ error: "Access denied" }, 403);
      if (error instanceof VerificationRequired)
        return json({ error: "EMAIL_VERIFICATION_REQUIRED" }, 403);
      if (error instanceof ManagementUnavailable)
        return json({ error: "MANAGEMENT_UNAVAILABLE" }, 404);
      if (error instanceof BookingFailure)
        return json(
          { error: error.code },
          { INVALID: 400, NOT_FOUND: 404, CONFLICT: 409, INTEGRATION_REQUIRED: 503 }[error.code],
        );
      if (error && typeof error === "object" && "code" in error && error.code === "23505")
        return json({ error: "CONFLICT" }, 409);
      const correlationId = randomUUID();
      // No request bodies, tokens or raw database errors in application logs.
      console.error(JSON.stringify({ event: "api.failure", correlationId }));
      return json({ error: "Request failed", correlationId }, 500);
    }
  };
  return async (request: Request) => {
    const started = metrics.start();
    const path = new URL(request.url).pathname;
    let response: Response;
    if (active >= 24) response = json({ error: "Service busy. Please retry." }, 503);
    else {
      active++;
      try {
        budget.take("api:all", 1500);
        response = await handle(request);
      } catch (error) {
        response =
          error instanceof RequestRejected
            ? new Response(JSON.stringify({ error: error.message }), {
                status: error.status,
                headers: {
                  "content-type": "application/json",
                  "retry-after": String(error.retryAfter || 60),
                },
              })
            : json({ error: "Request failed" }, 500);
      } finally {
        active--;
      }
    }
    metrics.finish(started, path, response.status);
    return secureResponse(response, request, true);
  };
}
