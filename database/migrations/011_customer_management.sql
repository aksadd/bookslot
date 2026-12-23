-- Capabilities are random bearer secrets; only their digests are retained.
CREATE TABLE customer_management_links (
 organization_id uuid NOT NULL, id uuid NOT NULL, appointment_id uuid NOT NULL,
 token_digest text NOT NULL CHECK(token_digest ~ '^[0-9a-f]{64}$'),
 appointment_version integer NOT NULL CHECK(appointment_version>0),
 actions jsonb NOT NULL CHECK(actions IN ('["cancel"]'::jsonb,'["reschedule"]'::jsonb,'["cancel", "reschedule"]'::jsonb)),
 created_by_user_id text NOT NULL REFERENCES "user"(id),
 created_at timestamptz NOT NULL DEFAULT now(),expires_at timestamptz NOT NULL,
 exchanged_at timestamptz,revoked_at timestamptz,
 PRIMARY KEY(organization_id,id),UNIQUE(organization_id,token_digest),
 FOREIGN KEY(organization_id,appointment_id) REFERENCES appointments(organization_id,id),
 CHECK(expires_at>created_at)
);
CREATE TABLE customer_management_sessions (
 organization_id uuid NOT NULL,id uuid NOT NULL,link_id uuid NOT NULL,
 token_digest text NOT NULL CHECK(token_digest ~ '^[0-9a-f]{64}$'),
 created_at timestamptz NOT NULL DEFAULT now(),expires_at timestamptz NOT NULL,revoked_at timestamptz,
 PRIMARY KEY(organization_id,id),UNIQUE(organization_id,token_digest),
 FOREIGN KEY(organization_id,link_id) REFERENCES customer_management_links(organization_id,id),
 CHECK(expires_at>created_at)
);
CREATE TABLE customer_management_receipts (
 organization_id uuid NOT NULL,session_id uuid NOT NULL,operation_id uuid NOT NULL,
 request_hash text NOT NULL CHECK(request_hash ~ '^[0-9a-f]{64}$'),response jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(organization_id,session_id,operation_id),
 FOREIGN KEY(organization_id,session_id) REFERENCES customer_management_sessions(organization_id,id)
);
CREATE INDEX customer_management_link_expiry ON customer_management_links(expires_at);
CREATE INDEX customer_management_session_expiry ON customer_management_sessions(expires_at);
ALTER TABLE customer_management_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_management_links FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_boundary ON customer_management_links USING(organization_id::text=current_setting('bookslot.organization_id',true)) WITH CHECK(organization_id::text=current_setting('bookslot.organization_id',true));
ALTER TABLE customer_management_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_management_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_boundary ON customer_management_sessions USING(organization_id::text=current_setting('bookslot.organization_id',true)) WITH CHECK(organization_id::text=current_setting('bookslot.organization_id',true));
ALTER TABLE customer_management_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_management_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_boundary ON customer_management_receipts USING(organization_id::text=current_setting('bookslot.organization_id',true)) WITH CHECK(organization_id::text=current_setting('bookslot.organization_id',true));
