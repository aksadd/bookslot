CREATE TABLE account_preferences (
  user_id text PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  locale text NOT NULL DEFAULT 'en' CHECK(locale IN ('en','fr','ar')),
  theme text NOT NULL DEFAULT 'system' CHECK(theme IN ('system','light','dark')),
  notifications jsonb NOT NULL DEFAULT '{"appointmentReminders":true,"securityAlerts":true,"marketingEmail":false}'::jsonb
    CHECK(jsonb_typeof(notifications)='object'
      AND notifications ?& ARRAY['appointmentReminders','securityAlerts','marketingEmail']
      AND notifications-'appointmentReminders'-'securityAlerts'-'marketingEmail'='{}'::jsonb
      AND jsonb_typeof(notifications->'appointmentReminders')='boolean'
      AND jsonb_typeof(notifications->'securityAlerts')='boolean'
      AND jsonb_typeof(notifications->'marketingEmail')='boolean'),
  version integer NOT NULL DEFAULT 1 CHECK(version>0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE account_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_preferences FORCE ROW LEVEL SECURITY;
CREATE POLICY account_preferences_select_self ON account_preferences FOR SELECT
  USING(user_id=current_setting('bookslot.user_id',true));
CREATE POLICY account_preferences_insert_self ON account_preferences FOR INSERT
  WITH CHECK(user_id=current_setting('bookslot.user_id',true));
CREATE POLICY account_preferences_update_self ON account_preferences FOR UPDATE
  USING(user_id=current_setting('bookslot.user_id',true))
  WITH CHECK(user_id=current_setting('bookslot.user_id',true));
