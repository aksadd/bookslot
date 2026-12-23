CREATE TABLE platform_admin_denied_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
  permission text NOT NULL CHECK(permission='platform.jobs.operate'),
  request_id uuid NOT NULL UNIQUE,
  action text NOT NULL CHECK(action IN ('global.pause','global.resume','tenant.pause','tenant.resume','job.retry','job.cancel','job.quarantine')),
  organization_id uuid,
  job_id uuid,
  reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 8 AND 200),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX platform_admin_denied_actions_recent
  ON platform_admin_denied_actions(created_at DESC,id DESC);
ALTER TABLE platform_admin_denied_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_admin_denied_actions FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_admin_denied_actions_owner ON platform_admin_denied_actions
  FOR ALL USING(current_user=(SELECT pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
    WHERE c.oid='public.platform_admin_denied_actions'::regclass))
  WITH CHECK(current_user=(SELECT pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
    WHERE c.oid='public.platform_admin_denied_actions'::regclass));

CREATE FUNCTION bookslot_platform_job_denial_v1(
  p_user text,p_session text,p_action text,p_organization uuid,p_job uuid,p_reason text,p_request uuid
) RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,public
AS $$
DECLARE v_reason text;
BEGIN
  IF p_request IS NULL OR p_user IS NULL OR p_session IS NULL
    OR NOT EXISTS(SELECT 1 FROM public.session s WHERE s.id=p_session AND s."userId"=p_user AND s."expiresAt">clock_timestamp())
    OR p_action NOT IN ('global.pause','global.resume','tenant.pause','tenant.resume','job.retry','job.cancel','job.quarantine')
    OR ((p_action LIKE 'global.%') AND (p_organization IS NOT NULL OR p_job IS NOT NULL))
    OR ((p_action LIKE 'tenant.%') AND (p_organization IS NULL OR p_job IS NOT NULL))
    OR ((p_action LIKE 'job.%') AND (p_organization IS NULL OR p_job IS NULL))
    OR p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 8 AND 200 THEN
    RETURN false;
  END IF;
  v_reason:=CASE
    WHEN p_reason ~* '[[:alnum:]._%+-]+@[[:alnum:].-]+\.[[:alpha:]]{2,}'
      OR p_reason ~ '\+?[0-9][0-9[:space:]().-]{6,}[0-9]'
      OR p_reason ~ '[A-Za-z0-9_-]{32,}' THEN '[redacted]'
    ELSE btrim(p_reason) END;
  INSERT INTO public.platform_admin_denied_actions(actor_user_id,permission,request_id,action,organization_id,job_id,reason)
  VALUES(p_user,'platform.jobs.operate',p_request,p_action,p_organization,p_job,v_reason)
  ON CONFLICT(request_id) DO NOTHING;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION bookslot_platform_job_denial_v1(text,text,text,uuid,uuid,text,uuid) FROM PUBLIC;

CREATE FUNCTION bookslot_platform_audit_page_v2(
  p_user text,p_session text,p_limit integer,p_before_at timestamptz DEFAULT NULL,p_before_id uuid DEFAULT NULL
) RETURNS TABLE (
  id uuid,actor_user_id text,permission text,organization_id uuid,job_id uuid,
  request_id uuid,action text,reason text,outcome text,before_state jsonb,after_state jsonb,created_at timestamptz
) LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,public
AS $$
BEGIN
  IF p_limit IS NULL OR p_limit<1 OR p_limit>100
    OR ((p_before_at IS NULL)<>(p_before_id IS NULL))
    OR NOT public.bookslot_platform_admin_authorized(p_user,p_session,'platform.audit.read') THEN
    RAISE EXCEPTION 'platform audit access denied' USING ERRCODE='42501';
  END IF;
  RETURN QUERY
  SELECT x.id,x.actor_user_id,x.permission,x.organization_id,x.job_id,x.request_id,x.action,x.reason,
    x.outcome,x.before_state,x.after_state,x.created_at
  FROM (
    SELECT a.id,a.actor_user_id,a.permission,a.organization_id,a.job_id,a.request_id,a.action,
      CASE WHEN a.reason ~* '[[:alnum:]._%+-]+@[[:alnum:].-]+\.[[:alpha:]]{2,}'
        OR a.reason ~ '\+?[0-9][0-9[:space:]().-]{6,}[0-9]'
        OR a.reason ~ '[A-Za-z0-9_-]{32,}' THEN '[redacted]' ELSE a.reason END AS reason,
      a.outcome,a.before_state,a.after_state,a.created_at
    FROM public.platform_admin_job_actions a
    UNION ALL
    SELECT d.id,d.actor_user_id,d.permission,d.organization_id,d.job_id,d.request_id,d.action,d.reason,
      'denied'::text,NULL::jsonb,NULL::jsonb,d.created_at
    FROM public.platform_admin_denied_actions d
  ) x
  WHERE p_before_at IS NULL OR (x.created_at,x.id)<(p_before_at,p_before_id)
  ORDER BY x.created_at DESC,x.id DESC LIMIT p_limit;
END;
$$;
REVOKE ALL ON FUNCTION bookslot_platform_audit_page_v2(text,text,integer,timestamptz,uuid) FROM PUBLIC;
