import { randomUUID } from "node:crypto";
import { rows, BookingFailure } from "./booking-contract.ts";
import type { TransactionConnection } from "./transaction.ts";
import { CommandFailure } from "./command-errors.ts";

export const normalizedEmail = (value: string) => value.trim().toLowerCase();
export const normalizedPhone = (value: string) => value.trim().replace(/[\s().-]/g, "");
export const normalizedCustomerName = (value: string) => value.trim().normalize("NFC");

/** Public unverified contacts never claim an existing profile by guessing its email. */
export async function customerForBooking(
  connection: TransactionConnection,
  organizationId: string,
  input: { name: string; email: string; phone?: string },
  actorUserId: string | null = null,
  customerId?: string,
  assignedStaffId?: string,
) {
  const name = normalizedCustomerName(input.name),
    email = normalizedEmail(input.email),
    phone = input.phone?.trim() || "";
  if (customerId) {
    const [customer] = await rows<{
      id: string;
      name: string;
      email: string;
      email_normalized: string;
      phone: string;
    }>(
      connection,
      `SELECT c.id,c.name,c.email,c.email_normalized,c.phone FROM customers c WHERE c.organization_id=$1 AND c.id=$2 AND c.archived_at IS NULL
      AND ($3::uuid IS NULL OR c.created_by_user_id=$4 OR EXISTS(SELECT 1 FROM appointments a WHERE a.organization_id=c.organization_id AND a.customer_id=c.id AND a.staff_id=$3)) FOR SHARE`,
      [organizationId, customerId, assignedStaffId ?? null, actorUserId],
    );
    if (!customer) throw new BookingFailure("NOT_FOUND");
    if (customer.email_normalized !== email || normalizedCustomerName(customer.name) !== name)
      throw new CommandFailure(
        "RULE_REJECTED",
        "The selected customer details changed. Refresh or choose a separate profile.",
      );
    return customer;
  }
  const id = randomUUID();
  await connection.query(
    "INSERT INTO customers (organization_id,id,name,email,email_normalized,phone,phone_normalized,sort_name,created_by_user_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    [
      organizationId,
      id,
      name,
      email,
      email,
      phone,
      normalizedPhone(phone),
      name.toLowerCase(),
      actorUserId,
    ],
  );
  return { id, name, email, email_normalized: email, phone };
}
