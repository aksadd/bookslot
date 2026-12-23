import pg from "pg";
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 1,
  connectionTimeoutMillis: 3000,
});
try {
  const {
    rows: [status],
  } = await pool.query(
    "SELECT to_regclass('public.bookslot_migrations') IS NOT NULL AS ledger_present",
  );
  console.log(JSON.stringify(status));
  if (status.ledger_present)
    console.log(
      JSON.stringify(
        (await pool.query("SELECT name,checksum,applied_at FROM bookslot_migrations ORDER BY name"))
          .rows,
      ),
    );
  console.log(
    JSON.stringify(
      (
        await pool.query(
          "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename",
        )
      ).rows,
    ),
  );
} finally {
  await pool.end();
}
