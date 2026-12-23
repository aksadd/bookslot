CREATE TABLE workspace_owner_transfers (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  from_user text NOT NULL REFERENCES "user"(id),
  to_user text NOT NULL REFERENCES "user"(id),
  operation_id uuid NOT NULL,
  request_hash text NOT NULL CHECK(request_hash ~ '^[a-f0-9]{64}$'),
  expected_version integer NOT NULL CHECK(expected_version > 0),
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','accepted','revoked','expired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  decided_at timestamptz,
  accepted_by text REFERENCES "user"(id),
  UNIQUE(organization_id,operation_id),
  CHECK(from_user <> to_user),
  CHECK(expires_at > created_at AND expires_at <= created_at + interval '1 day'),
  CHECK((state='accepted')=(accepted_by IS NOT NULL AND decided_at IS NOT NULL))
);
CREATE UNIQUE INDEX workspace_owner_transfer_pending
  ON workspace_owner_transfers(organization_id) WHERE state='pending';
CREATE INDEX workspace_owner_transfer_target
  ON workspace_owner_transfers(organization_id,to_user,created_at DESC);

ALTER TABLE workspace_owner_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_owner_transfers FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_owner_transfer_tenant ON workspace_owner_transfers
  USING(organization_id::text=current_setting('bookslot.organization_id',true))
  WITH CHECK(organization_id::text=current_setting('bookslot.organization_id',true));

CREATE FUNCTION bookslot_protect_last_workspace_owner() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD.active IS TRUE AND OLD.role='owner'
     AND (NEW.active IS FALSE OR NEW.role<>'owner') THEN
    PERFORM 1 FROM public.organizations WHERE id=OLD.organization_id FOR UPDATE;
    IF EXISTS (SELECT 1 FROM public.organizations WHERE id=OLD.organization_id)
       AND NOT EXISTS (
         SELECT 1 FROM public.memberships
         WHERE organization_id=OLD.organization_id AND active AND role='owner'
           AND user_id<>OLD.user_id
       ) THEN
      RAISE EXCEPTION 'Workspace must retain an active owner'
        USING ERRCODE='23514', CONSTRAINT='workspace_last_owner';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION bookslot_protect_last_workspace_owner() FROM PUBLIC;
CREATE TRIGGER memberships_keep_owner
  BEFORE UPDATE OF role,active ON memberships
  FOR EACH ROW EXECUTE FUNCTION bookslot_protect_last_workspace_owner();
