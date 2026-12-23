import type { TransactionConnection } from "./transaction.ts";
export class BookingFailure extends Error {
  code: "INVALID" | "NOT_FOUND" | "CONFLICT" | "INTEGRATION_REQUIRED";
  constructor(code: BookingFailure["code"]) {
    super(code);
    this.code = code;
  }
}
export async function rows<T>(
  connection: TransactionConnection,
  sql: string,
  values: unknown[] = [],
): Promise<T[]> {
  return ((await connection.query(sql, values)) as { rows: T[] }).rows;
}
