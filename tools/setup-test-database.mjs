import { grantRuntime } from "./runtime-grants.mjs";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { applyMigrations } from "../src/server/migrations.ts";
import { grantTestMailRoles } from "./grant-test-mail-roles.mjs";
import { provisionTestMailGroups } from "./provision-test-mail-groups.mjs";

// Explicit local provisioning only. Never reuse, reset or delete an existing DB.
const source = process.env.BOOKSLOT_TEST_ADMIN_URL;
if (!source)
  throw new Error("Configure BOOKSLOT_TEST_ADMIN_URL in a gitignored local environment file.");
const adminURL = new URL(source);
if (!["127.0.0.1", "localhost", "[::1]"].includes(adminURL.hostname))
  throw new Error("Only a local test server is allowed.");
const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
const database = `bookslot_disposable_${suffix}_test`;
const migrator = `bookslot_migrate_${suffix}`;
const runtime = `bookslot_runtime_${suffix}`;
const migratorPassword = randomBytes(48).toString("hex");
const runtimePassword = randomBytes(48).toString("hex");
const connectionURL = (user, password) => {
  const url = new URL(adminURL);
  url.username = user;
  url.password = password;
  url.pathname = `/${database}`;
  return url.toString();
};
const migratorURL = connectionURL(migrator, migratorPassword);
const runtimeURL = connectionURL(runtime, runtimePassword);
// Refuse to overwrite an existing test configuration, even on partial failure.
const reservation = ".env.test.local";
await writeFile(
  reservation,
  "# Test database provisioning pending; rerun only after reviewing partial resources.\n",
  { flag: "wx", mode: 0o600 },
);
const admin = new Pool({ connectionString: source, max: 1, connectionTimeoutMillis: 5000 });
let owner;
try {
  await admin.query("SET log_statement='none'");
  await admin.query("SET log_min_error_statement='panic'");
  await admin.query("SET log_parameter_max_length_on_error=0");
  for (const [name, password] of [
    [migrator, migratorPassword],
    [runtime, runtimePassword],
  ]) {
    // Identifiers and passwords are generated hex, never user-supplied SQL.
    await admin.query(
      `CREATE ROLE "${name}" LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`,
    );
  }
  await admin.query(`CREATE DATABASE "${database}" OWNER "${migrator}"`);
  await admin.query(`REVOKE ALL ON DATABASE "${database}" FROM PUBLIC`);
  await admin.query(`GRANT CONNECT ON DATABASE "${database}" TO "${runtime}"`);
  owner = new Pool({ connectionString: migratorURL, max: 1, connectionTimeoutMillis: 5000 });
  const directory = new URL("../database/migrations/", import.meta.url);
  const names = (await readdir(directory)).filter((name) => name.endsWith(".sql"));
  await applyMigrations(
    owner,
    await Promise.all(
      names.map(async (name) => ({ name, sql: await readFile(new URL(name, directory), "utf8") })),
    ),
  );
  await grantRuntime(owner, runtime);
  await grantTestMailRoles(owner, runtime);
  await provisionTestMailGroups(admin, runtime);
  await writeFile(
    reservation,
    `# Generated isolated local test credentials. Never commit or print.\nDATABASE_TEST_URL=${runtimeURL}\nDATABASE_TEST_MIGRATOR_URL=${migratorURL}\n`,
    { mode: 0o600 },
  );
  console.log(
    JSON.stringify({
      event: "test.database.provisioned",
      database,
      migrator,
      runtime,
      migrations: names.length,
      credentials: reservation,
    }),
  );
} catch (error) {
  // Leave new resources for inspection. No automatic DROP or existing DB edits.
  console.error(
    JSON.stringify({
      event: "test.database.provisioning.failed",
      code: error.code || "UNKNOWN",
      database,
      migrator,
      runtime,
    }),
  );
  process.exitCode = 1;
} finally {
  await owner?.end();
  await admin.end();
}
