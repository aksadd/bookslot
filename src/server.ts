import "./lib/error-capture";
import { secureResponse } from "./server/request-guard";

import { consumeLastCapturedError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";

type ServerEntry = {
  fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;
};

let serverEntry: ServerEntry | undefined;

// Cache the loaded module, not the pending import: on Workers a promise shared across
// requests never settles if the request that created it is cancelled.
async function getServerEntry(): Promise<ServerEntry> {
  if (serverEntry) return serverEntry;
  const m = await import("@tanstack/react-start/server-entry");
  serverEntry = (m.default ?? m) as ServerEntry;
  return serverEntry;
}

// h3 swallows in-handler throws into a normal 500 Response with body
// {"unhandled":true,"message":"HTTPError"} — try/catch alone never fires for those.
async function normalizeCatastrophicSsrResponse(response: Response): Promise<Response> {
  if (response.status < 500) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return response;

  const body = await response.clone().text();
  if (!isH3SwallowedErrorBody(body)) return response;

  consumeLastCapturedError();
  console.error(JSON.stringify({ event: "ssr.normalized_failure" }));
  return new Response(renderErrorPage(), {
    status: 500,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function isH3SwallowedErrorBody(body: string): boolean {
  try {
    const payload = JSON.parse(body) as { unhandled?: unknown; message?: unknown };
    return payload.unhandled === true && payload.message === "HTTPError";
  } catch {
    return false;
  }
}

// Hosting compresses every response at the edge. Never compress a body (gzip, brotli,
// CompressionStream) or set content-encoding here or in a server route: the body gets encoded
// twice and renders garbled.
export default {
  async fetch(request: Request, env: unknown, ctx: unknown) {
    try {
      if (
        process.env["VERCEL_ENV"] === "preview" &&
        new URL(request.url).pathname === "/api/health/database" &&
        request.method === "GET"
      ) {
        let ready = false;
        let reason = "configuration";
        if (process.env["DATABASE_URL"]) {
          try {
            const { Pool } = await import("pg");
            const { databaseConnection } = await import("./server/db-tls");
            const pool = new Pool({
              ...databaseConnection(process.env["DATABASE_URL"]),
              max: 1,
              connectionTimeoutMillis: 5000,
            });
            try {
              const result = await pool.query(
                "select pg_has_role(current_user, 'bookslot_runtime_b001', 'USAGE') as permitted",
              );
              ready = result.rows[0]?.permitted === true;
            } finally {
              await pool.end();
            }
          } catch (error) {
            ready = false;
            const code = (error as { code?: string }).code;
            const message = error instanceof Error ? error.message : "";
            reason =
              code && /^[A-Z0-9_]{2,48}$/.test(code)
                ? code
                : /certificate|ssl|tls/i.test(message)
                  ? "tls"
                  : /password|authentication|sasl/i.test(message)
                    ? "authentication"
                    : /tenant|user not found/i.test(message)
                      ? "pooler_identity"
                      : /timeout|timed out/i.test(message)
                        ? "timeout"
                        : "connection_failed";
          }
        }
        return Response.json(ready ? { ready } : { ready, reason }, {
          status: ready ? 200 : 503,
          headers: { "cache-control": "no-store" },
        });
      }
      if (new URL(request.url).pathname.startsWith("/api/")) {
        if (process.env["BOOKSLOT_BACKEND"] !== "true") {
          return secureResponse(
            Response.json(
              { error: "Service unavailable" },
              {
                status: 503,
                headers: { "cache-control": "no-store" },
              },
            ),
            request,
            true,
          );
        }
        const { handleApi } = await import("./server/runtime");
        return await handleApi(request);
      }
      const handler = await getServerEntry();
      const response = await handler.fetch(request, env, ctx);
      return secureResponse(await normalizeCatastrophicSsrResponse(response), request, true);
    } catch (error) {
      console.error(JSON.stringify({ event: "ssr.failure" }));
      return secureResponse(
        new Response(renderErrorPage(), {
          status: 500,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
        request,
        true,
      );
    }
  },
};
