import { createHash } from "node:crypto";
import type { TransactionPool } from "./transaction.ts";
import { sqlStatements, type SqlStatement } from "./sql-statements.ts";

export type Migration = { name: string; sql: string };
export class MigrationExecutionError extends Error {
  migration: string;
  statement: number;
  line: number;
  label: string;
  sqlState: string;
  position: number | undefined;
  constructor(
    migration: string,
    number: number,
    statement: SqlStatement,
    source: string,
    error: unknown,
  ) {
    const failure = error as { code?: unknown; position?: unknown };
    const position = Number(failure?.position);
    const hasPosition = Number.isInteger(position) && position > 0;
    const offset = hasPosition
      ? Array.from(statement.sql)
          .slice(0, position - 1)
          .join("").length
      : 0;
    const line = hasPosition
      ? source.slice(0, statement.offset + offset).split("\n").length
      : statement.line;
    const sqlState =
      typeof failure?.code === "string" && /^[A-Z0-9]{5}$/.test(failure.code)
        ? failure.code
        : "UNKNOWN";
    super(
      `Migration ${migration}, statement ${number}, line ${line} (${statement.label}) failed; SQLSTATE ${sqlState}${hasPosition ? `, statement position ${position}` : ""}`,
    );
    this.name = "MigrationExecutionError";
    this.migration = migration;
    this.statement = number;
    this.line = line;
    this.label = statement.label;
    this.sqlState = sqlState;
    this.position = hasPosition ? position : undefined;
  }
}
export async function applyMigrations(pool: TransactionPool, migrations: Migration[]) {
  const connection = await pool.connect();
  let broken: Error | undefined;
  let began = false;
  let committing = false;
  try {
    await connection.query("BEGIN");
    began = true;
    await connection.query("SELECT pg_advisory_xact_lock(782341921)");
    await connection.query(
      "CREATE TABLE IF NOT EXISTS bookslot_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const result = (await connection.query("SELECT name, checksum FROM bookslot_migrations")) as {
      rows: { name: string; checksum: string }[];
    };
    const applied = new Map(result.rows.map((row) => [row.name, row.checksum]));
    const ordered = [...migrations].sort((a, b) => a.name.localeCompare(b.name));
    if (new Set(ordered.map((migration) => migration.name)).size !== ordered.length)
      throw new Error("Duplicate migration name");
    for (const migration of ordered) {
      if (!/^\d{3}_[a-z0-9_]+\.sql$/.test(migration.name))
        throw new Error("Invalid migration name");
      const checksum = createHash("sha256").update(migration.sql).digest("hex");
      if (applied.has(migration.name)) {
        if (applied.get(migration.name) !== checksum)
          throw new Error(`Applied migration changed: ${migration.name}`);
        continue;
      }
      if ([...applied.keys()].some((name) => name > migration.name))
        throw new Error("Out-of-order migration");
      let statements: SqlStatement[];
      try {
        statements = sqlStatements(migration.sql);
      } catch (error) {
        throw new Error(
          `Migration ${migration.name}: ${error instanceof Error ? error.message : "SQL parsing failed"}`,
        );
      }
      for (const [index, statement] of statements.entries()) {
        try {
          await connection.query(statement.sql);
        } catch (error) {
          throw new MigrationExecutionError(
            migration.name,
            index + 1,
            statement,
            migration.sql,
            error,
          );
        }
      }
      await connection.query("INSERT INTO bookslot_migrations (name, checksum) VALUES ($1, $2)", [
        migration.name,
        checksum,
      ]);
    }
    committing = true;
    await connection.query("COMMIT");
  } catch (error) {
    if (committing) broken = new Error("Migration commit outcome unknown");
    if (began) {
      try {
        await connection.query("ROLLBACK");
      } catch {
        broken = new Error("Migration connection lost");
      }
    } else broken = new Error("Migration transaction could not begin");
    throw error;
  } finally {
    connection.release(broken);
  }
}
