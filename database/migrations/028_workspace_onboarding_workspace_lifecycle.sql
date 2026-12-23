ALTER TABLE workspace_onboarding_drafts
  DROP CONSTRAINT workspace_onboarding_drafts_workspace_id_fkey;
ALTER TABLE workspace_onboarding_drafts
  ADD CONSTRAINT workspace_onboarding_drafts_workspace_id_fkey
  FOREIGN KEY (workspace_id) REFERENCES organizations(id) ON DELETE CASCADE;
