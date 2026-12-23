-- Record an explicit customer opt-in before an entry can be used for recovery.
-- Contact verification remains separate and null until a reviewed flow proves it.
ALTER TABLE waitlist_entries
  ADD COLUMN contact_consent_at timestamptz,
  ADD COLUMN contact_verified_at timestamptz,
  ADD CONSTRAINT waitlist_contact_verification_requires_consent
    CHECK (contact_verified_at IS NULL OR contact_consent_at IS NOT NULL);
