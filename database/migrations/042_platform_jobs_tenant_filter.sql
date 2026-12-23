CREATE FUNCTION bookslot_platform_jobs_page_v2(
  p_user text,p_session text,p_limit integer,p_organization uuid DEFAULT NULL,
  p_before_at timestamptz DEFAULT NULL,p_before_id uuid DEFAULT NULL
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
  WHERE (p_organization IS NULL OR j.organization_id=p_organization)
    AND (p_before_at IS NULL OR (j.updated_at,j.id)<(p_before_at,p_before_id))
  ORDER BY j.updated_at DESC,j.id DESC LIMIT p_limit;
END;
$$;
REVOKE ALL ON FUNCTION bookslot_platform_jobs_page_v2(text,text,integer,uuid,timestamptz,uuid) FROM PUBLIC;
