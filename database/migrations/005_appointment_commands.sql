-- Additive evolution; retain existing appointment/history/overlap semantics.
ALTER TABLE appointments
 ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version > 0),
 ADD COLUMN buffer_minutes integer NOT NULL DEFAULT 0 CHECK (buffer_minutes BETWEEN 0 AND 1440),
 ADD COLUMN service_snapshot jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(service_snapshot) = 'object'),
 ADD COLUMN reconfirmed_at timestamptz;

-- Derive only information actually recorded at booking, never invent historical prices.
UPDATE appointments SET buffer_minutes = extract(epoch FROM (busy_until - ends_at))::integer / 60;

ALTER TABLE appointment_history ADD COLUMN metadata jsonb NOT NULL DEFAULT '{}'
 CHECK (jsonb_typeof(metadata) = 'object');

CREATE TABLE operation_receipts (
 organization_id uuid NOT NULL REFERENCES organizations(id),
 actor_user_id text NOT NULL REFERENCES "user"(id),
 operation_id uuid NOT NULL,
 kind text NOT NULL CHECK (length(kind) BETWEEN 1 AND 100),
 request_hash text NOT NULL,
 response jsonb NOT NULL CHECK (jsonb_typeof(response) = 'object'),
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (organization_id, actor_user_id, operation_id)
);
ALTER TABLE operation_receipts ENABLE ROW LEVEL SECURITY;
CREATE POLICY operation_receipts_actor ON operation_receipts
 USING (organization_id::text = current_setting('bookslot.organization_id', true)
   AND actor_user_id = current_setting('bookslot.user_id', true))
 WITH CHECK (organization_id::text = current_setting('bookslot.organization_id', true)
   AND actor_user_id = current_setting('bookslot.user_id', true));
CREATE INDEX operation_receipts_age ON operation_receipts(created_at);

ALTER TABLE memberships ADD COLUMN staff_id uuid;
ALTER TABLE memberships ADD CONSTRAINT memberships_staff_same_tenant
 FOREIGN KEY (organization_id,staff_id) REFERENCES staff(organization_id,id);
