import { betterAuth, type BetterAuthOptions } from "better-auth";
import { emailOTP, twoFactor } from "better-auth/plugins";
import { randomBytes, randomUUID } from "node:crypto";
import { recordSessionAccess, SESSION_ABSOLUTE_SECONDS } from "./session-policy.ts";
import type { TransactionPool } from "./transaction.ts";
import { accountMutationDatabase } from "./account-mutation-transaction.ts";
import { accountDeletionIsQueued } from "./account-data.ts";

export type AuthMail = {
  kind: "verification" | "recovery" | "password-changed" | "invitation";
  to: string;
  url?: string;
  eventId?: string;
  occurredAt?: number;
};
/** Enqueue to a bounded durable adapter. Provider network sends belong in its worker. */
export type AuthDelivery = {
  readonly ready: boolean;
  enqueue: (message: AuthMail) => Promise<void>;
};

/** Shared by the application runtime and real, isolated PostgreSQL integration tests. */
export function createAuth(
  database: NonNullable<BetterAuthOptions["database"]>,
  configuration: {
    baseURL: string;
    secret: string;
    delivery?: AuthDelivery;
    passwordNotice?: (userId: string) => Promise<void>;
  },
) {
  const origin = new URL(configuration.baseURL).origin;
  if (
    new URL(origin).protocol !== "https:" &&
    !["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname)
  )
    throw new Error("Trusted auth origin required");
  const enqueue = async (kind: AuthMail["kind"], email: string, token?: string) => {
    if (!configuration.delivery) throw new Error("Account email delivery unavailable");
    const url = token
      ? `${origin}/settings?section=account#${kind === "verification" ? "verify" : "reset"}=${encodeURIComponent(token)}`
      : undefined;
    try {
      await configuration.delivery.enqueue({
        kind,
        to: email.trim().toLowerCase(),
        ...(url ? { url } : {}),
        ...(kind === "password-changed" ? { eventId: randomUUID(), occurredAt: Date.now() } : {}),
      });
    } catch {
      console.error(JSON.stringify({ event: "auth.delivery.failed", kind }));
      throw new Error("Account email delivery unavailable");
    }
  };
  const auth = betterAuth({
    database: accountMutationDatabase(database),
    secret: configuration.secret,
    baseURL: configuration.baseURL,
    trustedOrigins: [origin],
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 12,
      maxPasswordLength: 128,
      requireEmailVerification: true,
      autoSignIn: false,
      resetPasswordTokenExpiresIn: 20 * 60,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user, token }) => enqueue("recovery", user.email, token),
      onPasswordReset: async ({ user }) => {
        try {
          if (configuration.passwordNotice) {
            await configuration.passwordNotice(user.id);
            return;
          }
          await enqueue("password-changed", user.email);
        } catch {
          console.error(JSON.stringify({ event: "auth.security_notice.pending" }));
        }
      },
    },
    emailVerification: {
      sendOnSignUp: true,
      sendOnSignIn: false,
      autoSignInAfterVerification: false,
      expiresIn: 3600,
    },
    plugins: [
      emailOTP({
        overrideDefaultEmailVerification: true,
        disableSignUp: true,
        otpLength: 43,
        generateOTP: () => randomBytes(32).toString("base64url"),
        expiresIn: 3600,
        allowedAttempts: 5,
        storeOTP: "hashed",
        resendStrategy: "rotate",
        sendVerificationOTP: async ({ email, otp, type }) => {
          if (type !== "email-verification")
            throw new Error("Authentication operation unavailable");
          await enqueue("verification", email, otp);
        },
      }),
      twoFactor({
        issuer: "Bookslot",
        twoFactorCookieMaxAge: 300,
        totpOptions: { digits: 6, period: 30 },
        backupCodeOptions: { storeBackupCodes: "encrypted" },
        accountLockout: { maxFailedAttempts: 5, durationSeconds: 15 * 60 },
      }),
    ],
    session: {
      expiresIn: SESSION_ABSOLUTE_SECONDS,
      disableSessionRefresh: true,
      cookieCache: { enabled: false },
    },
    advanced: {
      useSecureCookies: new URL(origin).protocol === "https:",
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: "lax",
        secure: new URL(origin).protocol === "https:",
      },
    },
    rateLimit: { enabled: true },
    logger: { disabled: true },
    // Propagate unexpected errors to Bookslot's redacted correlation boundary.
    // Supported API errors still become ordinary library HTTP responses.
    onAPIError: { throw: true },
  });
  // Native PostgreSQL deployments use durable, account-scoped idle accounting.
  // In-memory test adapters have no SQL connection; they exercise library workflows separately.
  const pool =
    typeof database === "object" &&
    database !== null &&
    "connect" in database &&
    typeof database.connect === "function"
      ? (database as TransactionPool)
      : null;
  const getSession = async ({ headers }: { headers: Headers }) => {
    const session = await auth.api.getSession({
      headers,
      query: { disableRefresh: true, disableCookieCache: true },
    });
    if (!session || !pool) return session;
    if (await accountDeletionIsQueued(pool, session.user.id)) {
      try {
        await auth.api.revokeSession({
          headers,
          body: { token: session.session.token },
          asResponse: true,
        });
      } catch {
        console.error(JSON.stringify({ event: "auth.session.revocation.pending" }));
      }
      return null;
    }
    if (await recordSessionAccess(pool, session.user.id, session.session.id)) return session;
    try {
      await auth.api.revokeSession({
        headers,
        body: { token: session.session.token },
        asResponse: true,
      });
    } catch {
      console.error(JSON.stringify({ event: "auth.session.revocation.pending" }));
    }
    return null;
  };
  return {
    ...auth,
    api: { ...auth.api, getSession },
    deliveryReady: configuration.delivery?.ready === true,
    persistentDatabase: pool !== null,
    sendWorkspaceInvitation: async (input: { to: string; workspaceId: string; token: string }) => {
      if (!configuration.delivery) throw new Error("Account email delivery unavailable");
      const url = new URL("/settings?section=account", origin);
      url.searchParams.set("workspace", input.workspaceId);
      url.hash = `invite=${encodeURIComponent(input.token)}`;
      await configuration.delivery.enqueue({
        kind: "invitation",
        to: input.to.trim().toLowerCase(),
        url: url.toString(),
      });
    },
  };
}
