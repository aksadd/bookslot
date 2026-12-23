import { Pool } from "pg";
import { randomBytes, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { grantTestMailRoles } from "./grant-test-mail-roles.mjs";
import { grantMailDelivery } from "./mail-grants.mjs";
import { provisionTestMailGroups } from "./provision-test-mail-groups.mjs";

// This never changes an existing role password, database, installation or authentication setting.
try {
  process.loadEnvFile(".env.test-mail.local");
} catch (error) {
  if (error.code !== "ENOENT") throw Error("Unable to read local test worker configuration");
}
const parse = (value) => {
  try {
    return new URL(value);
  } catch {
    throw Error("Disposable local test connection configuration required");
  }
};
const migrator = parse(process.env.DATABASE_TEST_MIGRATOR_URL),
  runtime = parse(process.env.DATABASE_TEST_URL),
  admin = parse(process.env.BOOKSLOT_TEST_ADMIN_URL);
if (
  !["127.0.0.1", "localhost", "[::1]"].includes(migrator.hostname) ||
  !migrator.port ||
  migrator.port === "5432" ||
  !/^\/bookslot_disposable_[a-f0-9]+_test$/.test(migrator.pathname) ||
  migrator.host !== runtime.host ||
  migrator.pathname !== runtime.pathname ||
  admin.host !== migrator.host ||
  !/^bookslot_migrate_[a-f0-9]+$/.test(migrator.username) ||
  !/^bookslot_runtime_[a-f0-9]+$/.test(runtime.username)
)
  throw Error("Only the existing dedicated disposable test instance is allowed");
let worker = process.env.BOOKSLOT_TEST_MAIL_WORKER_URL
  ? parse(process.env.BOOKSLOT_TEST_MAIL_WORKER_URL)
  : null;
if (
  worker &&
  (worker.host !== runtime.host ||
    worker.pathname !== runtime.pathname ||
    !/^bookslot_mail_[a-f0-9]+$/.test(worker.username) ||
    !/^[a-f0-9]{96}$/.test(worker.password))
)
  throw Error("Worker must use the same disposable database");
const administrator = new Pool({
    connectionString: admin.toString(),
    max: 1,
    connectionTimeoutMillis: 3000,
  }),
  owner = new Pool({
    connectionString: migrator.toString(),
    max: 1,
    connectionTimeoutMillis: 3000,
  });
try {
  await administrator.query("SELECT 1");
  // DDL passwords are generated literals: retain metadata logs without logging secret statement text.
  await administrator.query("SET log_statement='none'");
  await administrator.query("SET log_min_error_statement='panic'");
  await administrator.query("SET log_parameter_max_length_on_error=0");
  const check = (
    await owner.query(
      "SELECT tableowner FROM pg_tables WHERE schemaname=current_schema() AND tablename='auth_mail_jobs'",
    )
  ).rows[0];
  if (check?.tableowner !== migrator.username)
    throw Error("Apply reviewed mail migration to the dedicated test DB before worker setup");
  if (!worker) {
    const name = "bookslot_mail_" + randomUUID().replaceAll("-", "").slice(0, 16),
      password = randomBytes(48).toString("hex");
    worker = new URL(runtime);
    worker.username = name;
    worker.password = password;
    await writeFile(
      ".env.test-mail.local",
      "# Generated isolated test worker credential. Never commit or print.\nBOOKSLOT_TEST_MAIL_WORKER_URL=" +
        worker.toString() +
        "\n",
      { flag: "wx", mode: 0o600 },
    );
  }
  const existing = (
    await administrator.query(
      "SELECT rolsuper,rolbypassrls,rolcreatedb,rolcreaterole FROM pg_roles WHERE rolname=$1",
      [worker.username],
    )
  ).rows[0];
  if (existing) {
    if (
      existing.rolsuper ||
      existing.rolbypassrls ||
      existing.rolcreatedb ||
      existing.rolcreaterole
    )
      throw Error("Existing worker role privileges rejected");
  } else
    await administrator.query(
      `CREATE ROLE "${worker.username}" LOGIN PASSWORD '${worker.password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`,
    );
  const database = migrator.pathname.slice(1);
  await administrator.query(`GRANT CONNECT ON DATABASE "${database}" TO "${worker.username}"`);
  await provisionTestMailGroups(administrator, runtime.username, worker.username);
  await grantTestMailRoles(owner, runtime.username, worker.username);
  await grantMailDelivery(owner, runtime.username, worker.username);
  const probe = new Pool({
    connectionString: worker.toString(),
    max: 1,
    connectionTimeoutMillis: 3000,
  });
  try {
    const result = (
      await probe.query(
        "SELECT NOT rolsuper AND NOT rolbypassrls AND NOT rolcreatedb AND NOT rolcreaterole AS restricted FROM pg_roles WHERE rolname=current_user",
      )
    ).rows[0];
    if (result?.restricted !== true) throw Error("Worker role is not restricted");
    const memberships = (
      await probe.query(
        "SELECT g.rolname FROM pg_auth_members m JOIN pg_roles g ON g.oid=m.roleid WHERE m.member=(SELECT oid FROM pg_roles WHERE rolname=current_user) ORDER BY g.rolname",
      )
    ).rows.map((row) => row.rolname);
    if (JSON.stringify(memberships) !== JSON.stringify(["bookslot_mail_worker"]))
      throw Error("Worker role membership rejected");
    const excess = (
      await probe.query(
        "SELECT has_table_privilege(current_user,'\"user\"','SELECT') OR has_table_privilege(current_user,'appointments','SELECT') OR has_table_privilege(current_user,'auth_mail_budgets','UPDATE') AS excess",
      )
    ).rows[0];
    if (excess?.excess !== false) throw Error("Worker has unrelated privileges");
  } finally {
    await probe.end();
  }
  console.log(
    JSON.stringify({
      event: "test.mail.worker.configured",
      configuration: ".env.test-mail.local",
      restricted: true,
    }),
  );
} catch (error) {
  console.error(
    JSON.stringify({
      event: "test.mail.worker.setup.failed",
      code: typeof error.code === "string" ? error.code : "CONFIGURATION",
    }),
  );
  process.exitCode = 1;
} finally {
  await owner.end();
  await administrator.end();
}
