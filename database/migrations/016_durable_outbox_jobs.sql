-- Purpose groups are provisioned separately by an authorized administrator.
-- Existing outbox policies/rows are preserved; only immutable references enter this queue.
ALTER TABLE outbox ADD CONSTRAINT outbox_tenant_identity UNIQUE (organization_id,id);
CREATE INDEX outbox_dispatch_order ON outbox(organization_id,created_at,id) WHERE processed_at IS NULL;

CREATE FUNCTION bookslot_job_is_worker() RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_auth_members m
 JOIN pg_catalog.pg_roles g ON g.oid=m.roleid JOIN pg_catalog.pg_roles a ON a.oid=m.member
 WHERE a.rolname=current_user AND g.rolname='bookslot_job_worker')
$$;
CREATE FUNCTION bookslot_job_is_operator() RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_auth_members m
 JOIN pg_catalog.pg_roles g ON g.oid=m.roleid JOIN pg_catalog.pg_roles a ON a.oid=m.member
 WHERE a.rolname=current_user AND g.rolname='bookslot_job_operator')
$$;

CREATE TABLE outbox_worker_control (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),paused boolean NOT NULL DEFAULT true,
 updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO outbox_worker_control(singleton,paused) VALUES(true,true);
ALTER TABLE outbox_worker_control ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox_worker_control FORCE ROW LEVEL SECURITY;
CREATE POLICY outbox_global_read ON outbox_worker_control FOR SELECT USING(
 (bookslot_job_is_worker() AND current_setting('bookslot.job_role',true)='worker') OR
 (bookslot_job_is_operator() AND current_setting('bookslot.job_role',true)='operator'));
CREATE POLICY outbox_global_update ON outbox_worker_control FOR UPDATE
 USING(bookslot_job_is_operator() AND current_setting('bookslot.job_role',true)='operator')
 WITH CHECK(bookslot_job_is_operator() AND current_setting('bookslot.job_role',true)='operator');

CREATE TABLE outbox_tenant_control (
 organization_id uuid PRIMARY KEY REFERENCES organizations(id),paused boolean NOT NULL DEFAULT false,
 updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE outbox_tenant_control ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox_tenant_control FORCE ROW LEVEL SECURITY;
CREATE POLICY outbox_tenant_read ON outbox_tenant_control FOR SELECT USING(
 organization_id::text=current_setting('bookslot.organization_id',true) AND
 ((bookslot_job_is_worker() AND current_setting('bookslot.job_role',true)='worker') OR
 (bookslot_job_is_operator() AND current_setting('bookslot.job_role',true)='operator')));
CREATE POLICY outbox_tenant_change ON outbox_tenant_control FOR ALL
 USING(organization_id::text=current_setting('bookslot.organization_id',true) AND bookslot_job_is_operator() AND current_setting('bookslot.job_role',true)='operator')
 WITH CHECK(organization_id::text=current_setting('bookslot.organization_id',true) AND bookslot_job_is_operator() AND current_setting('bookslot.job_role',true)='operator');

CREATE TABLE outbox_jobs (
 organization_id uuid NOT NULL,outbox_id uuid NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),
 consumer text NOT NULL CHECK(consumer ~ '^[a-z][a-z0-9.-]{0,79}$'),
 event_kind text NOT NULL CHECK(length(event_kind) BETWEEN 1 AND 200),aggregate_id uuid NOT NULL,
 event_version integer CHECK(event_version>0),operation_id uuid,event_created_at timestamptz NOT NULL,
 state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','leased','retry','unknown','completed','obsolete','expired','dead','quarantined','cancelled')),
 due_at timestamptz NOT NULL,expires_at timestamptz NOT NULL,next_attempt_at timestamptz NOT NULL,
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),fence bigint NOT NULL DEFAULT 0 CHECK(fence>=0),
 lease_token uuid,leased_until timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),finished_at timestamptz,
 last_error_code text CHECK(last_error_code IN ('transient','timeout','permanent','attempts-exhausted','outcome-unresolved','event-malformed','event-mutated','state-obsolete','expired','lease-expired','processor-failed')),
 receipt_hash text CHECK(receipt_hash IS NULL OR receipt_hash ~ '^[a-f0-9]{64}$'),
 PRIMARY KEY(organization_id,id),UNIQUE(organization_id,outbox_id,consumer),
 FOREIGN KEY(organization_id,outbox_id) REFERENCES outbox(organization_id,id),
 CHECK(expires_at>due_at),CHECK((state='leased')=(lease_token IS NOT NULL AND leased_until IS NOT NULL))
);
CREATE INDEX outbox_jobs_due ON outbox_jobs(organization_id,consumer,next_attempt_at,id)
 WHERE state IN ('queued','retry','unknown','leased');
ALTER TABLE outbox_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox_jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY outbox_job_read ON outbox_jobs FOR SELECT USING(
 organization_id::text=current_setting('bookslot.organization_id',true) AND
 ((bookslot_job_is_worker() AND current_setting('bookslot.job_role',true)='worker') OR
 (bookslot_job_is_operator() AND current_setting('bookslot.job_role',true)='operator')));
CREATE POLICY outbox_job_insert ON outbox_jobs FOR INSERT WITH CHECK(
 organization_id::text=current_setting('bookslot.organization_id',true) AND bookslot_job_is_worker() AND current_setting('bookslot.job_role',true)='worker');
CREATE POLICY outbox_job_update ON outbox_jobs FOR UPDATE
 USING(organization_id::text=current_setting('bookslot.organization_id',true) AND bookslot_job_is_worker() AND current_setting('bookslot.job_role',true)='worker')
 WITH CHECK(organization_id::text=current_setting('bookslot.organization_id',true) AND bookslot_job_is_worker() AND current_setting('bookslot.job_role',true)='worker');

CREATE TABLE outbox_job_attempts (
 organization_id uuid NOT NULL,job_id uuid NOT NULL,attempt integer NOT NULL CHECK(attempt BETWEEN 1 AND 5),fence bigint NOT NULL,
 started_at timestamptz NOT NULL,finished_at timestamptz,
 state text NOT NULL CHECK(state IN ('leased','completed','retry','unknown','obsolete','expired','dead','quarantined')),
 error_code text CHECK(error_code IN ('transient','timeout','permanent','attempts-exhausted','outcome-unresolved','event-malformed','event-mutated','state-obsolete','expired','lease-expired','processor-failed')),
 PRIMARY KEY(organization_id,job_id,attempt),FOREIGN KEY(organization_id,job_id) REFERENCES outbox_jobs(organization_id,id)
);
ALTER TABLE outbox_job_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox_job_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY outbox_attempt_read ON outbox_job_attempts FOR SELECT USING(
 organization_id::text=current_setting('bookslot.organization_id',true) AND
 ((bookslot_job_is_worker() AND current_setting('bookslot.job_role',true)='worker') OR
 (bookslot_job_is_operator() AND current_setting('bookslot.job_role',true)='operator')));
CREATE POLICY outbox_attempt_write ON outbox_job_attempts FOR ALL
 USING(organization_id::text=current_setting('bookslot.organization_id',true) AND bookslot_job_is_worker() AND current_setting('bookslot.job_role',true)='worker')
 WITH CHECK(organization_id::text=current_setting('bookslot.organization_id',true) AND bookslot_job_is_worker() AND current_setting('bookslot.job_role',true)='worker');

CREATE TABLE outbox_worker_heartbeats (
 organization_id uuid NOT NULL REFERENCES organizations(id),worker_id uuid NOT NULL,role_name text NOT NULL DEFAULT current_user,
 seen_at timestamptz NOT NULL,state text NOT NULL CHECK(state IN ('paused','running','stopped')),
 PRIMARY KEY(organization_id,worker_id)
);
ALTER TABLE outbox_worker_heartbeats ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox_worker_heartbeats FORCE ROW LEVEL SECURITY;
CREATE POLICY outbox_heartbeat_read ON outbox_worker_heartbeats FOR SELECT USING(
 organization_id::text=current_setting('bookslot.organization_id',true) AND
 ((bookslot_job_is_worker() AND current_setting('bookslot.job_role',true)='worker') OR
 (bookslot_job_is_operator() AND current_setting('bookslot.job_role',true)='operator')));
CREATE POLICY outbox_heartbeat_write ON outbox_worker_heartbeats FOR ALL
 USING(organization_id::text=current_setting('bookslot.organization_id',true) AND role_name=current_user AND bookslot_job_is_worker() AND current_setting('bookslot.job_role',true)='worker')
 WITH CHECK(organization_id::text=current_setting('bookslot.organization_id',true) AND role_name=current_user AND bookslot_job_is_worker() AND current_setting('bookslot.job_role',true)='worker');
