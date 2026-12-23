export class RequestError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export async function boundedFetch(
  url: string,
  body?: unknown,
  signal?: AbortSignal,
  timeoutMs = 15000,
  extraHeaders?: Record<string, string>,
): Promise<Response> {
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(() => controller.abort(new Error("Request timed out")), timeoutMs);
  try {
    const response = await fetch(url, {
      credentials: "same-origin",
      cache: "no-store",
      ...(body === undefined
        ? {}
        : {
            method: "POST",
            headers: { "content-type": "application/json", ...extraHeaders },
            body: JSON.stringify(body),
          }),
      signal: controller.signal,
    });
    // Read within the deadline; the returned Response is a local copy.
    const bytes = await response.arrayBuffer();
    return new Response([204, 205, 304].includes(response.status) ? null : bytes, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new RequestError(
      0,
      "Connection interrupted or timed out. Please retry; do not create a second booking.",
    );
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  }
}
export async function publicRequest<T>(
  url: string,
  body?: unknown,
  signal?: AbortSignal,
  headers?: Record<string, string>,
): Promise<T> {
  const response = await boundedFetch(url, body, signal, 15000, headers);
  if (!response.headers.get("content-type")?.includes("application/json"))
    throw new RequestError(
      response.status,
      "The booking server is unavailable. Please try again later.",
    );
  const result = await response.json();
  if (!response.ok) {
    const messages: Record<string, string> = {
      CONFLICT:
        "That time is no longer available, or a booking policy prevents this reservation. Please choose another time.",
      NOT_FOUND: "This booking page or selection is unavailable.",
      MANAGEMENT_UNAVAILABLE: "This appointment link is unavailable. Please contact the business.",
      INTEGRATION_REQUIRED:
        "This booking capability requires an integration that is not configured.",
      INVALID: "Please check the submitted details.",
      VERSION_CONFLICT: "This record changed in another session. Refresh before making changes.",
      OPERATION_CONFLICT:
        "This operation was already used for different changes. Refresh the record.",
      RULE_REJECTED:
        "This change is not allowed by the current rules. Refresh and check the details.",
      OWNER_MFA_REQUIRED:
        "This workspace requires owner two-factor authentication. Change the workspace owner policy before disabling it.",
    };
    throw new RequestError(
      response.status,
      response.status === 401 || response.status === 403
        ? "Your session has expired or you do not have access. Sign in again."
        : response.status === 429
          ? "Too many requests. Please wait and try again."
          : messages[result?.error] || "The booking server could not complete your request.",
      result?.error === "CONFLICT" ? "CONFLICT" : undefined,
    );
  }
  return result as T;
}
