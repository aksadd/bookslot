import { isAccountEmail } from "./account-email.ts";
/** Bounded in-process protection. Multi-instance production requires a shared edge limiter.
 *  Never derive security decisions from untrusted X-Forwarded-For or client headers. */
export class RequestRejected extends Error {
  readonly status: number;
  readonly retryAfter: number | undefined;
  constructor(status: number, message: string, retryAfter?: number) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}
type Bucket = { count: number; until: number };
export class RequestBudget {
  private readonly buckets = new Map<string, Bucket>();
  private readonly maximumKeys: number;
  private readonly clock: () => number;
  constructor(maximumKeys = 4096, clock = Date.now) {
    this.maximumKeys = maximumKeys;
    this.clock = clock;
  }
  take(key: string, limit: number, windowMs = 60_000) {
    const now = this.clock();
    if (this.buckets.size >= this.maximumKeys) {
      for (const [id, bucket] of this.buckets) if (bucket.until <= now) this.buckets.delete(id);
      if (this.buckets.size >= this.maximumKeys && !this.buckets.has(key))
        throw new RequestRejected(429, "Please try again shortly", 60);
    }
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.until <= now) {
      bucket = { count: 0, until: now + windowMs };
      this.buckets.set(key, bucket);
    }
    if (bucket.count >= limit)
      throw new RequestRejected(
        429,
        "Please try again shortly",
        Math.max(1, Math.ceil((bucket.until - now) / 1000)),
      );
    bucket.count++;
  }
}
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;
export const onlyKeys = (value: Record<string, unknown>, allowed: readonly string[]) =>
  Object.keys(value).every((key) => allowed.includes(key));

/** Reject unsupported encodings, malformed UTF-8, stalled streams and over-budget bodies. */
export async function readBoundedJson(
  request: Request,
  maxBytes: number,
  timeoutMs = 5000,
): Promise<unknown> {
  if (
    request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json"
  )
    throw new RequestRejected(415, "JSON required");
  const encoding = request.headers.get("content-encoding");
  if (encoding && encoding.toLowerCase() !== "identity")
    throw new RequestRejected(415, "Unsupported content encoding");
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes))
    throw new RequestRejected(413, "Request too large");
  const reader = request.body?.getReader();
  if (!reader) throw new RequestRejected(400, "Body required");
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const read = async () => {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new RequestRejected(413, "Request too large");
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const c of chunks) {
      bytes.set(c, offset);
      offset += c.length;
    }
    try {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
    } catch {
      throw new RequestRejected(400, "Invalid JSON");
    }
  };
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new RequestRejected(408, "Request timed out")), timeoutMs);
  });
  try {
    return await Promise.race([read(), deadline]);
  } catch (error) {
    void reader.cancel().catch(() => {});
    if (error instanceof RequestRejected) throw error;
    throw new RequestRejected(400, "Incomplete request");
  } finally {
    if (timer) clearTimeout(timer);
  }
}
export function sessionIsCurrent(
  session: unknown,
  requireVerified = false,
): session is { user: { id: string }; session: { id: string; expiresAt: Date } } {
  if (!session || typeof session !== "object") return false;
  const s = session as {
    user?: { id?: unknown; emailVerified?: unknown };
    session?: { id?: unknown; expiresAt?: unknown };
  };
  const expiry = s.session?.expiresAt;
  return (
    typeof s.user?.id === "string" &&
    s.user.id.length > 0 &&
    (!requireVerified || s.user.emailVerified === true) &&
    typeof s.session?.id === "string" &&
    s.session.id.length > 0 &&
    (expiry instanceof Date || typeof expiry === "string") &&
    Number.isFinite(new Date(expiry).getTime()) &&
    new Date(expiry).getTime() > Date.now()
  );
}
/** The email/password endpoints accept the same exact password bytes at login and signup. */
export function validateEmailCredentials(body: unknown, signup: boolean) {
  if (
    !isRecord(body) ||
    !onlyKeys(body, signup ? ["name", "email", "password"] : ["email", "password"]) ||
    typeof body["email"] !== "string" ||
    body["email"].length > 320 ||
    !isAccountEmail(body["email"].trim()) ||
    typeof body["password"] !== "string" ||
    body["password"].length < 12 ||
    body["password"].length > 128 ||
    !body["password"].trim() ||
    (signup &&
      (typeof body["name"] !== "string" || !body["name"].trim() || body["name"].length > 200))
  )
    throw new RequestRejected(400, "Check your email, name and password");
  return {
    email: body["email"].trim().toLowerCase(),
    password: body["password"],
    ...(signup ? { name: (body["name"] as string).trim() } : {}),
  };
}
export function validateAccountEmail(body: unknown) {
  if (
    !isRecord(body) ||
    !onlyKeys(body, ["email"]) ||
    typeof body["email"] !== "string" ||
    body["email"].length > 320 ||
    !isAccountEmail(body["email"].trim())
  )
    throw new RequestRejected(400, "Check your email address");
  return body["email"].trim().toLowerCase();
}
export function validateAccountToken(body: unknown, reset = false) {
  if (
    !isRecord(body) ||
    !onlyKeys(body, reset ? ["token", "newPassword"] : ["token"]) ||
    typeof body["token"] !== "string" ||
    body["token"].length < 16 ||
    body["token"].length > 4096 ||
    !/^[A-Za-z0-9_.-]+$/.test(body["token"]) ||
    (reset &&
      (typeof body["newPassword"] !== "string" ||
        body["newPassword"].length < 12 ||
        body["newPassword"].length > 128 ||
        !body["newPassword"].trim()))
  )
    throw new RequestRejected(400, "Check the link and password");
  return { token: body["token"], ...(reset ? { newPassword: body["newPassword"] as string } : {}) };
}
export function validateEmailVerification(body: unknown) {
  if (
    !isRecord(body) ||
    !onlyKeys(body, ["email", "token"]) ||
    typeof body["token"] !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(body["token"])
  )
    throw new RequestRejected(400, "Check your verification link and email");
  return { email: validateAccountEmail({ email: body["email"] }), token: body["token"] };
}
export function secureResponse(response: Response, request: Request, privateResponse = false) {
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  const path = new URL(request.url).pathname;
  headers.set(
    "Referrer-Policy",
    path === "/manage" ||
      path === "/settings" ||
      path.includes("/manage/") ||
      path.includes("/management-links/")
      ? "no-referrer"
      : "strict-origin-when-cross-origin",
  );
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
  // Framework hydration emits inline scripts; enforce framing/object restrictions now, nonce policy is a release gate.
  headers.set(
    "Content-Security-Policy",
    "frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'",
  );
  if (new URL(request.url).protocol === "https:")
    headers.set("Strict-Transport-Security", "max-age=31536000");
  if (privateResponse) {
    headers.set("Cache-Control", "no-store, private");
    headers.set("Pragma", "no-cache");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
