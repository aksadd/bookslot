-- Backfill the out-of-band readiness table on clean installations.
CREATE TABLE IF NOT EXISTS bookslot_mail_health (
 singleton boolean PRIMARY KEY CHECK(singleton), seen timestamptz
);
INSERT INTO bookslot_mail_health(singleton) VALUES(true) ON CONFLICT DO NOTHING;
ALTER TABLE bookslot_mail_health ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON bookslot_mail_health FROM PUBLIC;
CREATE POLICY mail_health_worker_read ON bookslot_mail_health FOR SELECT USING (bookslot_mail_is_worker());
CREATE POLICY mail_health_worker_update ON bookslot_mail_health FOR UPDATE
 USING (bookslot_mail_is_worker()) WITH CHECK (singleton AND bookslot_mail_is_worker() AND (seen IS NULL OR seen<=clock_timestamp()));
CREATE TABLE bookslot_mail_events (
 event_hash text PRIMARY KEY CHECK(event_hash ~ '^[0-9a-f]{64}$'),
 reference_hash text NOT NULL CHECK(reference_hash ~ '^[0-9a-f]{64}$'),
 outcome text NOT NULL CHECK(outcome IN ('delivered','bounce','complaint','failed')),
 received_at timestamptz NOT NULL DEFAULT now(), processed_at timestamptz
);
ALTER TABLE bookslot_mail_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON bookslot_mail_events FROM PUBLIC;
CREATE POLICY mail_events_worker ON bookslot_mail_events USING
 (bookslot_mail_is_worker() AND current_setting('bookslot.mail_role',true)='worker');
CREATE INDEX mail_events_pending ON bookslot_mail_events(reference_hash) WHERE processed_at IS NULL;
CREATE INDEX mail_provider_lookup ON auth_mail_jobs(provider_reference_hash) WHERE provider_reference_hash IS NOT NULL;
