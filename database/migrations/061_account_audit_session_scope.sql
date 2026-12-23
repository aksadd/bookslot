DROP FUNCTION bookslot_account_audit_page_v1(text,integer,timestamptz,uuid);

CREATE FUNCTION bookslot_account_audit_page_v1(
  p_user_id text,p_session_id text,p_limit integer,
  p_after_at timestamptz DEFAULT NULL,p_after_id uuid DEFAULT NULL
) RETURNS TABLE(id uuid,action text,summary jsonb,occurred_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF p_user_id IS DISTINCT FROM current_setting('bookslot.user_id',true)
    OR p_session_id IS DISTINCT FROM current_setting('bookslot.session_id',true)
    OR p_limit NOT BETWEEN 1 AND 101
    OR ((p_after_at IS NULL)<>(p_after_id IS NULL))
    OR NOT EXISTS (
      SELECT 1 FROM public.session s
      WHERE s.id=p_session_id AND s."userId"=p_user_id AND s."expiresAt">clock_timestamp()
    ) THEN
    RAISE EXCEPTION 'account audit read denied' USING ERRCODE='42501';
  END IF;
  RETURN QUERY SELECT e.id,e.action,e.summary,e.occurred_at
    FROM public.account_audit_events e WHERE e.user_id=p_user_id
      AND (p_after_at IS NULL OR (e.occurred_at,e.id)<(p_after_at,p_after_id))
    ORDER BY e.occurred_at DESC,e.id DESC LIMIT p_limit;
END;
$$;
REVOKE ALL ON FUNCTION bookslot_account_audit_page_v1(text,text,integer,timestamptz,uuid) FROM PUBLIC;
