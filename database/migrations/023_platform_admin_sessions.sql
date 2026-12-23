CREATE TABLE platform_admin_grants (
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  permission text NOT NULL CHECK(permission IN ('platform.health.read')),
  granted_by text REFERENCES "user"(id) ON DELETE SET NULL,
  approval_reference text NOT NULL CHECK(length(btrim(approval_reference)) BETWEEN 8 AND 200),
  granted_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  PRIMARY KEY(user_id,permission),
  CHECK(expires_at>granted_at)
);
CREATE INDEX platform_admin_grant_active
  ON platform_admin_grants(user_id,permission,expires_at) WHERE revoked_at IS NULL;

CREATE TABLE platform_admin_sessions (
  auth_session_id text PRIMARY KEY REFERENCES session(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  audience text NOT NULL DEFAULT 'platform-admin' CHECK(audience='platform-admin'),
  mfa_verified_at timestamptz NOT NULL,
  reauthenticated_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE INDEX platform_admin_session_user
  ON platform_admin_sessions(user_id,expires_at) WHERE revoked_at IS NULL;

ALTER TABLE platform_admin_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_admin_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_admin_grant_self ON platform_admin_grants
  FOR SELECT USING(user_id=current_setting('bookslot.user_id',true));

ALTER TABLE platform_admin_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_admin_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_admin_session_self ON platform_admin_sessions
  USING(user_id=current_setting('bookslot.user_id',true))
  WITH CHECK(user_id=current_setting('bookslot.user_id',true));

CREATE FUNCTION bookslot_prevent_platform_admin_mfa_disable() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD."twoFactorEnabled" IS TRUE
     AND NEW."twoFactorEnabled" IS FALSE
     AND EXISTS (
       SELECT 1 FROM public.platform_admin_grants g
       WHERE g.user_id=OLD.id AND g.revoked_at IS NULL AND g.expires_at>now()
     ) THEN
    RAISE EXCEPTION 'Active platform administrators must retain two-factor authentication'
      USING ERRCODE='23514', CONSTRAINT='platform_admin_mfa_required';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION bookslot_prevent_platform_admin_mfa_disable() FROM PUBLIC;
CREATE TRIGGER user_platform_admin_mfa_required
  BEFORE UPDATE OF "twoFactorEnabled" ON "user"
  FOR EACH ROW EXECUTE FUNCTION bookslot_prevent_platform_admin_mfa_disable();
