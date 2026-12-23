import { Pool } from "pg";
import { readFile, readdir } from "node:fs/promises";
import { applyMigrations } from "../src/server/migrations.ts";
import { grantTestMailRoles } from "./grant-test-mail-roles.mjs";
import { grantTestJobRoles } from "./test-job-roles.mjs";

try {
  process.loadEnvFile(".env.test-jobs.local");
} catch (error) {
  if (error.code !== "ENOENT") throw new Error("Unable to read local test worker configuration");
}

export async function migrateTestDatabase() {
  const migrator = new URL(process.env.DATABASE_TEST_MIGRATOR_URL);
  const runtime = new URL(process.env.DATABASE_TEST_URL);
  if (
    !["127.0.0.1", "localhost", "[::1]"].includes(migrator.hostname) ||
    !/^\/bookslot_disposable_[a-f0-9]+_test$/.test(migrator.pathname) ||
    migrator.host !== runtime.host ||
    migrator.pathname !== runtime.pathname ||
    !/^bookslot_runtime_[a-f0-9]+$/.test(runtime.username)
  )
    throw new Error("Only the dedicated disposable local test database is allowed");
  const pool = new Pool({ connectionString: migrator.toString(), max: 1 });
  try {
    const directory = new URL("../database/migrations/", import.meta.url);
    const names = (await readdir(directory)).filter((name) => name.endsWith(".sql"));
    await applyMigrations(
      pool,
      await Promise.all(
        names.map(async (name) => ({
          name,
          sql: await readFile(new URL(name, directory), "utf8"),
        })),
      ),
    );
    await pool.query(`GRANT SELECT, INSERT ON operation_receipts TO "${runtime.username}"`);
    await pool.query(`GRANT SELECT, INSERT ON auth_session_activity TO "${runtime.username}"`);
    await pool.query(
      `GRANT UPDATE(last_seen_at) ON auth_session_activity TO "${runtime.username}"`,
    );
    await pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON customers TO "${runtime.username}"`);
    await pool.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON customer_management_links,customer_management_sessions TO "${runtime.username}"`,
    );
    await pool.query(
      `GRANT SELECT, INSERT ON customer_management_receipts TO "${runtime.username}"`,
    );
    await grantTestMailRoles(pool, runtime.username);
    if (process.env.BOOKSLOT_TEST_JOB_WORKER_URL) {
      const worker = new URL(process.env.BOOKSLOT_TEST_JOB_WORKER_URL);
      if (
        worker.host !== runtime.host ||
        worker.pathname !== runtime.pathname ||
        !/^bookslot_jobs_[a-f0-9]+$/.test(worker.username)
      )
        throw new Error("Only the separate disposable local job worker is allowed");
      await grantTestJobRoles(pool, worker.username);
    }
    await pool.query(`GRANT SELECT,INSERT ON workspace_creation_receipts TO "${runtime.username}"`);
    await pool.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "twoFactor" TO "${runtime.username}"`,
    );
    await pool.query(`GRANT SELECT, INSERT ON workspace_invitations TO "${runtime.username}"`);
    await pool.query(
      `GRANT UPDATE(token_hash,role,state,expires_at,updated_at,accepted_by,accepted_at) ON workspace_invitations TO "${runtime.username}"`,
    );
    await pool.query(`GRANT SELECT, INSERT ON workspace_owner_transfers TO "${runtime.username}"`);
    await pool.query(
      `GRANT UPDATE(state,decided_at,accepted_by) ON workspace_owner_transfers TO "${runtime.username}"`,
    );
    await pool.query(`GRANT SELECT ON platform_admin_grants TO "${runtime.username}"`);
    await pool.query(`GRANT SELECT, INSERT ON platform_admin_sessions TO "${runtime.username}"`);
    await pool.query(
      `GRANT UPDATE(mfa_verified_at,reauthenticated_at,expires_at,revoked_at) ON platform_admin_sessions TO "${runtime.username}"`,
    );
    await pool.query(
      `GRANT EXECUTE ON FUNCTION bookslot_platform_jobs_page(text,text,integer,timestamptz,uuid) TO "${runtime.username}"`,
    );
    await pool.query(
      `GRANT EXECUTE ON FUNCTION bookslot_platform_jobs_page_v2(text,text,integer,uuid,timestamptz,uuid) TO "${runtime.username}"`,
    );
    await pool.query(
      `GRANT EXECUTE ON FUNCTION bookslot_platform_jobs_page_v3(text,text,integer,uuid,timestamptz,uuid) TO "${runtime.username}"`,
    );
    await pool.query(
      `GRANT EXECUTE ON FUNCTION bookslot_platform_health_v1(text,text) TO "${runtime.username}"`,
    );
    await pool.query(
      `GRANT EXECUTE ON FUNCTION bookslot_platform_jobs_control(text,text) TO "${runtime.username}"`,
    );
    await pool.query(
      `REVOKE ALL ON FUNCTION bookslot_platform_job_action(text,text,text,uuid,uuid,text) FROM "${runtime.username}"`,
    );
    await pool.query(
      `GRANT EXECUTE ON FUNCTION bookslot_platform_job_action_v2(text,text,text,uuid,uuid,text,uuid) TO "${runtime.username}"`,
    );
    await pool.query(
      `REVOKE ALL ON FUNCTION bookslot_platform_audit_page_v1(text,text,integer,timestamptz,uuid) FROM "${runtime.username}"`,
    );
    await pool.query(
      `GRANT EXECUTE ON FUNCTION bookslot_platform_job_denial_v1(text,text,text,uuid,uuid,text,uuid) TO "${runtime.username}"`,
    );
    await pool.query(
      `GRANT EXECUTE ON FUNCTION bookslot_platform_audit_page_v2(text,text,integer,timestamptz,uuid) TO "${runtime.username}"`,
    );
    await pool.query(
      `GRANT EXECUTE ON FUNCTION bookslot_tenant_audit_write_v1(uuid,text,text,uuid,text,text,text,jsonb,jsonb) TO "${runtime.username}"`,
    );
    await pool.query(
      `GRANT EXECUTE ON FUNCTION bookslot_tenant_audit_page_v1(uuid,text,integer,timestamptz,uuid) TO "${runtime.username}"`,
    );
    await pool.query(
      `GRANT EXECUTE ON FUNCTION bookslot_support_ticket_create(text,text,uuid,uuid,text,text,boolean) TO "${runtime.username}"`,
    );
    await pool.query(
      `GRANT EXECUTE ON FUNCTION bookslot_support_ticket_list_user(text,text,uuid) TO "${runtime.username}"`,
    );
    await pool.query(
      `GRANT EXECUTE ON FUNCTION bookslot_support_ticket_detail_user(text,text,uuid,uuid) TO "${runtime.username}"`,
    );
    await pool.query(
      `GRANT EXECUTE ON FUNCTION bookslot_support_ticket_user_action(text,text,uuid,uuid,integer,uuid,text,text) TO "${runtime.username}"`,
    );
    await pool.query(
      `GRANT EXECUTE ON FUNCTION bookslot_support_ticket_page(text,text,integer,text,timestamptz,uuid) TO "${runtime.username}"`,
    );
    await pool.query(
      `GRANT EXECUTE ON FUNCTION bookslot_support_ticket_detail_admin(text,text,uuid) TO "${runtime.username}"`,
    );
    await pool.query(
      `GRANT EXECUTE ON FUNCTION bookslot_support_ticket_admin_action(text,text,uuid,integer,uuid,text,text,text) TO "${runtime.username}"`,
    );
    await pool.query(
      `GRANT EXECUTE ON FUNCTION bookslot_support_operator_list(text,text) TO "${runtime.username}"`,
    );
    await pool.query(
      `GRANT EXECUTE ON FUNCTION bookslot_support_denied_action_v1(text,text,uuid,text,uuid) TO "${runtime.username}"`,
    );
    await pool.query(
      `GRANT EXECUTE ON FUNCTION bookslot_account_audit_page_v1(text,text,integer,timestamptz,uuid) TO "${runtime.username}"`,
    );
    await pool.query(
      `GRANT EXECUTE ON FUNCTION bookslot_workspace_reconfirmation_status_v1(uuid,uuid[],text,text) TO "${runtime.username}"`,
    );
    await pool.query(`GRANT SELECT,INSERT ON account_deletion_requests TO "${runtime.username}"`);
    await pool.query(`GRANT SELECT,INSERT,UPDATE ON account_preferences TO "${runtime.username}"`);
    await pool.query(
      `GRANT UPDATE(state,confirmed_at,execute_after,cancelled_at,receipt_hash) ON account_deletion_requests TO "${runtime.username}"`,
    );
    await pool.query(`GRANT SELECT,INSERT ON account_deletion_events TO "${runtime.username}"`);
    await pool.query(`GRANT SELECT,INSERT ON account_export_grants TO "${runtime.username}"`);
    await pool.query(`GRANT UPDATE(revoked_at) ON account_export_grants TO "${runtime.username}"`);
    await pool.query(
      `GRANT SELECT,INSERT,UPDATE,DELETE ON workspace_onboarding_drafts TO "${runtime.username}"`,
    );
    await pool.query(`REVOKE ALL ON waitlist_entries FROM "${runtime.username}"`);
    await pool.query(
      `GRANT SELECT(organization_id,id,customer_id,service_id,staff_id,earliest_at,latest_at,state,version,created_at,updated_at,contact_consent_at,contact_verified_at,contact_verification_hash,contact_verification_expires_at) ON waitlist_entries TO "${runtime.username}"`,
    );
    await pool.query(
      `GRANT INSERT(organization_id,id,customer_id,service_id,staff_id,earliest_at,latest_at,created_by_user_id,contact_consent_at) ON waitlist_entries TO "${runtime.username}"`,
    );
    await pool.query(
      `GRANT UPDATE(state,version,updated_at,contact_verification_hash,contact_verification_expires_at) ON waitlist_entries TO "${runtime.username}"`,
    );
    await pool.query(
      `GRANT EXECUTE ON FUNCTION bookslot_verify_waitlist_contact(uuid,uuid,text,timestamptz) TO "${runtime.username}"`,
    );
    await pool.query(`REVOKE ALL ON waitlist_offers FROM "${runtime.username}"`);
    await pool.query(`GRANT SELECT ON waitlist_offers TO "${runtime.username}"`);
    await pool.query(
      `GRANT INSERT(organization_id,id,waitlist_entry_id,original_appointment_id,token_hash,expires_at,created_by_user_id,operation_id,created_at) ON waitlist_offers TO "${runtime.username}"`,
    );
    await pool.query(
      `GRANT UPDATE(token_hash,state,version,accepted_appointment_id,resolved_at) ON waitlist_offers TO "${runtime.username}"`,
    );
    await pool.query(`REVOKE ALL ON waitlist_slot_actions FROM "${runtime.username}"`);
    await pool.query(`GRANT SELECT ON waitlist_slot_actions TO "${runtime.username}"`);
    await pool.query(
      `GRANT INSERT(organization_id,id,original_appointment_id,waitlist_entry_id,action,actor_user_id,operation_id,created_at) ON waitlist_slot_actions TO "${runtime.username}"`,
    );
    await pool.query(`REVOKE ALL ON TABLE memberships FROM "${runtime.username}"`);
    await pool.query(`GRANT SELECT, INSERT ON TABLE memberships TO "${runtime.username}"`);
    await pool.query(
      `GRANT UPDATE(role,active,staff_id) ON TABLE memberships TO "${runtime.username}"`,
    );
    console.log(JSON.stringify({ event: "test.migrations.verified", count: names.length }));
  } finally {
    await pool.end();
  }
}
if (process.argv[1]?.replaceAll("\\", "/").endsWith("/migrate-test-database.mjs"))
  await migrateTestDatabase();
