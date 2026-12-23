-- Account-purpose creation receipts survive response loss without duplicating a tenant.
CREATE TABLE workspace_creation_receipts (
 user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
 operation_id uuid NOT NULL,
 workspace_id uuid REFERENCES organizations(id) ON DELETE SET NULL,
 request_hash text NOT NULL CHECK(request_hash ~ '^[a-f0-9]{64}$'),
 response jsonb NOT NULL CHECK(jsonb_typeof(response)='object'),
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(user_id,operation_id)
);
ALTER TABLE workspace_creation_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_creation_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_creation_user ON workspace_creation_receipts
 USING(user_id=current_setting('bookslot.user_id',true))
 WITH CHECK(user_id=current_setting('bookslot.user_id',true));
