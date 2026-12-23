ALTER TABLE organizations
  ADD COLUMN owner_mfa_required boolean NOT NULL DEFAULT false;

CREATE INDEX organization_owner_mfa_required
  ON organizations(id) WHERE owner_mfa_required;

CREATE FUNCTION bookslot_prevent_owner_mfa_disable() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD."twoFactorEnabled" IS TRUE
     AND NEW."twoFactorEnabled" IS FALSE
     AND EXISTS (
       SELECT 1
       FROM public.memberships AS m
       JOIN public.organizations AS o ON o.id=m.organization_id
       WHERE m.user_id=OLD.id AND m.active AND m.role='owner' AND o.owner_mfa_required
     ) THEN
    RAISE EXCEPTION 'Owner MFA policy requires two-factor authentication'
      USING ERRCODE='23514', CONSTRAINT='owner_mfa_policy';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION bookslot_prevent_owner_mfa_disable() FROM PUBLIC;

CREATE TRIGGER user_owner_mfa_required
  BEFORE UPDATE OF "twoFactorEnabled" ON "user"
  FOR EACH ROW EXECUTE FUNCTION bookslot_prevent_owner_mfa_disable();
