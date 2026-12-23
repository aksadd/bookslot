-- Only the non-runtime table owner may provision or revoke independent admin grants.
-- The runtime role retains read-only, self-scoped access from migration 023.
CREATE POLICY platform_admin_grant_owner ON platform_admin_grants
  FOR ALL
  USING (
    current_user = (
      SELECT pg_get_userbyid(c.relowner)
      FROM pg_class c
      WHERE c.oid = 'public.platform_admin_grants'::regclass
    )
  )
  WITH CHECK (
    current_user = (
      SELECT pg_get_userbyid(c.relowner)
      FROM pg_class c
      WHERE c.oid = 'public.platform_admin_grants'::regclass
    )
  );
