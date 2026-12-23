// Print a bootstrap script only. Intended for an empty, dedicated Supabase staging project.
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { grantRuntime } from "./runtime-grants.mjs";
import { grantTestMailRoles } from "./grant-test-mail-roles.mjs";
import { grantTestJobRoles } from "./test-job-roles.mjs";
import { grantMailDelivery } from "./mail-grants.mjs";
const runtime = "bookslot_runtime_b001",
  web = "bookslot_web_stage",
  mail = "bookslot_mail_b001",
  jobs = "bookslot_jobs_b001";
const sql = (s) => console.log(s);
const owner = { query: async (s) => sql(s.trim().replace(/;$/, "") + ";") };
sql(`DO $$ BEGIN IF EXISTS(SELECT FROM pg_tables WHERE schemaname='public') OR EXISTS(SELECT FROM pg_roles WHERE rolname LIKE 'bookslot%') THEN RAISE EXCEPTION 'Expected empty staging project'; END IF; END $$;
CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA extensions;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;`);
for (const name of [
  "bookslot_owner",
  runtime,
  web,
  mail,
  jobs,
  "bookslot_mail_worker",
  "bookslot_mail_enqueue",
  "bookslot_job_worker",
  "bookslot_job_operator",
])
  sql("CREATE ROLE " + name + " NOLOGIN NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT;");
sql(`GRANT bookslot_owner TO postgres;
GRANT bookslot_runtime_b001 TO bookslot_web_stage WITH INHERIT TRUE;
GRANT bookslot_mail_enqueue TO bookslot_web_stage;
GRANT bookslot_mail_worker TO bookslot_mail_b001;
GRANT bookslot_job_worker TO bookslot_jobs_b001;
GRANT CREATE,USAGE ON SCHEMA public TO bookslot_owner;
GRANT USAGE ON SCHEMA extensions TO bookslot_owner;
SET LOCAL ROLE bookslot_owner;
SET LOCAL search_path=public,extensions;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
CREATE TABLE bookslot_migrations(name text PRIMARY KEY,checksum text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE bookslot_migrations ENABLE ROW LEVEL SECURITY;`);
for (const name of readdirSync("database/migrations")
  .filter((n) => /^\d+_[a-z0-9_]+\.sql$/.test(n))
  .sort()) {
  const body = readFileSync("database/migrations/" + name, "utf8");
  sql(body);
  sql(
    "INSERT INTO bookslot_migrations(name,checksum) VALUES ('" +
      name +
      "','" +
      createHash("sha256").update(body).digest("hex") +
      "');",
  );
}
sql(`DO $$ DECLARE r record; BEGIN
 FOR r IN SELECT oid::regprocedure AS signature,prosecdef FROM pg_proc WHERE pronamespace='public'::regnamespace AND proowner=current_user::regrole LOOP
 EXECUTE format('ALTER FUNCTION %s SET search_path TO pg_catalog, public',r.signature);
 IF NOT r.prosecdef THEN EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bookslot_runtime_b001',r.signature); END IF;
 END LOOP;
 END $$;`);
await grantRuntime(
  {
    query: async (s) => {
      if (!s.startsWith("REVOKE CREATE ON SCHEMA")) await owner.query(s);
    },
  },
  runtime,
);
await grantTestMailRoles(owner, runtime, mail);
await grantTestJobRoles(owner, jobs);
await grantMailDelivery(owner, web, mail);
sql(`GRANT EXECUTE ON FUNCTION bookslot_job_is_worker(), bookslot_job_is_operator() TO bookslot_jobs_b001;
RESET ROLE;`);
sql(readFileSync("database/staging-identity.sql", "utf8"));
sql(readFileSync("database/staging-booking-mail.sql", "utf8"));
