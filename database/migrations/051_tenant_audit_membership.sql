ALTER TABLE tenant_audit_events
  DROP CONSTRAINT tenant_audit_events_permission_check;
ALTER TABLE tenant_audit_events
  ADD CONSTRAINT tenant_audit_events_permission_check
    CHECK (permission IN ('appointments:write','business:write','members:invite','members:write'));
