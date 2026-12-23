export async function grantRuntime(owner, runtime) {
  if (!/^bookslot_runtime_[a-f0-9]+$/.test(runtime)) throw Error("Invalid runtime role");
  await owner.query("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
  await owner.query(`GRANT USAGE ON SCHEMA public TO "${runtime}"`);
  for (const table of [
    "user",
    "session",
    "account",
    "verification",
    "organizations",
    "staff",
    "services",
    "appointments",
    "appointment_history",
    "outbox",
    "workspace_events",
    "customers",
    "customer_management_links",
    "customer_management_sessions",
    "twoFactor",
  ]) {
    await owner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "${table}" TO "${runtime}"`);
  }
  await owner.query(`GRANT SELECT, INSERT, UPDATE ON account_preferences TO "${runtime}"`);
  await owner.query(`REVOKE ALL ON TABLE memberships FROM "${runtime}"`);
  await owner.query(`GRANT SELECT, INSERT ON TABLE memberships TO "${runtime}"`);
  await owner.query(`GRANT UPDATE(role,active,staff_id) ON TABLE memberships TO "${runtime}"`);
  await owner.query(`GRANT SELECT, INSERT ON auth_session_activity TO "${runtime}"`);
  await owner.query(`GRANT UPDATE(last_seen_at) ON auth_session_activity TO "${runtime}"`);
  await owner.query(`GRANT SELECT, INSERT ON operation_receipts TO "${runtime}"`);
  await owner.query(`GRANT SELECT, INSERT ON customer_management_receipts TO "${runtime}"`);
  await owner.query(`GRANT SELECT, INSERT ON workspace_creation_receipts TO "${runtime}"`);
  await owner.query(`GRANT SELECT, INSERT ON workspace_invitations TO "${runtime}"`);
  await owner.query(`GRANT SELECT, INSERT ON workspace_owner_transfers TO "${runtime}"`);
  await owner.query(
    `GRANT UPDATE(state,decided_at,accepted_by) ON workspace_owner_transfers TO "${runtime}"`,
  );
  await owner.query(`REVOKE ALL ON waitlist_entries FROM "${runtime}"`);
  await owner.query(
    `GRANT SELECT(organization_id,id,customer_id,service_id,staff_id,earliest_at,latest_at,state,version,created_at,updated_at,contact_consent_at,contact_verified_at,contact_verification_hash,contact_verification_expires_at) ON waitlist_entries TO "${runtime}"`,
  );
  await owner.query(
    `GRANT INSERT(organization_id,id,customer_id,service_id,staff_id,earliest_at,latest_at,created_by_user_id,contact_consent_at) ON waitlist_entries TO "${runtime}"`,
  );
  await owner.query(
    `GRANT UPDATE(state,version,updated_at,contact_verification_hash,contact_verification_expires_at) ON waitlist_entries TO "${runtime}"`,
  );
  await owner.query(`REVOKE ALL ON waitlist_offers FROM "${runtime}"`);
  await owner.query(`GRANT SELECT ON waitlist_offers TO "${runtime}"`);
  await owner.query(
    `GRANT INSERT(organization_id,id,waitlist_entry_id,original_appointment_id,token_hash,expires_at,created_by_user_id,operation_id,created_at) ON waitlist_offers TO "${runtime}"`,
  );
  await owner.query(
    `GRANT UPDATE(token_hash,state,version,accepted_appointment_id,resolved_at) ON waitlist_offers TO "${runtime}"`,
  );
  await owner.query(`REVOKE ALL ON waitlist_slot_actions FROM "${runtime}"`);
  await owner.query(`GRANT SELECT ON waitlist_slot_actions TO "${runtime}"`);
  await owner.query(
    `GRANT INSERT(organization_id,id,original_appointment_id,waitlist_entry_id,action,actor_user_id,operation_id,created_at) ON waitlist_slot_actions TO "${runtime}"`,
  );
  await owner.query(
    `GRANT EXECUTE ON FUNCTION bookslot_verify_waitlist_contact(uuid,uuid,text,timestamptz) TO "${runtime}"`,
  );
  await owner.query(`GRANT SELECT ON platform_admin_grants TO "${runtime}"`);
  await owner.query(`GRANT SELECT, INSERT ON platform_admin_sessions TO "${runtime}"`);
  await owner.query(
    `GRANT UPDATE(mfa_verified_at,reauthenticated_at,expires_at,revoked_at) ON platform_admin_sessions TO "${runtime}"`,
  );
  await owner.query(
    `GRANT EXECUTE ON FUNCTION bookslot_platform_jobs_page(text,text,integer,timestamptz,uuid) TO "${runtime}"`,
  );
  await owner.query(
    `GRANT EXECUTE ON FUNCTION bookslot_platform_jobs_page_v2(text,text,integer,uuid,timestamptz,uuid) TO "${runtime}"`,
  );
  await owner.query(
    `GRANT EXECUTE ON FUNCTION bookslot_platform_jobs_page_v3(text,text,integer,uuid,timestamptz,uuid) TO "${runtime}"`,
  );
  await owner.query(
    `GRANT EXECUTE ON FUNCTION bookslot_platform_health_v1(text,text) TO "${runtime}"`,
  );
  await owner.query(
    `GRANT EXECUTE ON FUNCTION bookslot_platform_jobs_control(text,text) TO "${runtime}"`,
  );
  await owner.query(
    `REVOKE ALL ON FUNCTION bookslot_platform_job_action(text,text,text,uuid,uuid,text) FROM "${runtime}"`,
  );
  await owner.query(
    `GRANT EXECUTE ON FUNCTION bookslot_platform_job_action_v2(text,text,text,uuid,uuid,text,uuid) TO "${runtime}"`,
  );
  await owner.query(
    `REVOKE ALL ON FUNCTION bookslot_platform_audit_page_v1(text,text,integer,timestamptz,uuid) FROM "${runtime}"`,
  );
  await owner.query(
    `GRANT EXECUTE ON FUNCTION bookslot_platform_job_denial_v1(text,text,text,uuid,uuid,text,uuid) TO "${runtime}"`,
  );
  await owner.query(
    `GRANT EXECUTE ON FUNCTION bookslot_platform_audit_page_v2(text,text,integer,timestamptz,uuid) TO "${runtime}"`,
  );
  await owner.query(
    `GRANT EXECUTE ON FUNCTION bookslot_tenant_audit_write_v1(uuid,text,text,uuid,text,text,text,jsonb,jsonb) TO "${runtime}"`,
  );
  await owner.query(
    `GRANT EXECUTE ON FUNCTION bookslot_tenant_audit_page_v1(uuid,text,integer,timestamptz,uuid) TO "${runtime}"`,
  );
  await owner.query(
    `GRANT EXECUTE ON FUNCTION bookslot_support_ticket_create(text,text,uuid,uuid,text,text,boolean) TO "${runtime}"`,
  );
  await owner.query(
    `GRANT EXECUTE ON FUNCTION bookslot_support_ticket_list_user(text,text,uuid) TO "${runtime}"`,
  );
  await owner.query(
    `GRANT EXECUTE ON FUNCTION bookslot_support_ticket_detail_user(text,text,uuid,uuid) TO "${runtime}"`,
  );
  await owner.query(
    `GRANT EXECUTE ON FUNCTION bookslot_support_ticket_user_action(text,text,uuid,uuid,integer,uuid,text,text) TO "${runtime}"`,
  );
  await owner.query(
    `GRANT EXECUTE ON FUNCTION bookslot_support_ticket_page(text,text,integer,text,timestamptz,uuid) TO "${runtime}"`,
  );
  await owner.query(
    `GRANT EXECUTE ON FUNCTION bookslot_support_ticket_detail_admin(text,text,uuid) TO "${runtime}"`,
  );
  await owner.query(
    `GRANT EXECUTE ON FUNCTION bookslot_support_ticket_admin_action(text,text,uuid,integer,uuid,text,text,text) TO "${runtime}"`,
  );
  await owner.query(
    `GRANT EXECUTE ON FUNCTION bookslot_support_operator_list(text,text) TO "${runtime}"`,
  );
  await owner.query(
    `GRANT EXECUTE ON FUNCTION bookslot_support_denied_action_v1(text,text,uuid,text,uuid) TO "${runtime}"`,
  );
  await owner.query(
    `GRANT EXECUTE ON FUNCTION bookslot_account_audit_page_v1(text,text,integer,timestamptz,uuid) TO "${runtime}"`,
  );
  await owner.query(
    `GRANT EXECUTE ON FUNCTION bookslot_workspace_reconfirmation_status_v1(uuid,uuid[],text,text) TO "${runtime}"`,
  );
  await owner.query(
    `GRANT UPDATE(token_hash,role,state,expires_at,updated_at,accepted_by,accepted_at) ON workspace_invitations TO "${runtime}"`,
  );
  await owner.query(`GRANT SELECT,INSERT ON account_deletion_requests TO "${runtime}"`);
  await owner.query(`GRANT SELECT,INSERT,UPDATE ON account_preferences TO "${runtime}"`);
  await owner.query(
    `GRANT UPDATE(state,confirmed_at,execute_after,cancelled_at,receipt_hash) ON account_deletion_requests TO "${runtime}"`,
  );
  await owner.query(`GRANT SELECT,INSERT ON account_deletion_events TO "${runtime}"`);
  await owner.query(`GRANT SELECT,INSERT ON account_export_grants TO "${runtime}"`);
  await owner.query(`GRANT UPDATE(revoked_at) ON account_export_grants TO "${runtime}"`);
  await owner.query(
    `GRANT SELECT,INSERT,UPDATE,DELETE ON workspace_onboarding_drafts TO "${runtime}"`,
  );
}
