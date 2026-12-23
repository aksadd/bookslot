import fs from "node:fs/promises";
import { createRequire } from "node:module";
import { applyMigrations } from "../src/server/migrations.ts";
const require = createRequire(import.meta.url);
if (!process.env.DATABASE_URL)
  throw new Error("DATABASE_URL is required. Migrations never run automatically on startup.");
const { Pool } = require("pg");
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 1,
  connectionTimeoutMillis: 5000,
});
try {
  const directory = new URL("../database/migrations/", import.meta.url);
  const names = (await fs.readdir(directory)).filter((name) => name.endsWith(".sql"));
  await applyMigrations(
    pool,
    await Promise.all(
      names.map(async (name) => ({
        name,
        sql: await fs.readFile(new URL(name, directory), "utf8"),
      })),
    ),
  );
  if (process.env.BOOKSLOT_RUNTIME_ROLE) {
    const role = process.env.BOOKSLOT_RUNTIME_ROLE;
    if (!/^[A-Za-z_][A-Za-z0-9_$]{0,62}$/.test(role))
      throw new Error("BOOKSLOT_RUNTIME_ROLE is not a valid PostgreSQL role name");
    await pool.query(
      `GRANT EXECUTE ON FUNCTION bookslot_workspace_reconfirmation_status_v1(uuid,uuid[],text,text) TO "${role}"`,
    );
  }
  console.log("Database migrations applied.");
} catch (error) {
  // Migration errors expose only file/statement location and SQLSTATE; never credentials or SQL values.
  console.error(error instanceof Error ? error.message : "Migration failed");
  process.exitCode = 1;
} finally {
  await pool.end();
}
