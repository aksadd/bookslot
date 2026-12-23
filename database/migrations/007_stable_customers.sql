-- Contacts are tenant-specific identities, not unique email/phone strings.
-- A later explicit, audited merge may join identities; this migration never guesses.
CREATE TABLE customers (
 organization_id uuid NOT NULL REFERENCES organizations(id), id uuid NOT NULL,
 name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
 email text NOT NULL CHECK (length(email) BETWEEN 3 AND 320),
 email_normalized text NOT NULL CHECK (length(email_normalized) BETWEEN 3 AND 320),
 phone text NOT NULL DEFAULT '' CHECK (length(phone)<=50),
 phone_normalized text NOT NULL DEFAULT '' CHECK (length(phone_normalized)<=50),
 sort_name text COLLATE "C" NOT NULL,
 notes text NOT NULL DEFAULT '' CHECK (length(notes)<=4000),
 preferences jsonb NOT NULL DEFAULT '{"transactionalEmail":false,"marketingEmail":false}'
   CHECK (jsonb_typeof(preferences)='object'),
 verified_at timestamptz, archived_at timestamptz,
 version integer NOT NULL DEFAULT 1 CHECK (version>0),
 created_by_user_id text REFERENCES "user"(id),
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (organization_id,id)
);
ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
CREATE POLICY customers_tenant ON customers
 USING (organization_id::text=current_setting('bookslot.organization_id',true))
 WITH CHECK (organization_id::text=current_setting('bookslot.organization_id',true));
CREATE INDEX customers_directory ON customers(organization_id,sort_name,id) WHERE archived_at IS NULL;
CREATE INDEX customers_email_lookup ON customers(organization_id,email_normalized);

ALTER TABLE appointments ADD COLUMN customer_id uuid;
-- One reviewed legacy identity per appointment; no automatic email/name/phone merge.
INSERT INTO customers (organization_id,id,name,email,email_normalized,phone,phone_normalized,sort_name)
 SELECT organization_id,id,customer_name,customer_email,lower(btrim(customer_email)),customer_phone,customer_phone,lower(customer_name)
 FROM appointments;
UPDATE appointments SET customer_id=id;
ALTER TABLE appointments ALTER COLUMN customer_id SET NOT NULL;
ALTER TABLE appointments ADD CONSTRAINT appointments_customer_same_tenant
 FOREIGN KEY (organization_id,customer_id) REFERENCES customers(organization_id,id);
CREATE INDEX appointments_customer_history ON appointments(organization_id,customer_id,starts_at DESC,id DESC);
