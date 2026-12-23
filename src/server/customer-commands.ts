import { createHash, randomUUID } from "node:crypto";
import type { CustomerCommand, CustomerCommandResult } from "../lib/bookslot/customer-commands.ts";
import { isRecord, onlyKeys } from "./request-guard.ts";
import { BookingFailure, rows } from "./booking-contract.ts";
import { CommandFailure } from "./command-errors.ts";
import { requireWorkspacePermission, type Identity, type Membership } from "./authorization.ts";
import { inTenantTransaction, type TransactionPool } from "./transaction.ts";
import {
  customerForBooking,
  normalizedCustomerName,
  normalizedEmail,
  normalizedPhone,
} from "./customer-booking.ts";
import { appendTenantAudit, type TenantAuditState } from "./tenant-audit.ts";

const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
export function validateCustomerCommand(value: unknown): asserts value is CustomerCommand {
  const invalid = () => {
    throw new BookingFailure("INVALID");
  };
  if (
    !isRecord(value) ||
    !uuid(value["operationId"]) ||
    !["customer.create", "customer.update", "customer.archive"].includes(String(value["kind"]))
  )
    return invalid();
  if (typeof value["kind"] !== "string") return invalid();
  const existing = value["kind"] !== "customer.create";
  if (
    !onlyKeys(value, [
      "kind",
      "operationId",
      ...(existing ? ["customerId", "expectedVersion"] : []),
      ...(value["kind"] !== "customer.archive" ? ["draft"] : []),
    ]) ||
    (existing &&
      (!uuid(value["customerId"]) ||
        !Number.isSafeInteger(value["expectedVersion"]) ||
        Number(value["expectedVersion"]) < 1 ||
        Number(value["expectedVersion"]) >= 2147483647))
  )
    return invalid();
  if (value["kind"] !== "customer.archive") {
    const draft = value["draft"];
    if (
      !isRecord(draft) ||
      !onlyKeys(draft, ["name", "email", "phone", "notes"]) ||
      typeof draft["name"] !== "string" ||
      !draft["name"].trim() ||
      draft["name"].length > 200 ||
      typeof draft["email"] !== "string" ||
      draft["email"].length > 320 ||
      !/^\S+@\S+\.\S+$/.test(draft["email"].trim()) ||
      typeof draft["phone"] !== "string" ||
      draft["phone"].length > 50 ||
      typeof draft["notes"] !== "string" ||
      draft["notes"].length > 4000
    )
      return invalid();
  }
}
export async function executeCustomerCommand(
  pool: TransactionPool,
  organizationId: string,
  identity: Identity,
  input: unknown,
  now = Date.now(),
): Promise<CustomerCommandResult> {
  validateCustomerCommand(input);
  const command = input;
  const hash = createHash("sha256")
    .update(
      JSON.stringify(
        command.kind === "customer.archive"
          ? [command.kind, command.customerId, command.expectedVersion]
          : [
              command.kind,
              "customerId" in command ? command.customerId : null,
              "expectedVersion" in command ? command.expectedVersion : null,
              command.draft.name,
              command.draft.email,
              command.draft.phone,
              command.draft.notes,
            ],
      ),
    )
    .digest("hex");
  return inTenantTransaction(
    pool,
    organizationId,
    async (connection) => {
      const [member] = await rows<Membership>(
        connection,
        `SELECT user_id AS "userId",organization_id::text AS "organizationId",role,active FROM memberships WHERE organization_id=$1 AND user_id=$2 FOR SHARE`,
        [organizationId, identity.userId],
      );
      requireWorkspacePermission(identity, member ?? null, organizationId, "business:write", now);
      if (
        !(
          await rows(connection, "SELECT id FROM organizations WHERE id=$1 FOR UPDATE", [
            organizationId,
          ])
        ).length
      )
        throw new BookingFailure("NOT_FOUND");
      const [receipt] = await rows<{ request_hash: string; response: CustomerCommandResult }>(
        connection,
        "SELECT request_hash,response FROM operation_receipts WHERE organization_id=$1 AND actor_user_id=$2 AND operation_id=$3",
        [organizationId, identity.userId, command.operationId],
      );
      if (receipt) {
        if (receipt.request_hash !== hash)
          throw new CommandFailure(
            "OPERATION_CONFLICT",
            "This operation was already used for different changes.",
          );
        return { ...receipt.response, replayed: true };
      }
      let id: string, version: number;
      let before: TenantAuditState = {};
      if (command.kind === "customer.create") {
        const customer = await customerForBooking(
          connection,
          organizationId,
          command.draft,
          identity.userId,
        );
        id = customer.id;
        version = 1;
        await connection.query("UPDATE customers SET notes=$3 WHERE organization_id=$1 AND id=$2", [
          organizationId,
          id,
          command.draft.notes.trim(),
        ]);
      } else {
        id = command.customerId;
        const [current] = await rows<{ version: number; email_normalized: string }>(
          connection,
          "SELECT version,email_normalized FROM customers WHERE organization_id=$1 AND id=$2 AND archived_at IS NULL FOR UPDATE",
          [organizationId, id],
        );
        if (!current) throw new BookingFailure("NOT_FOUND");
        before = { id, version: current.version, archived: false };
        if (current.version !== command.expectedVersion)
          throw new CommandFailure(
            "VERSION_CONFLICT",
            "This customer changed in another session. Refresh before saving.",
            current.version,
          );
        version = current.version + 1;
        if (command.kind === "customer.archive")
          await connection.query(
            "UPDATE customers SET archived_at=$3,version=$4 WHERE organization_id=$1 AND id=$2",
            [organizationId, id, new Date(now), version],
          );
        else {
          const name = normalizedCustomerName(command.draft.name),
            email = normalizedEmail(command.draft.email),
            phone = command.draft.phone.trim();
          await connection.query(
            "UPDATE customers SET name=$3,email=$4,email_normalized=$4,phone=$5,phone_normalized=$6,sort_name=$7,notes=$8,version=$9,verified_at=CASE WHEN email_normalized=$4 THEN verified_at ELSE NULL END WHERE organization_id=$1 AND id=$2",
            [
              organizationId,
              id,
              name,
              email,
              phone,
              normalizedPhone(phone),
              name.toLowerCase(),
              command.draft.notes.trim(),
              version,
            ],
          );
        }
      }
      await connection.query(
        "INSERT INTO workspace_events (id,organization_id,actor_user_id,action) VALUES ($1,$2,$3,$4)",
        [randomUUID(), organizationId, identity.userId, command.kind],
      );
      await appendTenantAudit(connection, {
        organizationId,
        actorUserId: identity.userId,
        permission: "business:write",
        operationId: command.operationId,
        action: command.kind,
        reason: "user-requested",
        outcome: "success",
        before,
        after: {
          id,
          version,
          archived: command.kind === "customer.archive",
        },
      });
      await connection.query(
        "INSERT INTO outbox (id,organization_id,kind,aggregate_id,payload) VALUES ($1,$2,$3,$4,$5)",
        [
          randomUUID(),
          organizationId,
          `${command.kind}.v${version}`,
          id,
          JSON.stringify({ version, operationId: command.operationId }),
        ],
      );
      const warnings =
        command.kind === "customer.archive"
          ? [
              "Archiving hides this profile from new bookings. Existing appointments and retained contact snapshots remain; this is not a data-erasure request.",
            ]
          : [];
      const response: CustomerCommandResult = {
        id,
        version,
        kind: command.kind,
        operationId: command.operationId,
        replayed: false,
        warnings,
      };
      await connection.query(
        "INSERT INTO operation_receipts (organization_id,actor_user_id,operation_id,kind,request_hash,response) VALUES ($1,$2,$3,$4,$5,$6)",
        [
          organizationId,
          identity.userId,
          command.operationId,
          command.kind,
          hash,
          JSON.stringify(response),
        ],
      );
      return response;
    },
    identity.userId,
  );
}
