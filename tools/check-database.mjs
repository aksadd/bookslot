// Read-only connectivity check. Never logs URLs, credentials or raw provider errors.
import pg from "pg";
if (!process.env.DATABASE_URL) {
  console.log("DATABASE_URL is not configured");
  process.exit(1);
}
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 1,
  connectionTimeoutMillis: 3000,
});
try {
  await pool.query("SELECT 1");
  const schema = await pool.query(
    "SELECT to_regclass('public.bookslot_migrations') IS NOT NULL AS migrations_present",
  );
  console.log(
    JSON.stringify({ connected: true, migrationsPresent: schema.rows[0].migrations_present }),
  );
} catch (error) {
  console.log(JSON.stringify({ connected: false, code: error.code || "CONNECTION_FAILED" }));
  process.exitCode = 1;
} finally {
  await pool.end();
}
