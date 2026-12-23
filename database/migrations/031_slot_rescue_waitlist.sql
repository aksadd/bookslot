CREATE TABLE waitlist_entries (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  id uuid NOT NULL,
  customer_id uuid NOT NULL,
  service_id uuid,
  staff_id uuid,
  earliest_at timestamptz NOT NULL,
  latest_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'active' CHECK(state IN ('active','offered','fulfilled','cancelled','expired')),
  version integer NOT NULL DEFAULT 1 CHECK(version BETWEEN 1 AND 2147483647),
  created_by_user_id text REFERENCES "user"(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(organization_id,id),
  FOREIGN KEY(organization_id,customer_id) REFERENCES customers(organization_id,id),
  FOREIGN KEY(organization_id,service_id) REFERENCES services(organization_id,id),
  FOREIGN KEY(organization_id,staff_id) REFERENCES staff(organization_id,id),
  CHECK(latest_at>earliest_at),
  CHECK(latest_at-earliest_at<=interval '366 days')
);

CREATE UNIQUE INDEX waitlist_active_request ON waitlist_entries(
  organization_id,customer_id,
  coalesce(service_id,'00000000-0000-0000-0000-000000000000'::uuid),
  coalesce(staff_id,'00000000-0000-0000-0000-000000000000'::uuid),
  earliest_at,latest_at
) WHERE state IN ('active','offered');
CREATE INDEX waitlist_workspace_order ON waitlist_entries(organization_id,state,created_at,id);
CREATE INDEX waitlist_slot_match ON waitlist_entries(organization_id,service_id,staff_id,earliest_at,latest_at,created_at,id)
  WHERE state='active';

ALTER TABLE waitlist_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE waitlist_entries FORCE ROW LEVEL SECURITY;
CREATE POLICY waitlist_entries_member ON waitlist_entries
  USING(organization_id::text=current_setting('bookslot.organization_id',true)
    AND current_setting('bookslot.job_role',true) IS NULL)
  WITH CHECK(organization_id::text=current_setting('bookslot.organization_id',true)
    AND current_setting('bookslot.job_role',true) IS NULL);
CREATE POLICY waitlist_entries_owner ON waitlist_entries
  USING(current_user=(SELECT tableowner FROM pg_catalog.pg_tables WHERE schemaname='public' AND tablename='waitlist_entries'))
  WITH CHECK(current_user=(SELECT tableowner FROM pg_catalog.pg_tables WHERE schemaname='public' AND tablename='waitlist_entries'));
