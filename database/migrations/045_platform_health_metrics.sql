CREATE POLICY outbox_job_platform_health_read ON outbox_jobs FOR SELECT USING (
  bookslot_job_is_operator() AND current_setting('bookslot.job_role',true)='operator'
  AND public.bookslot_platform_admin_authorized(
    current_setting('bookslot.platform_user_id',true),
    current_setting('bookslot.platform_session_id',true),
    'platform.health.read')
);
CREATE POLICY outbox_heartbeat_platform_health_read ON outbox_worker_heartbeats FOR SELECT USING (
  bookslot_job_is_operator() AND current_setting('bookslot.job_role',true)='operator'
  AND public.bookslot_platform_admin_authorized(
    current_setting('bookslot.platform_user_id',true),
    current_setting('bookslot.platform_session_id',true),
    'platform.health.read')
);

CREATE FUNCTION bookslot_platform_health_v1(p_user text,p_session text)
RETURNS TABLE (
  checked_at timestamptz,database_bytes bigint,connections integer,max_connections integer,
  queued_jobs bigint,retrying_jobs bigint,dead_jobs bigint,oldest_pending_at timestamptz,
  latest_worker_seen_at timestamptz,latest_worker_state text
) LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,public
AS $$
BEGIN
  IF NOT public.bookslot_platform_admin_authorized(p_user,p_session,'platform.health.read') THEN
    RAISE EXCEPTION 'platform health access denied' USING ERRCODE='42501';
  END IF;
  PERFORM set_config('bookslot.job_role','operator',true);
  PERFORM set_config('bookslot.platform_user_id',p_user,true);
  PERFORM set_config('bookslot.platform_session_id',p_session,true);
  RETURN QUERY
  SELECT clock_timestamp(),pg_database_size(current_database()),
    (SELECT count(*)::integer FROM pg_catalog.pg_stat_activity a WHERE a.datname=current_database()),
    current_setting('max_connections')::integer,
    (SELECT count(*) FROM public.outbox_jobs j WHERE j.state='queued'),
    (SELECT count(*) FROM public.outbox_jobs j WHERE j.state IN ('retry','unknown','leased')),
    (SELECT count(*) FROM public.outbox_jobs j WHERE j.state='dead'),
    (SELECT min(j.next_attempt_at) FROM public.outbox_jobs j WHERE j.state IN ('queued','retry','unknown','leased')),
    (SELECT max(h.seen_at) FROM public.outbox_worker_heartbeats h),
    (SELECT h.state FROM public.outbox_worker_heartbeats h ORDER BY h.seen_at DESC,h.worker_id LIMIT 1);
END;
$$;
REVOKE ALL ON FUNCTION bookslot_platform_health_v1(text,text) FROM PUBLIC;
