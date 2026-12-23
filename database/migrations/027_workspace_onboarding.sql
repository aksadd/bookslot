CREATE TABLE workspace_onboarding_drafts (
  id uuid PRIMARY KEY,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  data jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(data) = 'object'),
  completed_step smallint NOT NULL DEFAULT 0 CHECK (completed_step BETWEEN 0 AND 6),
  version integer NOT NULL DEFAULT 1 CHECK (version BETWEEN 1 AND 2147483647),
  state text NOT NULL DEFAULT 'in_progress' CHECK (state IN ('in_progress','completed','abandoned')),
  workspace_id uuid REFERENCES organizations(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((state = 'completed') = (workspace_id IS NOT NULL)),
  CHECK (state <> 'completed' OR completed_step = 6)
);
CREATE UNIQUE INDEX workspace_onboarding_one_active
  ON workspace_onboarding_drafts(user_id) WHERE state = 'in_progress';
CREATE INDEX workspace_onboarding_recent
  ON workspace_onboarding_drafts(user_id, updated_at DESC, id DESC);
ALTER TABLE workspace_onboarding_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_onboarding_drafts FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_onboarding_self ON workspace_onboarding_drafts
  USING (user_id = current_setting('bookslot.user_id', true) AND current_setting('bookslot.job_role', true) IS NULL)
  WITH CHECK (user_id = current_setting('bookslot.user_id', true) AND current_setting('bookslot.job_role', true) IS NULL);
CREATE POLICY workspace_onboarding_owner ON workspace_onboarding_drafts
  USING (current_user = (SELECT tableowner FROM pg_catalog.pg_tables WHERE schemaname='public' AND tablename='workspace_onboarding_drafts'))
  WITH CHECK (current_user = (SELECT tableowner FROM pg_catalog.pg_tables WHERE schemaname='public' AND tablename='workspace_onboarding_drafts'));
