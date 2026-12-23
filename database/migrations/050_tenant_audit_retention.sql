-- Keep audit evidence after workspace/account lifecycle cleanup or deletion.
ALTER TABLE tenant_audit_events
  DROP CONSTRAINT tenant_audit_events_organization_id_fkey,
  DROP CONSTRAINT tenant_audit_events_actor_user_id_fkey;
