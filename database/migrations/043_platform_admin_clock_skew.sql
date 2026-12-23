CREATE OR REPLACE FUNCTION bookslot_platform_admin_authorized(p_user text,p_session text,p_permission text)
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
      AND s.mfa_verified_at<=clock_timestamp()+interval '30 seconds'
      AND s.mfa_verified_at>clock_timestamp()-interval '30 minutes'
      AND s.reauthenticated_at<=clock_timestamp()+interval '30 seconds'
      AND s.reauthenticated_at>clock_timestamp()-interval '5 minutes'
      AND u."twoFactorEnabled" IS TRUE
      AND g.permission=p_permission AND g.revoked_at IS NULL AND g.expires_at>clock_timestamp()
  )
$$;
REVOKE ALL ON FUNCTION bookslot_platform_admin_authorized(text,text,text) FROM PUBLIC;
