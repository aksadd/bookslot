-- One-time customer verification links and capacity-one recovery reservations.
ALTER TABLE waitlist_entries
  ADD COLUMN contact_verification_hash text
    CHECK (contact_verification_hash IS NULL OR contact_verification_hash ~ '^[a-f0-9]{64}$'),
  ADD COLUMN contact_verification_expires_at timestamptz,
  ADD CONSTRAINT waitlist_contact_verification_pair
    CHECK ((contact_verification_hash IS NULL) = (contact_verification_expires_at IS NULL));

ALTER TABLE appointments ADD COLUMN original_id uuid;
ALTER TABLE appointments ADD CONSTRAINT appointments_original_same_tenant
  FOREIGN KEY (organization_id,original_id) REFERENCES appointments(organization_id,id);
CREATE INDEX appointments_original_id ON appointments(organization_id,original_id) WHERE original_id IS NOT NULL;

CREATE TABLE waitlist_offers (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  id uuid NOT NULL,
  waitlist_entry_id uuid NOT NULL,
  original_appointment_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'issued' CHECK(state IN ('issued','accepted','declined','expired','cancelled')),
  token_hash text NOT NULL CHECK(token_hash ~ '^[a-f0-9]{64}$'),
  version integer NOT NULL DEFAULT 1 CHECK(version BETWEEN 1 AND 2147483647),
  expires_at timestamptz NOT NULL,
  accepted_appointment_id uuid,
  created_by_user_id text REFERENCES "user"(id) ON DELETE SET NULL,
  operation_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  PRIMARY KEY(organization_id,id),
  UNIQUE(organization_id,token_hash),
  FOREIGN KEY(organization_id,waitlist_entry_id) REFERENCES waitlist_entries(organization_id,id),
  FOREIGN KEY(organization_id,original_appointment_id) REFERENCES appointments(organization_id,id),
  FOREIGN KEY(organization_id,accepted_appointment_id) REFERENCES appointments(organization_id,id),
  CHECK((state='issued')=(resolved_at IS NULL)),
  CHECK((state='accepted')=(accepted_appointment_id IS NOT NULL)),
  CHECK(expires_at>created_at)
);
CREATE UNIQUE INDEX waitlist_offer_one_per_slot ON waitlist_offers(organization_id,original_appointment_id)
  WHERE state='issued';
CREATE UNIQUE INDEX waitlist_offer_one_per_entry ON waitlist_offers(organization_id,waitlist_entry_id)
  WHERE state='issued';
CREATE INDEX waitlist_offer_expiry ON waitlist_offers(organization_id,expires_at,id) WHERE state='issued';

ALTER TABLE waitlist_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE waitlist_offers FORCE ROW LEVEL SECURITY;
CREATE POLICY waitlist_offers_member ON waitlist_offers
  USING(organization_id::text=current_setting('bookslot.organization_id',true)
    AND current_setting('bookslot.job_role',true) IS NULL)
  WITH CHECK(organization_id::text=current_setting('bookslot.organization_id',true)
    AND current_setting('bookslot.job_role',true) IS NULL);
CREATE POLICY waitlist_offers_owner ON waitlist_offers
  USING(current_user=(SELECT tableowner FROM pg_catalog.pg_tables WHERE schemaname='public' AND tablename='waitlist_offers'))
  WITH CHECK(current_user=(SELECT tableowner FROM pg_catalog.pg_tables WHERE schemaname='public' AND tablename='waitlist_offers'));
