CREATE TABLE tenant_audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id),
  actor_user_id text NOT NULL REFERENCES "user"(id),
  permission text NOT NULL CHECK (permission IN ('appointments:write','business:write')),
  operation_id uuid NOT NULL,
  action text NOT NULL CHECK (action ~ '^[a-z][a-z0-9_.-]{1,99}$'),
  reason text NOT NULL CHECK (reason IN ('user-requested','permission-denied','resource-scope-denied')),
  outcome text NOT NULL CHECK (outcome IN ('success','denied')),
  before_state jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(before_state)='object'),
  after_state jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(after_state)='object'),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((before_state - ARRAY['id','version','status','date','time','staffId','serviceId','archived']::text[])='{}'::jsonb),
  CHECK ((after_state - ARRAY['id','version','status','date','time','staffId','serviceId','archived']::text[])='{}'::jsonb),
  UNIQUE (organization_id,actor_user_id,operation_id,action,outcome)
);
CREATE INDEX tenant_audit_timeline ON tenant_audit_events(organization_id,occurred_at DESC,id DESC);
ALTER TABLE tenant_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_audit_insert ON tenant_audit_events FOR INSERT
  WITH CHECK (organization_id::text=current_setting('bookslot.organization_id',true)
    AND actor_user_id=current_setting('bookslot.user_id',true));
CREATE POLICY tenant_audit_select ON tenant_audit_events FOR SELECT
  USING (organization_id::text=current_setting('bookslot.organization_id',true)
    AND (actor_user_id=current_setting('bookslot.user_id',true)
      OR current_setting('bookslot.audit_read_all',true)='true'));
REVOKE ALL ON tenant_audit_events FROM PUBLIC;

CREATE FUNCTION bookslot_tenant_audit_write_v1(
  p_organization_id uuid,
  p_actor_user_id text,
  p_permission text,
  p_operation_id uuid,
  p_action text,
  p_reason text,
  p_outcome text,
  p_before_state jsonb,
  p_after_state jsonb
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=public,pg_temp
AS $$
DECLARE v_id uuid;
BEGIN
  IF p_organization_id::text IS DISTINCT FROM current_setting('bookslot.organization_id',true)
    OR p_actor_user_id IS DISTINCT FROM current_setting('bookslot.user_id',true) THEN
    RAISE EXCEPTION 'tenant audit context denied' USING ERRCODE='42501';
  END IF;
  INSERT INTO tenant_audit_events(
    organization_id,actor_user_id,permission,operation_id,action,reason,outcome,before_state,after_state
  ) VALUES (
    p_organization_id,p_actor_user_id,p_permission,p_operation_id,p_action,p_reason,p_outcome,
    COALESCE(p_before_state,'{}'::jsonb),COALESCE(p_after_state,'{}'::jsonb)
  ) ON CONFLICT (organization_id,actor_user_id,operation_id,action,outcome) DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NULL THEN
    SELECT id INTO v_id FROM tenant_audit_events
      WHERE organization_id=p_organization_id AND actor_user_id=p_actor_user_id
        AND operation_id=p_operation_id AND action=p_action AND outcome=p_outcome;
  END IF;
  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION bookslot_tenant_audit_write_v1(uuid,text,text,uuid,text,text,text,jsonb,jsonb) FROM PUBLIC;

CREATE FUNCTION bookslot_tenant_audit_page_v1(
  p_organization_id uuid,
  p_user_id text,
  p_limit integer,
  p_after_at timestamptz DEFAULT NULL,
  p_after_id uuid DEFAULT NULL
) RETURNS TABLE (
  id uuid,
  actor_user_id text,
  permission text,
  operation_id uuid,
  action text,
  reason text,
  outcome text,
  before_state jsonb,
  after_state jsonb,
  occurred_at timestamptz
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path=public,pg_temp
AS $$
DECLARE v_role text;
BEGIN
  IF p_user_id IS DISTINCT FROM current_setting('bookslot.user_id',true)
    OR p_organization_id::text IS DISTINCT FROM current_setting('bookslot.organization_id',true)
    OR p_limit NOT BETWEEN 1 AND 101
    OR ((p_after_at IS NULL) <> (p_after_id IS NULL)) THEN
    RAISE EXCEPTION 'tenant audit read denied' USING ERRCODE='42501';
  END IF;
  SELECT m.role INTO v_role FROM memberships m
    WHERE m.organization_id=p_organization_id AND m.user_id=p_user_id AND m.active;
  IF v_role <> 'owner' THEN
    RAISE EXCEPTION 'tenant audit read denied' USING ERRCODE='42501';
  END IF;
  PERFORM set_config('bookslot.audit_read_all','true',true);
  RETURN QUERY SELECT e.id,e.actor_user_id,e.permission,e.operation_id,e.action,e.reason,e.outcome,
      e.before_state,e.after_state,e.occurred_at
    FROM tenant_audit_events e
    WHERE e.organization_id=p_organization_id
      AND (p_after_at IS NULL OR (e.occurred_at,e.id)<(p_after_at,p_after_id))
    ORDER BY e.occurred_at DESC,e.id DESC LIMIT p_limit;
END;
$$;
REVOKE ALL ON FUNCTION bookslot_tenant_audit_page_v1(uuid,text,integer,timestamptz,uuid) FROM PUBLIC;
