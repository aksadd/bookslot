/** Only generated roles in the authorized disposable test instance may reach these helpers. */
export async function provisionTestJobGroups(administrator, migrator, worker) {
  if (!/^bookslot_migrate_[a-f0-9]+$/.test(migrator) || !/^bookslot_jobs_[a-f0-9]+$/.test(worker))
    throw Error("Invalid isolated job role");
  for (const group of ["bookslot_job_worker", "bookslot_job_operator"]) {
    const existing = (
      await administrator.query(
        "SELECT oid,rolcanlogin,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole FROM pg_roles WHERE rolname=$1",
        [group],
      )
    ).rows[0];
    if (existing) {
      if (
        existing.rolcanlogin ||
        existing.rolsuper ||
        existing.rolbypassrls ||
        existing.rolcreatedb ||
        existing.rolcreaterole ||
        (await administrator.query("SELECT 1 FROM pg_auth_members WHERE member=$1", [existing.oid]))
          .rows.length
      )
        throw Error("Existing job purpose group rejected");
    } else
      await administrator.query(
        `CREATE ROLE "${group}" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`,
      );
  }
  await administrator.query(`GRANT bookslot_job_worker TO "${worker}"`);
  await administrator.query(`GRANT bookslot_job_operator TO "${migrator}"`);
}
export async function grantTestJobRoles(owner, worker) {
  if (!/^bookslot_jobs_[a-f0-9]+$/.test(worker)) throw Error("Invalid isolated job worker");
  await owner.query(
    "GRANT EXECUTE ON FUNCTION bookslot_platform_admin_authorized(text,text,text) TO bookslot_job_worker,bookslot_job_operator",
  );
  await owner.query(
    `GRANT EXECUTE ON FUNCTION bookslot_platform_admin_authorized(text,text,text) TO "${worker}"`,
  );
  await owner.query(`GRANT USAGE ON SCHEMA public TO "${worker}"`);
  await owner.query(
    `GRANT SELECT(id,organization_id,kind,aggregate_id,payload,created_at,processed_at) ON outbox TO "${worker}"`,
  );
  await owner.query(`GRANT SELECT ON outbox_worker_control,outbox_tenant_control TO "${worker}"`);
  await owner.query(
    `GRANT SELECT,INSERT,UPDATE ON outbox_jobs,outbox_job_attempts,outbox_worker_heartbeats TO "${worker}"`,
  );
  await owner.query(
    `GRANT SELECT(id,state,execute_after) ON account_deletion_requests TO "${worker}"`,
  );
  await owner.query(
    `GRANT EXECUTE ON FUNCTION bookslot_finalize_account_deletion(uuid,timestamptz) TO "${worker}"`,
  );
  for (const signature of [
    "bookslot_slot_rescue_issue(uuid,uuid,uuid,integer,text,text,timestamptz)",
    "bookslot_slot_rescue_issue_v2(uuid,uuid,uuid,integer,text,text,timestamptz)",
    "bookslot_slot_rescue_issue_v3(uuid,uuid,uuid,integer,text,text,timestamptz)",
    "bookslot_slot_rescue_key_for_event(uuid,uuid)",
    "bookslot_slot_rescue_event_valid(uuid,uuid,uuid,integer,timestamptz)",
    "bookslot_slot_rescue_event_valid_v2(uuid,uuid,uuid,integer,timestamptz)",
    "bookslot_slot_rescue_expiry_schedule(uuid,uuid,uuid,integer)",
    "bookslot_slot_rescue_expiry_valid(uuid,uuid,uuid,integer,timestamptz)",
    "bookslot_slot_rescue_expire(uuid,uuid,uuid,integer,timestamptz)",
    "bookslot_slot_rescue_delivery_failed(uuid,uuid,timestamptz)",
    "bookslot_reconfirmation_worker_session()",
    "bookslot_reconfirmation_schedule(uuid,uuid,uuid,integer,text)",
    "bookslot_reconfirmation_valid(uuid,uuid,uuid,integer,text,timestamptz)",
    "bookslot_reconfirmation_key_for_event(uuid,uuid)",
    "bookslot_reconfirmation_prepare_reminder(uuid,uuid,uuid,integer,text,text,timestamptz)",
    "bookslot_reconfirmation_prepare_reminder_v2(uuid,uuid,uuid,integer,text,text,timestamptz)",
    "bookslot_reconfirmation_reminder_sent(uuid,uuid,uuid,integer,timestamptz)",
    "bookslot_reconfirmation_deadline(uuid,uuid,uuid,integer,timestamptz)",
  ])
    await owner.query(`GRANT EXECUTE ON FUNCTION ${signature} TO "${worker}"`);
}
