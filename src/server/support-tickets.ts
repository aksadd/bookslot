import { BookingFailure, rows } from "./booking-contract.ts";
import { CommandFailure } from "./command-errors.ts";
import { AccessDenied, type Identity } from "./authorization.ts";
import { inTenantTransaction, type TransactionPool } from "./transaction.ts";
import { isRecord, onlyKeys } from "./request-guard.ts";

const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const categories = [
  "booking",
  "account",
  "accessibility",
  "integration",
  "general",
  "urgent_security",
] as const;
const states = ["open", "waiting_on_support", "waiting_on_user", "closed"] as const;
const priorities = ["normal", "high", "urgent"] as const;
const actions = ["reply", "close", "reopen"] as const;
const adminActions = ["state", "priority", "assign", "escalate", "reply", "internal_note"] as const;
const hasCredential = (value: string) =>
  /(password|passcode|one[- ]time code|otp|api[-_ ]?key|secret|token)\s*[:=]\s*\S+/i.test(value) ||
  /[A-Za-z0-9_-]{48,}/.test(value);
const safeText = (value: unknown, min: number, max: number): value is string =>
  typeof value === "string" &&
  value.trim().length >= min &&
  value.trim().length <= max &&
  !hasCredential(value);

function mapped(error: unknown): never {
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  if (code === "42501") throw new AccessDenied();
  if (code === "P0002") throw new BookingFailure("NOT_FOUND");
  if (code === "40001")
    throw new CommandFailure(
      "VERSION_CONFLICT",
      "This support case changed. Refresh and try again.",
    );
  if (code === "22023" || code === "23514") throw new BookingFailure("INVALID");
  throw error;
}

export function validateSupportTicketCreate(input: unknown): asserts input is {
  operationId: string;
  category: (typeof categories)[number];
  description: string;
  consent: true;
} {
  if (
    !isRecord(input) ||
    !onlyKeys(input, ["operationId", "category", "description", "consent"]) ||
    !uuid(input["operationId"]) ||
    !categories.includes(input["category"] as (typeof categories)[number]) ||
    !safeText(input["description"], 10, 4000) ||
    input["consent"] !== true
  )
    throw new BookingFailure("INVALID");
}

export async function createSupportTicket(
  pool: TransactionPool,
  organizationId: string,
  identity: Identity,
  input: unknown,
) {
  validateSupportTicketCreate(input);
  try {
    return await inTenantTransaction(
      pool,
      organizationId,
      async (connection) => {
        const [ticket] = await rows(
          connection,
          "SELECT * FROM bookslot_support_ticket_create($1,$2,$3,$4,$5,$6,$7)",
          [
            identity.userId,
            identity.sessionId,
            organizationId,
            input.operationId,
            input.category,
            input.description,
            input.consent,
          ],
        );
        return ticket;
      },
      identity.userId,
    );
  } catch (error) {
    mapped(error);
  }
}

export async function listSupportTickets(
  pool: TransactionPool,
  organizationId: string,
  identity: Identity,
) {
  try {
    return await inTenantTransaction(
      pool,
      organizationId,
      async (connection) =>
        rows(connection, "SELECT * FROM bookslot_support_ticket_list_user($1,$2,$3)", [
          identity.userId,
          identity.sessionId,
          organizationId,
        ]),
      identity.userId,
    );
  } catch (error) {
    mapped(error);
  }
}

export async function readSupportTicket(
  pool: TransactionPool,
  organizationId: string,
  identity: Identity,
  ticketId: string,
) {
  if (!uuid(ticketId)) throw new BookingFailure("INVALID");
  try {
    return await inTenantTransaction(
      pool,
      organizationId,
      async (connection) => {
        const [result] = await rows<{
          bookslot_support_ticket_detail_user: Record<string, unknown>;
        }>(connection, "SELECT bookslot_support_ticket_detail_user($1,$2,$3,$4)", [
          identity.userId,
          identity.sessionId,
          organizationId,
          ticketId,
        ]);
        return result?.bookslot_support_ticket_detail_user;
      },
      identity.userId,
    );
  } catch (error) {
    mapped(error);
  }
}

export function validateSupportUserAction(input: unknown): asserts input is {
  operationId: string;
  expectedVersion: number;
  action: (typeof actions)[number];
  body?: string;
} {
  if (
    !isRecord(input) ||
    !onlyKeys(input, ["operationId", "expectedVersion", "action", "body"]) ||
    !uuid(input["operationId"]) ||
    !Number.isInteger(input["expectedVersion"]) ||
    Number(input["expectedVersion"]) < 1 ||
    !actions.includes(input["action"] as (typeof actions)[number]) ||
    (input["action"] === "reply" ? !safeText(input["body"], 1, 4000) : input["body"] !== undefined)
  )
    throw new BookingFailure("INVALID");
}

export async function supportTicketUserAction(
  pool: TransactionPool,
  organizationId: string,
  identity: Identity,
  ticketId: string,
  input: unknown,
) {
  if (!uuid(ticketId)) throw new BookingFailure("INVALID");
  validateSupportUserAction(input);
  try {
    return await inTenantTransaction(
      pool,
      organizationId,
      async (connection) => {
        const [result] = await rows<{ version: number; state: string }>(
          connection,
          "SELECT * FROM bookslot_support_ticket_user_action($1,$2,$3,$4,$5,$6,$7,$8)",
          [
            identity.userId,
            identity.sessionId,
            organizationId,
            ticketId,
            input.expectedVersion,
            input.operationId,
            input.action,
            input.body ?? null,
          ],
        );
        return result;
      },
      identity.userId,
    );
  } catch (error) {
    mapped(error);
  }
}

type AdminPageRow = {
  id: string;
  receipt_id: string;
  organization_id: string;
  requester_user_id: string;
  category: string;
  state: string;
  priority: string;
  description: string;
  assigned_user_id: string | null;
  escalated: boolean;
  created_at: Date;
  updated_at: Date;
  response_target_at: Date;
  first_response_at: Date | null;
  version: number;
};

export async function platformSupportPage(
  pool: TransactionPool,
  identity: Identity,
  input: {
    limit: number;
    state?: (typeof states)[number];
    beforeAt?: string;
    beforeId?: string;
  },
) {
  const beforeAt = input.beforeAt ? new Date(input.beforeAt) : null;
  if (
    !Number.isInteger(input.limit) ||
    input.limit < 1 ||
    input.limit > 100 ||
    !!beforeAt !== !!input.beforeId ||
    (beforeAt && !Number.isFinite(beforeAt.getTime())) ||
    (input.beforeId && !uuid(input.beforeId)) ||
    (input.state && !states.includes(input.state))
  )
    throw new BookingFailure("INVALID");
  try {
    return await inTenantTransaction(
      pool,
      "platform-admin",
      async (connection) => {
        const tickets = await rows<AdminPageRow>(
          connection,
          "SELECT * FROM bookslot_support_ticket_page($1,$2,$3,$4,$5,$6)",
          [
            identity.userId,
            identity.sessionId,
            input.limit,
            input.state ?? null,
            beforeAt,
            input.beforeId ?? null,
          ],
        );
        const last = tickets.at(-1);
        return {
          tickets,
          next:
            tickets.length === input.limit && last
              ? { beforeAt: last.updated_at.toISOString(), beforeId: last.id }
              : null,
        };
      },
      identity.userId,
    );
  } catch (error) {
    mapped(error);
  }
}

export async function platformSupportTicket(
  pool: TransactionPool,
  identity: Identity,
  ticketId: string,
) {
  if (!uuid(ticketId)) throw new BookingFailure("INVALID");
  try {
    return await inTenantTransaction(
      pool,
      "platform-admin",
      async (connection) => {
        const [result] = await rows<{
          bookslot_support_ticket_detail_admin: Record<string, unknown>;
        }>(connection, "SELECT bookslot_support_ticket_detail_admin($1,$2,$3)", [
          identity.userId,
          identity.sessionId,
          ticketId,
        ]);
        return result?.bookslot_support_ticket_detail_admin;
      },
      identity.userId,
    );
  } catch (error) {
    mapped(error);
  }
}

export async function platformSupportOperators(pool: TransactionPool, identity: Identity) {
  try {
    return await inTenantTransaction(
      pool,
      "platform-admin",
      async (connection) =>
        rows<{ user_id: string; display_name: string }>(
          connection,
          "SELECT * FROM bookslot_support_operator_list($1,$2)",
          [identity.userId, identity.sessionId],
        ),
      identity.userId,
    );
  } catch (error) {
    mapped(error);
  }
}

export function validatePlatformSupportAction(input: unknown): asserts input is {
  operationId: string;
  expectedVersion: number;
  action: (typeof adminActions)[number];
  value?: string;
  body?: string;
} {
  if (
    !isRecord(input) ||
    !onlyKeys(input, ["operationId", "expectedVersion", "action", "value", "body"]) ||
    !uuid(input["operationId"]) ||
    !Number.isInteger(input["expectedVersion"]) ||
    Number(input["expectedVersion"]) < 1 ||
    !adminActions.includes(input["action"] as (typeof adminActions)[number])
  )
    throw new BookingFailure("INVALID");
  const action = input["action"] as (typeof adminActions)[number];
  if (
    action === "reply" || action === "internal_note"
      ? !safeText(input["body"], 1, 4000)
      : input["body"] !== undefined
  )
    throw new BookingFailure("INVALID");
  if (action === "state" && !states.includes(input["value"] as (typeof states)[number]))
    throw new BookingFailure("INVALID");
  if (action === "priority" && !priorities.includes(input["value"] as (typeof priorities)[number]))
    throw new BookingFailure("INVALID");
  if (
    action === "assign" &&
    input["value"] !== null &&
    input["value"] !== "" &&
    (typeof input["value"] !== "string" || input["value"].length > 200)
  )
    throw new BookingFailure("INVALID");
  if (["escalate", "reply", "internal_note"].includes(action) && input["value"] !== undefined)
    throw new BookingFailure("INVALID");
}

export async function platformSupportAction(
  pool: TransactionPool,
  identity: Identity,
  ticketId: string,
  input: unknown,
) {
  if (!uuid(ticketId)) throw new BookingFailure("INVALID");
  validatePlatformSupportAction(input);
  try {
    return await inTenantTransaction(
      pool,
      "platform-admin",
      async (connection) => {
        const [result] = await rows<{ bookslot_support_ticket_admin_action: number }>(
          connection,
          "SELECT bookslot_support_ticket_admin_action($1,$2,$3,$4,$5,$6,$7,$8)",
          [
            identity.userId,
            identity.sessionId,
            ticketId,
            input.expectedVersion,
            input.operationId,
            input.action,
            input.value ?? null,
            input.body ?? null,
          ],
        );
        return { version: result?.bookslot_support_ticket_admin_action };
      },
      identity.userId,
    );
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (code === "42501") {
      try {
        await inTenantTransaction(
          pool,
          "platform-admin",
          (connection) =>
            connection.query("SELECT bookslot_support_denied_action_v1($1,$2,$3,$4,$5)", [
              identity.userId,
              identity.sessionId,
              ticketId,
              input.action,
              input.operationId,
            ]),
          identity.userId,
        );
      } catch {
        // A failed denial audit never turns a rejected support operation into a success.
      }
      throw new AccessDenied();
    }
    mapped(error);
  }
}
