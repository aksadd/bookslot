-- Additive identity-purpose activity metadata. The authentication library still owns sessions.
ALTER TABLE session ADD CONSTRAINT session_identity_binding UNIQUE(id,"userId");
CREATE TABLE auth_session_activity (
 session_id text PRIMARY KEY,
 user_id text NOT NULL,
 last_seen_at timestamptz NOT NULL CHECK (isfinite(last_seen_at)),
 FOREIGN KEY(session_id,user_id) REFERENCES session(id,"userId") ON DELETE CASCADE
);
ALTER TABLE auth_session_activity ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_session_activity FORCE ROW LEVEL SECURITY;
CREATE POLICY session_activity_user ON auth_session_activity
 USING(user_id=current_setting('bookslot.user_id',true))
 WITH CHECK(user_id=current_setting('bookslot.user_id',true));
CREATE INDEX session_activity_user ON auth_session_activity(user_id,session_id);
