CREATE FUNCTION bookslot_support_operator_list(p_user text,p_session text)
RETURNS TABLE(user_id text,display_name text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF NOT public.bookslot_platform_admin_authorized(p_user,p_session,'platform.support.operate') THEN
    RAISE EXCEPTION 'support operator access denied' USING ERRCODE='42501'; END IF;
  RETURN QUERY SELECT u.id,left(u.name,100)
    FROM public.platform_admin_grants g JOIN public."user" u ON u.id=g.user_id
    JOIN public."twoFactor" t ON t."userId"=u.id AND t.verified IS TRUE
    WHERE g.permission='platform.support.operate' AND g.revoked_at IS NULL AND g.expires_at>clock_timestamp()
      AND u."twoFactorEnabled" IS TRUE
    ORDER BY lower(u.name),u.id LIMIT 100;
END $$;
REVOKE ALL ON FUNCTION bookslot_support_operator_list(text,text) FROM PUBLIC;
