-- Platform job operations are exposed only through session-verified SECURITY DEFINER functions.
ALTER TABLE platform_admin_grants
  DROP CONSTRAINT platform_admin_grants_permission_check;
ALTER TABLE platform_admin_grants
  ADD CONSTRAINT platform_admin_grants_permission_check
  CHECK (permission IN ('platform.health.read','platform.jobs.read','platform.jobs.operate'));

ALTER TABLE outbox_jobs
  ADD COLUMN attempt_generation integer NOT NULL DEFAULT 0 CHECK (attempt_generation >= 0);
ALTER TABLE outbox_job_attempts
  ADD COLUMN attempt_generation integer NOT NULL DEFAULT 0 CHECK (attempt_generation >= 0);
ALTER TABLE outbox_job_attempts DROP CONSTRAINT outbox_job_attempts_pkey;
ALTER TABLE outbox_job_attempts
  ADD CONSTRAINT outbox_job_attempts_pkey PRIMARY KEY (organization_id,job_id,attempt_generation,attempt);

CREATE TABLE platform_admin_job_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
  action text NOT NULL CHECK (action IN ('global.pause','global.resume','tenant.pause','tenant.resume','job.retry','job.cancel','job.quarantine')),
  organization_id uuid REFERENCES organizations(id) ON DELETE RESTRICT,
  job_id uuid,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 8 AND 200),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((action LIKE 'global.%' AND organization_id IS NULL AND job_id IS NULL)
    OR (action LIKE 'tenant.%' AND organization_id IS NOT NULL AND job_id IS NULL)
    OR (action LIKE 'job.%' AND organization_id IS NOT NULL AND job_id IS NOT NULL)),
  FOREIGN KEY (organization_id,job_id) REFERENCES outbox_jobs(organization_id,id)
);
CREATE INDEX platform_admin_job_actions_recent
  ON platform_admin_job_actions(created_at DESC,id DESC);
ALTER TABLE platform_admin_job_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_admin_job_actions FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_admin_job_actions_owner ON platform_admin_job_actions
  FOR ALL USING (current_user=(SELECT pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
    WHERE c.oid='public.platform_admin_job_actions'::regclass))
  WITH CHECK (current_user=(SELECT pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
    WHERE c.oid='public.platform_admin_job_actions'::regclass));

CREATE FUNCTION bookslot_platform_admin_authorized(p_user text,p_session text,p_permission text)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.platform_admin_sessions s
    JOIN public.platform_admin_grants g ON g.user_id=s.user_id
    JOIN public."user" u ON u.id=s.user_id
    JOIN public."twoFactor" t ON t."userId"=u.id AND t.verified IS TRUE
    WHERE s.user_id=p_user AND s.auth_session_id=p_session AND s.audience='platform-admin'
      AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
      AND s.mfa_verified_at<=clock_timestamp()
      AND s.mfa_verified_at>clock_timestamp()-interval '30 minutes'
      AND s.reauthenticated_at<=clock_timestamp()
      AND s.reauthenticated_at>clock_timestamp()-interval '5 minutes'
      AND u."twoFactorEnabled" IS TRUE
      AND g.permission=p_permission AND g.revoked_at IS NULL AND g.expires_at>clock_timestamp()
  )
$$;
REVOKE ALL ON FUNCTION bookslot_platform_admin_authorized(text,text,text) FROM PUBLIC;

CREATE POLICY outbox_job_platform_admin_read ON outbox_jobs FOR SELECT USING (
  bookslot_job_is_operator() AND current_setting('bookslot.job_role',true)='operator'
  AND public.bookslot_platform_admin_authorized(
    current_setting('bookslot.platform_user_id',true),current_setting('bookslot.platform_session_id',true),'platform.jobs.read')
);
CREATE POLICY outbox_job_platform_admin_read_operate ON outbox_jobs FOR SELECT USING (
  bookslot_job_is_operator() AND current_setting('bookslot.job_role',true)='operator'
  AND public.bookslot_platform_admin_authorized(
    current_setting('bookslot.platform_user_id',true),current_setting('bookslot.platform_session_id',true),'platform.jobs.operate')
);
CREATE POLICY outbox_job_platform_admin_update ON outbox_jobs FOR UPDATE
  USING (bookslot_job_is_operator() AND current_setting('bookslot.job_role',true)='operator'
    AND public.bookslot_platform_admin_authorized(
      current_setting('bookslot.platform_user_id',true),current_setting('bookslot.platform_session_id',true),'platform.jobs.operate'))
  WITH CHECK (bookslot_job_is_operator() AND current_setting('bookslot.job_role',true)='operator'
    AND public.bookslot_platform_admin_authorized(
      current_setting('bookslot.platform_user_id',true),current_setting('bookslot.platform_session_id',true),'platform.jobs.operate'));
CREATE POLICY outbox_attempt_platform_admin_read ON outbox_job_attempts FOR SELECT USING (
  bookslot_job_is_operator() AND current_setting('bookslot.job_role',true)='operator'
  AND public.bookslot_platform_admin_authorized(
    current_setting('bookslot.platform_user_id',true),current_setting('bookslot.platform_session_id',true),'platform.jobs.read')
);
CREATE POLICY outbox_attempt_platform_admin_read_operate ON outbox_job_attempts FOR SELECT USING (
  bookslot_job_is_operator() AND current_setting('bookslot.job_role',true)='operator'
  AND public.bookslot_platform_admin_authorized(
    current_setting('bookslot.platform_user_id',true),current_setting('bookslot.platform_session_id',true),'platform.jobs.operate')
);
CREATE POLICY outbox_heartbeat_platform_admin_read ON outbox_worker_heartbeats FOR SELECT USING (
  bookslot_job_is_operator() AND current_setting('bookslot.job_role',true)='operator'
  AND public.bookslot_platform_admin_authorized(
    current_setting('bookslot.platform_user_id',true),current_setting('bookslot.platform_session_id',true),'platform.jobs.read')
);
CREATE POLICY outbox_heartbeat_platform_admin_read_operate ON outbox_worker_heartbeats FOR SELECT USING (
  bookslot_job_is_operator() AND current_setting('bookslot.job_role',true)='operator'
  AND public.bookslot_platform_admin_authorized(
    current_setting('bookslot.platform_user_id',true),current_setting('bookslot.platform_session_id',true),'platform.jobs.operate')
);

CREATE FUNCTION bookslot_platform_jobs_page(
  p_user text,p_session text,p_limit integer,p_before_at timestamptz DEFAULT NULL,p_before_id uuid DEFAULT NULL
) RETURNS TABLE (
  organization_id uuid,job_id uuid,consumer text,event_kind text,aggregate_id uuid,state text,
  due_at timestamptz,expires_at timestamptz,next_attempt_at timestamptz,attempts integer,
  attempt_generation integer,last_error_code text,updated_at timestamptz,
  worker_seen_at timestamptz,worker_state text
) LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,public
AS $$
BEGIN
  IF p_limit IS NULL OR p_limit<1 OR p_limit>100
    OR ((p_before_at IS NULL)<>(p_before_id IS NULL))
    OR NOT (
      public.bookslot_platform_admin_authorized(p_user,p_session,'platform.jobs.read') OR
      public.bookslot_platform_admin_authorized(p_user,p_session,'platform.jobs.operate')
    ) THEN
    RAISE EXCEPTION 'platform job access denied' USING ERRCODE='42501';
  END IF;
  PERFORM set_config('bookslot.job_role','operator',true);
  PERFORM set_config('bookslot.platform_user_id',p_user,true);
  PERFORM set_config('bookslot.platform_session_id',p_session,true);
  RETURN QUERY
  SELECT j.organization_id,j.id,j.consumer,j.event_kind,j.aggregate_id,j.state,j.due_at,j.expires_at,
    j.next_attempt_at,j.attempts,j.attempt_generation,j.last_error_code,j.updated_at,
    (SELECT max(h.seen_at) FROM public.outbox_worker_heartbeats h WHERE h.organization_id=j.organization_id),
    (SELECT h.state FROM public.outbox_worker_heartbeats h WHERE h.organization_id=j.organization_id
      ORDER BY h.seen_at DESC,h.worker_id LIMIT 1)
  FROM public.outbox_jobs j
  WHERE p_before_at IS NULL OR (j.updated_at,j.id)<(p_before_at,p_before_id)
  ORDER BY j.updated_at DESC,j.id DESC LIMIT p_limit;
END;
$$;
REVOKE ALL ON FUNCTION bookslot_platform_jobs_page(text,text,integer,timestamptz,uuid) FROM PUBLIC;

CREATE FUNCTION bookslot_platform_jobs_control(p_user text,p_session text)
RETURNS TABLE (globally_paused boolean,updated_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,public
AS $$
BEGIN
  IF NOT (
    public.bookslot_platform_admin_authorized(p_user,p_session,'platform.jobs.read') OR
    public.bookslot_platform_admin_authorized(p_user,p_session,'platform.jobs.operate')
  ) THEN RAISE EXCEPTION 'platform job access denied' USING ERRCODE='42501'; END IF;
  PERFORM set_config('bookslot.job_role','operator',true);
  PERFORM set_config('bookslot.platform_user_id',p_user,true);
  PERFORM set_config('bookslot.platform_session_id',p_session,true);
  RETURN QUERY SELECT c.paused,c.updated_at FROM public.outbox_worker_control c WHERE c.singleton;
END;
$$;
REVOKE ALL ON FUNCTION bookslot_platform_jobs_control(text,text) FROM PUBLIC;

CREATE FUNCTION bookslot_platform_job_action(
  p_user text,p_session text,p_action text,p_organization uuid,p_job uuid,p_reason text
) RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,public
AS $$
DECLARE v_job public.outbox_jobs%ROWTYPE;
BEGIN
  IF NOT public.bookslot_platform_admin_authorized(p_user,p_session,'platform.jobs.operate')
    OR p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 8 AND 200 THEN
    RAISE EXCEPTION 'platform job operation denied' USING ERRCODE='42501';
  END IF;
  PERFORM set_config('bookslot.job_role','operator',true);
  PERFORM set_config('bookslot.platform_user_id',p_user,true);
  PERFORM set_config('bookslot.platform_session_id',p_session,true);
  IF p_organization IS NOT NULL THEN
    PERFORM set_config('bookslot.organization_id',p_organization::text,true);
  END IF;
  IF p_action IN ('global.pause','global.resume') THEN
    IF p_organization IS NOT NULL OR p_job IS NOT NULL THEN RAISE EXCEPTION 'invalid target' USING ERRCODE='22023'; END IF;
    UPDATE public.outbox_worker_control SET paused=(p_action='global.pause'),updated_at=clock_timestamp() WHERE singleton;
  ELSIF p_action IN ('tenant.pause','tenant.resume') THEN
    IF p_organization IS NULL OR p_job IS NOT NULL THEN RAISE EXCEPTION 'invalid target' USING ERRCODE='22023'; END IF;
    INSERT INTO public.outbox_tenant_control(organization_id,paused,updated_at)
    VALUES(p_organization,p_action='tenant.pause',clock_timestamp())
    ON CONFLICT(organization_id) DO UPDATE SET paused=excluded.paused,updated_at=excluded.updated_at;
  ELSIF p_action IN ('job.retry','job.cancel','job.quarantine') THEN
    IF p_organization IS NULL OR p_job IS NULL THEN RAISE EXCEPTION 'invalid target' USING ERRCODE='22023'; END IF;
    SELECT * INTO v_job FROM public.outbox_jobs WHERE organization_id=p_organization AND id=p_job FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'job not found' USING ERRCODE='P0002'; END IF;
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
  ELSE
    RAISE EXCEPTION 'unknown platform job action' USING ERRCODE='22023';
  END IF;
  INSERT INTO public.platform_admin_job_actions(actor_user_id,action,organization_id,job_id,reason)
  VALUES(p_user,p_action,p_organization,p_job,btrim(p_reason));
  RETURN 'applied';
END;
$$;
REVOKE ALL ON FUNCTION bookslot_platform_job_action(text,text,text,uuid,uuid,text) FROM PUBLIC;
