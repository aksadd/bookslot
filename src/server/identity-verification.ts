import { rows } from "./booking-contract.ts";
import type { TransactionConnection } from "./transaction.ts";
export class VerificationRequired extends Error {
  constructor() {
    super("Verify your email before creating or publishing a workspace.");
  }
}
/** Read canonical account state, rather than trusting a stale session claim or client flag. */
export async function requireVerifiedIdentity(connection: TransactionConnection, userId: string) {
  const [user] = await rows<{ verified: boolean }>(
    connection,
    'SELECT "emailVerified" AS verified FROM "user" WHERE id=$1 FOR SHARE',
    [userId],
  );
  if (user?.verified !== true) throw new VerificationRequired();
}
