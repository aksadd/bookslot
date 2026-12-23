import { BookingFailure } from "./booking-contract.ts";
import { isRecord, onlyKeys } from "./request-guard.ts";
import { CommandFailure } from "./command-errors.ts";

export function encodeCursor(scope: unknown, position: Record<string, string>) {
  return Buffer.from(JSON.stringify({ version: 1, scope, position }), "utf8").toString("base64url");
}
/** Cursor contents are untrusted. Authenticated scope and SQL predicates never come from them. */
export function decodeCursor(
  cursor: string | undefined,
  scope: unknown,
): Record<string, string> | null {
  if (!cursor) return null;
  try {
    if (cursor.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw new Error("Invalid cursor");
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (
      !isRecord(value) ||
      !onlyKeys(value, ["version", "scope", "position"]) ||
      value["version"] !== 1 ||
      JSON.stringify(value["scope"]) !== JSON.stringify(scope) ||
      !isRecord(value["position"]) ||
      Object.values(value["position"]).some((item) => typeof item !== "string")
    )
      throw new Error("Invalid cursor");
    return value["position"] as Record<string, string>;
  } catch {
    throw new BookingFailure("INVALID");
  }
}

export function decodeRevisionCursor(
  cursor: string | undefined,
  scope: Record<string, unknown>,
  token: string,
) {
  if (!cursor) return null;
  const position = decodeCursor(cursor, scope);
  if (!position || !uuidToken(position["_revision"])) throw new BookingFailure("INVALID");
  if (position["_revision"] !== token)
    throw new CommandFailure(
      "VERSION_CONFLICT",
      "Records changed while you were paging. Refresh the list from the first page.",
    );
  const { _revision: _revision, ...rest } = position;
  return rest;
}
const uuidToken = (value: unknown) => typeof value === "string" && /^[0-9a-f-]{36}$/i.test(value);
export function encodeRevisionCursor(
  scope: Record<string, unknown>,
  position: Record<string, string>,
  token: string,
) {
  return encodeCursor(scope, { ...position, _revision: token });
}
