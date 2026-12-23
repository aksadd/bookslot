import { Pool } from "pg";
import { configuredAuthMailCodec } from "../src/server/auth-mail-configuration.ts";
import { dispatchAuthSecurityEvents } from "../src/server/auth-security-dispatcher.ts";
import { expireAuthMailContent } from "../src/server/auth-mail-worker.ts";

// Explicit one-shot maintenance only. No provider adapter, sender credentials or network sends.
let pool;
try {
  const operation = process.argv[2];
  if (
    process.env.BOOKSLOT_AUTH_MAIL_MAINTENANCE !== "true" ||
    !["dispatch", "expire"].includes(operation)
  )
    throw Error("Maintenance is not enabled");
  const source =
    operation === "dispatch" ? process.env.DATABASE_URL : process.env.AUTH_MAIL_WORKER_DATABASE_URL;
  if (!source) throw Error("Restricted maintenance connection required");
  pool = new Pool({
    connectionString: source,
    max: 2,
    connectionTimeoutMillis: 3000,
    idleTimeoutMillis: 10000,
  });
  pool.on("error", () =>
    console.error(JSON.stringify({ event: "auth.mail.maintenance.pool.failure" })),
  );
  const purpose =
    operation === "dispatch" ? "bookslot_mail_is_enqueue()" : "bookslot_mail_is_worker()";
  const permission = (
    await pool.query(
      `SELECT ${purpose} AS allowed,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user`,
    )
  ).rows[0];
  if (
    !permission?.allowed ||
    permission.rolsuper ||
    permission.rolbypassrls ||
    (
      await pool.query(
        "SELECT 1 FROM pg_tables WHERE tablename='auth_mail_jobs' AND tableowner=current_user",
      )
    ).rows.length
  )
    throw Error("Restricted purpose role required");
  let counts;
  if (operation === "dispatch") {
    const codec = configuredAuthMailCodec(process.env, new URL(process.env.BETTER_AUTH_URL).origin);
    if (!codec) throw Error("Mail encryption configuration required");
    counts = await dispatchAuthSecurityEvents(pool, codec);
  } else counts = await expireAuthMailContent(pool);
  console.log(JSON.stringify({ event: "auth.mail.maintenance", operation, counts }));
} catch (error) {
  console.error(
    JSON.stringify({
      event: "auth.mail.maintenance.failed",
      code: typeof error.code === "string" ? error.code : "CONFIGURATION",
    }),
  );
  process.exitCode = 1;
} finally {
  await pool?.end();
}
