import { databaseConnection } from "./db-tls";
// Server-only entry: loaded only when BOOKSLOT_BACKEND=true. Install adapters before enabling.
import { createAuth } from "./auth.ts";
import { Pool } from "pg";
import { createApi } from "./api.ts";
import { configuredAuthMailCodec } from "./auth-mail-configuration.ts";
import { authMailQueue } from "./auth-mail.ts";
import { dispatchAuthSecurityEvents } from "./auth-security-dispatcher.ts";

// The isolated preview has a fresh host per deployment. Never trust an incoming Host header.
const previewHost = process.env["VERCEL_URL"];
const staging =
  process.env["VERCEL_ENV"] === "preview" && process.env["BOOKSLOT_INTAKE"] === "staging";
const baseURL =
  process.env["BETTER_AUTH_URL"] ||
  (staging && previewHost && /^bookslot-staging-[a-z0-9-]+\.vercel\.app$/.test(previewHost)
    ? "https://" + previewHost
    : undefined);
const secret = process.env["BETTER_AUTH_SECRET"];
if (!baseURL || !secret || secret.length < 32 || !process.env["DATABASE_URL"])
  throw new Error("Backend configuration incomplete");
const origin = new URL(baseURL).origin;
const production = process.env["NODE_ENV"] === "production";
if (
  production &&
  (origin !== baseURL ||
    !origin.startsWith("https://") ||
    process.env["BOOKSLOT_MAIL_MODE"] !== "resend" ||
    !/^[0-9a-f]{64}$/.test(secret))
)
  throw Error("Production configuration incomplete");
const pool = new Pool({
  ...databaseConnection(process.env["DATABASE_URL"]!),
  max: staging ? 3 : 10,
  connectionTimeoutMillis: 5000,
  idleTimeoutMillis: 30000,
});
pool.on("error", () => console.error(JSON.stringify({ event: "database.pool.failure" })));
const codec = configuredAuthMailCodec(process.env, origin);
if (production && !codec) throw Error("Production mail keys required");
async function mailReady() {
  try {
    const result = await pool.query(
      "SELECT 1 FROM bookslot_mail_health WHERE singleton AND seen>now()-interval '45 seconds'",
    );
    return result.rowCount === 1;
  } catch {
    return false;
  }
}
export const auth = createAuth(pool, {
  secret,
  baseURL,
  ...(codec
    ? { delivery: { ...authMailQueue(pool, codec, { dailyLimit: 90 }), ready: production } }
    : {}),
  passwordNotice: async (userId) => {
    if (codec)
      await dispatchAuthSecurityEvents(pool, codec, { userId, batchSize: 1, dailyLimit: 90 });
  },
});
const api = createApi(pool, auth, origin, {
  ...(production && process.env["BOOKSLOT_INTAKE"] !== "production"
    ? {
        allowedRecipients: (process.env["BOOKSLOT_MAIL_RECIPIENTS"] || "")
          .split(",")
          .map((x) => x.trim().toLowerCase())
          .filter(Boolean),
      }
    : {}),
  poolStats: () => ({
    total: pool.totalCount,
    idle: pool.idleCount,
    waiting: pool.waitingCount,
    max: staging ? 3 : 10,
  }),
});

export async function handleApi(request: Request) {
  const path = new URL(request.url).pathname;
  if (
    path === "/api/health/ready" ||
    (production &&
      [
        "/api/auth/sign-up/email",
        "/api/auth/send-verification-email",
        "/api/auth/request-password-reset",
      ].includes(path))
  ) {
    const ready = await mailReady();
    if (!ready || path === "/api/health/ready")
      return Response.json(
        { ready },
        { status: ready ? 200 : 503, headers: { "Cache-Control": "no-store" } },
      );
  }
  return api(request);
}
