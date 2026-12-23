ALTER TABLE workspace_invitations
  DROP CONSTRAINT workspace_invitations_check;

ALTER TABLE workspace_invitations
  ADD CONSTRAINT workspace_invitation_expiry_window
  CHECK (expires_at > created_at AND expires_at <= updated_at + interval '7 days');
