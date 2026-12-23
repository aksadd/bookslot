-- Durable credential-change facts commit/roll back with the identity library's account transaction.
CREATE TABLE auth_security_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
 kind text NOT NULL DEFAULT 'password-changed' CHECK(kind='password-changed'),
 occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','queued','suppressed','expired','failed')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
 next_attempt_at timestamptz NOT NULL DEFAULT now(),queued_at timestamptz,
 last_error_code text CHECK(last_error_code IN ('global-quota','recipient-quota','suppressed','configuration','database'))
);
CREATE INDEX auth_security_pending ON auth_security_events(next_attempt_at,id) WHERE state='pending';
ALTER TABLE auth_security_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY auth_security_insert ON auth_security_events FOR INSERT WITH CHECK(bookslot_mail_is_enqueue());
CREATE POLICY auth_security_read ON auth_security_events FOR SELECT USING(bookslot_mail_is_enqueue() AND current_setting('bookslot.mail_role',true)='enqueue');
CREATE POLICY auth_security_update ON auth_security_events FOR UPDATE
 USING(bookslot_mail_is_enqueue() AND current_setting('bookslot.mail_role',true)='enqueue')
 WITH CHECK(bookslot_mail_is_enqueue() AND current_setting('bookslot.mail_role',true)='enqueue');
CREATE FUNCTION bookslot_record_credential_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW."providerId"='credential' AND NEW.password IS DISTINCT FROM OLD.password THEN
  INSERT INTO auth_security_events(user_id) VALUES(NEW."userId");
 END IF;
 RETURN NEW;
END
$$;
CREATE TRIGGER account_credential_change AFTER UPDATE OF password ON account
 FOR EACH ROW EXECUTE FUNCTION bookslot_record_credential_change();
