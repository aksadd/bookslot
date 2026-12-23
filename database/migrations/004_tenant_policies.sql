-- App runtime must use a non-owner, non-BYPASSRLS role; migration owner can run maintenance.
-- Context is set by the transaction adapter; application permission checks are still mandatory.
ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
CREATE POLICY organizations_tenant ON organizations
  USING (id::text = current_setting('bookslot.organization_id', true))
  WITH CHECK (id::text = current_setting('bookslot.organization_id', true));
ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
CREATE POLICY memberships_tenant ON memberships
  USING (organization_id::text = current_setting('bookslot.organization_id', true))
  WITH CHECK (organization_id::text = current_setting('bookslot.organization_id', true));
CREATE POLICY memberships_list_own ON memberships FOR SELECT
  USING (user_id = current_setting('bookslot.user_id', true));
CREATE POLICY organizations_list_own ON organizations FOR SELECT
  USING (EXISTS (SELECT 1 FROM memberships m WHERE m.organization_id = organizations.id AND m.active AND m.user_id = current_setting('bookslot.user_id', true)));
ALTER TABLE staff ENABLE ROW LEVEL SECURITY;
CREATE POLICY staff_tenant ON staff USING (organization_id::text = current_setting('bookslot.organization_id', true))
  WITH CHECK (organization_id::text = current_setting('bookslot.organization_id', true));
ALTER TABLE services ENABLE ROW LEVEL SECURITY;
CREATE POLICY services_tenant ON services USING (organization_id::text = current_setting('bookslot.organization_id', true))
  WITH CHECK (organization_id::text = current_setting('bookslot.organization_id', true));
ALTER TABLE appointments ENABLE ROW LEVEL SECURITY;
CREATE POLICY appointments_tenant ON appointments USING (organization_id::text = current_setting('bookslot.organization_id', true))
  WITH CHECK (organization_id::text = current_setting('bookslot.organization_id', true));
ALTER TABLE appointment_history ENABLE ROW LEVEL SECURITY;
CREATE POLICY history_tenant ON appointment_history USING (organization_id::text = current_setting('bookslot.organization_id', true))
  WITH CHECK (organization_id::text = current_setting('bookslot.organization_id', true));
ALTER TABLE outbox ENABLE ROW LEVEL SECURITY;
CREATE POLICY outbox_tenant ON outbox USING (organization_id::text = current_setting('bookslot.organization_id', true))
  WITH CHECK (organization_id::text = current_setting('bookslot.organization_id', true));
ALTER TABLE workspace_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY events_tenant ON workspace_events USING (organization_id::text = current_setting('bookslot.organization_id', true))
  WITH CHECK (organization_id::text = current_setting('bookslot.organization_id', true));
