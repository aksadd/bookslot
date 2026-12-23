export interface TransactionConnection {
  query(text: string, values?: unknown[]): Promise<unknown>;
  release(error?: Error): void;
}
export interface TransactionPool {
  connect(): Promise<TransactionConnection>;
}

/** One checked-out PostgreSQL connection owns the entire transaction. No network side effects inside work. */
export async function inTenantTransaction<T>(
  pool: TransactionPool,
  organizationId: string,
  work: (connection: TransactionConnection) => Promise<T>,
  userId?: string,
  sessionId?: string,
): Promise<T> {
  if (!organizationId || organizationId.length > 200) throw new Error("Invalid organization");
  const connection = await pool.connect();
  let began = false;
  let committing = false;
  let broken: Error | undefined;
  try {
    await connection.query("BEGIN");
    began = true;
    await connection.query("SET LOCAL statement_timeout = '10s'");
    await connection.query("SET LOCAL lock_timeout = '3s'");
    // Transaction-local only: pooled sessions cannot retain a previous tenant.
    // Explicit organization predicates remain mandatory; this setting alone is not authorization.
    await connection.query("SELECT set_config('bookslot.organization_id', $1, true)", [
      organizationId,
    ]);
    await connection.query("SELECT set_config('bookslot.user_id', $1, true)", [userId || ""]);
    await connection.query("SELECT set_config('bookslot.session_id', $1, true)", [sessionId || ""]);
    const result = await work(connection);
    committing = true;
    await connection.query("COMMIT");
    return result;
  } catch (error) {
    if (committing) broken = new Error("Commit outcome unknown; discard connection");
    if (began) {
      try {
        await connection.query("ROLLBACK");
      } catch {
        broken = new Error("Transaction rollback failed");
      }
    } else {
      broken = new Error("Transaction could not begin");
    }
    throw error;
  } finally {
    connection.release(broken);
  }
}
