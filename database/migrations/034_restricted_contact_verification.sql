-- The runtime may issue a capability but cannot mark a contact verified directly.
CREATE FUNCTION bookslot_verify_waitlist_contact(
  p_organization_id uuid,
  p_entry_id uuid,
  p_token_hash text,
  p_now timestamptz
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path=pg_catalog,public
AS $$
BEGIN
  IF p_token_hash !~ '^[a-f0-9]{64}$' THEN
    RETURN false;
  END IF;
  UPDATE public.waitlist_entries
    SET contact_verified_at=p_now,version=version+1,updated_at=p_now
    WHERE organization_id=p_organization_id AND id=p_entry_id
      AND state='active' AND contact_consent_at IS NOT NULL
      AND contact_verified_at IS NULL AND contact_verification_hash=p_token_hash
      AND contact_verification_expires_at>p_now;
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION bookslot_verify_waitlist_contact(uuid,uuid,text,timestamptz) FROM PUBLIC;
