-- Local PostgreSQL migrations authorized by the owner on 2026-12-18.
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- Better Auth core storage. Password hashing and session lifecycle belong to the library.
CREATE TABLE "user" (
 id text PRIMARY KEY, name text NOT NULL, email text NOT NULL UNIQUE,
 "emailVerified" boolean NOT NULL DEFAULT false, image text,
 "createdAt" timestamptz NOT NULL DEFAULT now(), "updatedAt" timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE session (
 id text PRIMARY KEY, "userId" text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
 token text NOT NULL UNIQUE, "expiresAt" timestamptz NOT NULL,
 "ipAddress" text, "userAgent" text,
 "createdAt" timestamptz NOT NULL DEFAULT now(), "updatedAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX session_user_idx ON session("userId");
CREATE TABLE account (
 id text PRIMARY KEY, "userId" text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
 "accountId" text NOT NULL, "providerId" text NOT NULL, password text,
 "accessToken" text, "refreshToken" text, "idToken" text, scope text,
 "accessTokenExpiresAt" timestamptz, "refreshTokenExpiresAt" timestamptz,
 "createdAt" timestamptz NOT NULL DEFAULT now(), "updatedAt" timestamptz NOT NULL DEFAULT now(),
 UNIQUE ("providerId", "accountId")
);
CREATE INDEX account_user ON account("userId");
CREATE TABLE verification (
 id text PRIMARY KEY, identifier text NOT NULL, value text NOT NULL, "expiresAt" timestamptz NOT NULL,
 "createdAt" timestamptz NOT NULL DEFAULT now(), "updatedAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX verification_identifier ON verification(identifier);

CREATE TABLE organizations (
 id uuid PRIMARY KEY, slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{2,62}$'),
 name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200), published boolean NOT NULL DEFAULT false,
 timezone text NOT NULL, preferences jsonb NOT NULL CHECK (jsonb_typeof(preferences) = 'object'),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE memberships (
 organization_id uuid NOT NULL REFERENCES organizations(id), user_id text NOT NULL REFERENCES "user"(id),
 role text NOT NULL CHECK (role IN ('owner','manager','staff','viewer')), active boolean NOT NULL DEFAULT true,
 PRIMARY KEY (organization_id, user_id)
);
CREATE INDEX membership_user ON memberships(user_id, organization_id) WHERE active;
CREATE TABLE staff (
 organization_id uuid NOT NULL REFERENCES organizations(id), id uuid NOT NULL,
 name text NOT NULL, configuration jsonb NOT NULL, active boolean NOT NULL DEFAULT true,
 PRIMARY KEY (organization_id, id), UNIQUE (organization_id, name)
);
CREATE TABLE services (
 organization_id uuid NOT NULL REFERENCES organizations(id), id uuid NOT NULL,
 name text NOT NULL, duration integer NOT NULL CHECK (duration BETWEEN 5 AND 1440),
 buffer integer NOT NULL DEFAULT 0 CHECK (buffer BETWEEN 0 AND 1440),
 capacity integer NOT NULL DEFAULT 1 CHECK (capacity > 0),
 configuration jsonb NOT NULL, enabled boolean NOT NULL DEFAULT true,
 PRIMARY KEY (organization_id, id), UNIQUE (organization_id, name)
);
CREATE TABLE appointments (
 organization_id uuid NOT NULL REFERENCES organizations(id), id uuid NOT NULL,
 staff_id uuid NOT NULL, service_id uuid NOT NULL,
 customer_name text NOT NULL CHECK (length(customer_name) BETWEEN 2 AND 200),
 customer_email text NOT NULL CHECK (length(customer_email) BETWEEN 3 AND 320),
 starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL, busy_until timestamptz NOT NULL,
 local_date date NOT NULL, local_time time NOT NULL, timezone text NOT NULL,
 status text NOT NULL CHECK (status IN ('Confirmed','Cancelled','Completed','No-show','In progress','Pending verification','Awaiting reconfirmation')),
 idempotency_key uuid NOT NULL, request_hash text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (organization_id, id), UNIQUE (organization_id, idempotency_key),
 FOREIGN KEY (organization_id, staff_id) REFERENCES staff(organization_id, id),
 FOREIGN KEY (organization_id, service_id) REFERENCES services(organization_id, id),
 CHECK (ends_at > starts_at AND busy_until >= ends_at),
 -- First vertical slice is single-capacity; group capacity is deliberately rejected by the service.
 EXCLUDE USING gist (organization_id WITH =, staff_id WITH =, tstzrange(starts_at, busy_until, '[)') WITH &&)
 WHERE (status NOT IN ('Cancelled','No-show'))
);
CREATE INDEX appointments_chronological ON appointments(organization_id, starts_at, id);
CREATE TABLE appointment_history (
 organization_id uuid NOT NULL, id uuid PRIMARY KEY, appointment_id uuid NOT NULL,
 actor text NOT NULL, action text NOT NULL, occurred_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY (organization_id, appointment_id) REFERENCES appointments(organization_id, id)
);
CREATE TABLE outbox (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES organizations(id),
 kind text NOT NULL, aggregate_id uuid NOT NULL, payload jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), processed_at timestamptz,
 UNIQUE (organization_id, kind, aggregate_id)
);
CREATE INDEX outbox_pending ON outbox(created_at) WHERE processed_at IS NULL;
