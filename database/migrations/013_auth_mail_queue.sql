-- Account mail precedes tenant membership. It has a dedicated purpose boundary,
-- encrypted content and separate enqueue/worker column grants, not tenant data access.
CREATE TABLE auth_mail_jobs (
 id uuid PRIMARY KEY,dedupe_tag text NOT NULL UNIQUE CHECK(dedupe_tag ~ '^[a-f0-9]{64}$'),
 recipient_tag text NOT NULL CHECK(recipient_tag ~ '^[a-f0-9]{64}$'),
 kind text NOT NULL CHECK(kind IN ('verification','recovery','password-changed')),
 state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','sending','retry','accepted','delivered','bounced','failed','unknown','superseded','expired')),
 key_id text NOT NULL CHECK(length(key_id) BETWEEN 1 AND 64),
 nonce bytea,auth_tag bytea,ciphertext bytea,
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
 created_at timestamptz NOT NULL,updated_at timestamptz NOT NULL,
 expires_at timestamptz NOT NULL,next_attempt_at timestamptz NOT NULL,
 lease_token uuid,leased_until timestamptz,
 last_error_code text CHECK(last_error_code IN ('timeout','transient','permanent','suppressed','recipient-not-approved','decrypt-failed','lease-expired','provider-unconfigured')),
 provider_reference_hash text CHECK(provider_reference_hash IS NULL OR provider_reference_hash ~ '^[a-f0-9]{64}$'),
 CHECK(expires_at>created_at AND expires_at<=created_at+CASE WHEN kind='password-changed' THEN interval '48 hours' ELSE interval '1 hour' END),
 CHECK((nonce IS NULL AND auth_tag IS NULL AND ciphertext IS NULL) OR
   (nonce IS NOT NULL AND octet_length(nonce)=12 AND auth_tag IS NOT NULL AND octet_length(auth_tag)=16 AND ciphertext IS NOT NULL AND octet_length(ciphertext) BETWEEN 1 AND 16384)),
 CHECK(state IN ('accepted','delivered','bounced','failed','superseded','expired') OR ciphertext IS NOT NULL)
);
CREATE INDEX auth_mail_pending ON auth_mail_jobs(next_attempt_at,id) WHERE state IN ('queued','retry','unknown','sending');
CREATE INDEX auth_mail_recipient ON auth_mail_jobs(recipient_tag,kind,created_at DESC);
CREATE TABLE auth_mail_budgets (
 key text NOT NULL CHECK(length(key) BETWEEN 1 AND 96),bucket timestamptz NOT NULL,
 used integer NOT NULL CHECK(used BETWEEN 0 AND 1000),PRIMARY KEY(key,bucket)
);
CREATE TABLE auth_mail_suppressions (
 recipient_tag text PRIMARY KEY CHECK(recipient_tag ~ '^[a-f0-9]{64}$'),
 reason text NOT NULL CHECK(reason IN ('bounce','complaint')),created_at timestamptz NOT NULL
);
ALTER TABLE auth_mail_jobs ENABLE ROW LEVEL SECURITY;
-- Context alone is not authorization: caller-set GUCs cannot confer worker privileges.
-- These NOLOGIN purpose groups are provisioned by the isolated administrator tool.
CREATE FUNCTION bookslot_mail_is_worker() RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_auth_members m
 JOIN pg_catalog.pg_roles g ON g.oid=m.roleid JOIN pg_catalog.pg_roles a ON a.oid=m.member
 WHERE a.rolname=current_user AND g.rolname='bookslot_mail_worker')
$$;
CREATE FUNCTION bookslot_mail_is_enqueue() RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_auth_members m
 JOIN pg_catalog.pg_roles g ON g.oid=m.roleid JOIN pg_catalog.pg_roles a ON a.oid=m.member
 WHERE a.rolname=current_user AND g.rolname='bookslot_mail_enqueue')
$$;
CREATE POLICY mail_job_read ON auth_mail_jobs FOR SELECT USING(
 (current_setting('bookslot.mail_role',true)='enqueue' AND bookslot_mail_is_enqueue()) OR
 (current_setting('bookslot.mail_role',true)='worker' AND bookslot_mail_is_worker()));
CREATE POLICY mail_job_insert ON auth_mail_jobs FOR INSERT WITH CHECK(current_setting('bookslot.mail_role',true)='enqueue' AND bookslot_mail_is_enqueue() AND state='queued');
CREATE POLICY mail_job_update ON auth_mail_jobs FOR UPDATE
 USING((current_setting('bookslot.mail_role',true)='worker' AND bookslot_mail_is_worker()) OR (current_setting('bookslot.mail_role',true)='enqueue' AND bookslot_mail_is_enqueue() AND state IN ('queued','retry','unknown','sending')))
 WITH CHECK((current_setting('bookslot.mail_role',true)='worker' AND bookslot_mail_is_worker()) OR (current_setting('bookslot.mail_role',true)='enqueue' AND bookslot_mail_is_enqueue() AND state='superseded'));
ALTER TABLE auth_mail_budgets ENABLE ROW LEVEL SECURITY;
CREATE POLICY mail_budget ON auth_mail_budgets USING(current_setting('bookslot.mail_role',true)='enqueue' AND bookslot_mail_is_enqueue()) WITH CHECK(current_setting('bookslot.mail_role',true)='enqueue' AND bookslot_mail_is_enqueue());
ALTER TABLE auth_mail_suppressions ENABLE ROW LEVEL SECURITY;
CREATE POLICY mail_suppression_read ON auth_mail_suppressions FOR SELECT USING(
 (current_setting('bookslot.mail_role',true)='enqueue' AND bookslot_mail_is_enqueue()) OR
 (current_setting('bookslot.mail_role',true)='worker' AND bookslot_mail_is_worker()));
CREATE POLICY mail_suppression_insert ON auth_mail_suppressions FOR INSERT WITH CHECK(current_setting('bookslot.mail_role',true)='worker' AND bookslot_mail_is_worker());
