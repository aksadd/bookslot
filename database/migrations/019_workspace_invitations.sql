ALTER TABLE auth_mail_jobs DROP CONSTRAINT auth_mail_jobs_kind_check;
ALTER TABLE auth_mail_jobs ADD CONSTRAINT auth_mail_jobs_kind_check
 CHECK(kind IN ('verification','recovery','password-changed','invitation'));

CREATE TABLE workspace_invitations (
 id uuid PRIMARY KEY,
 organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
 intended_email text NOT NULL CHECK(intended_email=lower(btrim(intended_email)) AND length(intended_email) BETWEEN 3 AND 320),
 role text NOT NULL CHECK(role IN ('manager','staff','viewer')),
 token_hash text NOT NULL UNIQUE CHECK(token_hash ~ '^[a-f0-9]{64}$'),
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','accepted','revoked','expired')),
 expires_at timestamptz NOT NULL,
 created_by text REFERENCES "user"(id) ON DELETE SET NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 accepted_by text REFERENCES "user"(id) ON DELETE SET NULL,
 accepted_at timestamptz,
 operation_id uuid NOT NULL,
 request_hash text NOT NULL CHECK(request_hash ~ '^[a-f0-9]{64}$'),
 UNIQUE(organization_id,operation_id),
 CHECK(expires_at>created_at AND expires_at<=created_at+interval '7 days'),
 CHECK((state='accepted')=(accepted_at IS NOT NULL))
);
CREATE UNIQUE INDEX workspace_invitation_pending_email
 ON workspace_invitations(organization_id,intended_email) WHERE state='pending';
CREATE INDEX workspace_invitation_recent
 ON workspace_invitations(organization_id,created_at DESC,id);
CREATE INDEX workspace_invitation_token
 ON workspace_invitations(organization_id,token_hash) WHERE state='pending';

ALTER TABLE workspace_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_invitations FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_invitation_tenant ON workspace_invitations
 USING(organization_id::text=current_setting('bookslot.organization_id',true))
 WITH CHECK(organization_id::text=current_setting('bookslot.organization_id',true));
