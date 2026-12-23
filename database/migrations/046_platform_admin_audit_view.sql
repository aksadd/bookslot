ALTER TABLE platform_admin_grants
  DROP CONSTRAINT platform_admin_grants_permission_check;
ALTER TABLE platform_admin_grants
  ADD CONSTRAINT platform_admin_grants_permission_check
  CHECK (permission IN ('platform.health.read','platform.jobs.read','platform.jobs.operate','platform.audit.read'));

ALTER TABLE platform_admin_job_actions
  ADD COLUMN permission text NOT NULL DEFAULT 'platform.jobs.operate'
    CHECK (permission IN ('platform.jobs.operate')),
  ADD COLUMN request_id uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN outcome text NOT NULL DEFAULT 'applied'
    CHECK (outcome IN ('applied','denied')),
  ADD COLUMN before_state jsonb,
  ADD COLUMN after_state jsonb;
CREATE UNIQUE INDEX platform_admin_job_actions_request
  ON platform_admin_job_actions(request_id);

CREATE FUNCTION bookslot_platform_job_action_v2(
  p_user text,p_session text,p_action text,p_organization uuid,p_job uuid,p_reason text,p_request uuid
) RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,public
AS $$
DECLARE
  v_job public.outbox_jobs%ROWTYPE;
  v_before jsonb;
  v_after jsonb;
  v_old public.platform_admin_job_actions%ROWTYPE;
BEGIN
  IF NOT public.bookslot_platform_admin_authorized(p_user,p_session,'platform.jobs.operate')
    OR p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 8 AND 200 OR p_request IS NULL
    OR p_reason ~* '[[:alnum:]._%+-]+@[[:alnum:].-]+\.[[:alpha:]]{2,}'
    OR p_reason ~ '\+?[0-9][0-9[:space:]().-]{6,}[0-9]'
    OR p_reason ~ '[A-Za-z0-9_-]{32,}' THEN
    RAISE EXCEPTION 'platform job operation denied' USING ERRCODE='42501';
  END IF;
  SELECT * INTO v_old FROM public.platform_admin_job_actions WHERE request_id=p_request;
  IF FOUND THEN
    IF v_old.actor_user_id=p_user AND v_old.action=p_action
      AND v_old.organization_id IS NOT DISTINCT FROM p_organization
      AND v_old.job_id IS NOT DISTINCT FROM p_job AND v_old.reason=btrim(p_reason)
      AND v_old.outcome='applied' THEN
      RETURN p_request;
    END IF;
    RAISE EXCEPTION 'platform request ID conflict' USING ERRCODE='22023';
  END IF;
  PERFORM set_config('bookslot.job_role','operator',true);
  PERFORM set_config('bookslot.platform_user_id',p_user,true);
  PERFORM set_config('bookslot.platform_session_id',p_session,true);
  IF p_organization IS NOT NULL THEN
    PERFORM set_config('bookslot.organization_id',p_organization::text,true);
  END IF;
  IF p_action IN ('global.pause','global.resume') THEN
    IF p_organization IS NOT NULL OR p_job IS NOT NULL THEN RAISE EXCEPTION 'invalid target' USING ERRCODE='22023'; END IF;
    SELECT jsonb_build_object('paused',paused) INTO v_before FROM public.outbox_worker_control WHERE singleton FOR UPDATE;
    UPDATE public.outbox_worker_control SET paused=(p_action='global.pause'),updated_at=clock_timestamp() WHERE singleton;
    SELECT jsonb_build_object('paused',paused) INTO v_after FROM public.outbox_worker_control WHERE singleton;
  ELSIF p_action IN ('tenant.pause','tenant.resume') THEN
    IF p_organization IS NULL OR p_job IS NOT NULL THEN RAISE EXCEPTION 'invalid target' USING ERRCODE='22023'; END IF;
    SELECT jsonb_build_object('paused',paused) INTO v_before FROM public.outbox_tenant_control WHERE organization_id=p_organization FOR UPDATE;
    INSERT INTO public.outbox_tenant_control(organization_id,paused,updated_at)
    VALUES(p_organization,p_action='tenant.pause',clock_timestamp())
    ON CONFLICT(organization_id) DO UPDATE SET paused=excluded.paused,updated_at=excluded.updated_at;
    SELECT jsonb_build_object('paused',paused) INTO v_after FROM public.outbox_tenant_control WHERE organization_id=p_organization;
  ELSIF p_action IN ('job.retry','job.cancel','job.quarantine') THEN
    IF p_organization IS NULL OR p_job IS NULL THEN RAISE EXCEPTION 'invalid target' USING ERRCODE='22023'; END IF;
    SELECT * INTO v_job FROM public.outbox_jobs WHERE organization_id=p_organization AND id=p_job FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'job not found' USING ERRCODE='P0002'; END IF;
    v_before:=jsonb_build_object('state',v_job.state,'attempts',v_job.attempts,
      'attempt_generation',v_job.attempt_generation,'last_error_code',v_job.last_error_code);
    IF p_action='job.retry' THEN
      IF v_job.state<>'dead' OR v_job.last_error_code NOT IN ('transient','timeout','attempts-exhausted')
        OR v_job.expires_at<=clock_timestamp() THEN
        RAISE EXCEPTION 'job is not safe to retry' USING ERRCODE='23514';
      END IF;
      UPDATE public.outbox_jobs SET state='retry',attempts=0,attempt_generation=attempt_generation+1,
        next_attempt_at=clock_timestamp(),last_error_code=NULL,finished_at=NULL,updated_at=clock_timestamp()
      WHERE organization_id=p_organization AND id=p_job;
    ELSIF p_action='job.cancel' THEN
      IF v_job.state NOT IN ('queued','retry') THEN RAISE EXCEPTION 'leased or resolved job cannot be cancelled' USING ERRCODE='23514'; END IF;
      UPDATE public.outbox_jobs SET state='cancelled',finished_at=clock_timestamp(),updated_at=clock_timestamp()
      WHERE organization_id=p_organization AND id=p_job;
    ELSE
      IF v_job.state NOT IN ('queued','retry') THEN RAISE EXCEPTION 'leased or resolved job cannot be quarantined' USING ERRCODE='23514'; END IF;
      UPDATE public.outbox_jobs SET state='quarantined',last_error_code=coalesce(last_error_code,'permanent'),
        finished_at=clock_timestamp(),updated_at=clock_timestamp() WHERE organization_id=p_organization AND id=p_job;
    END IF;
    SELECT jsonb_build_object('state',state,'attempts',attempts,
      'attempt_generation',attempt_generation,'last_error_code',last_error_code)
      INTO v_after FROM public.outbox_jobs WHERE organization_id=p_organization AND id=p_job;
  ELSE
    RAISE EXCEPTION 'unknown platform job action' USING ERRCODE='22023';
  END IF;
  INSERT INTO public.platform_admin_job_actions(actor_user_id,action,organization_id,job_id,reason,
    permission,request_id,outcome,before_state,after_state)
  VALUES(p_user,p_action,p_organization,p_job,btrim(p_reason),'platform.jobs.operate',p_request,'applied',v_before,v_after);
  RETURN p_request;
END;
$$;
REVOKE ALL ON FUNCTION bookslot_platform_job_action_v2(text,text,text,uuid,uuid,text,uuid) FROM PUBLIC;

CREATE FUNCTION bookslot_platform_audit_page_v1(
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
  SELECT a.id,a.actor_user_id,a.permission,a.organization_id,a.job_id,a.request_id,a.action,
    CASE WHEN a.reason ~* '[[:alnum:]._%+-]+@[[:alnum:].-]+\.[[:alpha:]]{2,}'
      OR a.reason ~ '\+?[0-9][0-9[:space:]().-]{6,}[0-9]'
      OR a.reason ~ '[A-Za-z0-9_-]{32,}' THEN '[redacted]' ELSE a.reason END,
    a.outcome,a.before_state,a.after_state,a.created_at
  FROM public.platform_admin_job_actions a
  WHERE p_before_at IS NULL OR (a.created_at,a.id)<(p_before_at,p_before_id)
  ORDER BY a.created_at DESC,a.id DESC LIMIT p_limit;
END;
$$;
REVOKE ALL ON FUNCTION bookslot_platform_audit_page_v1(text,text,integer,timestamptz,uuid) FROM PUBLIC;
