-- Additive resource management; archives retain same-tenant appointment references.
ALTER TABLE services ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version > 0),
 ADD COLUMN archived_at timestamptz;
ALTER TABLE staff ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version > 0),
 ADD COLUMN archived_at timestamptz;
ALTER TABLE organizations ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version > 0),
 ADD COLUMN industry text NOT NULL DEFAULT '' CHECK (length(industry)<=200);
