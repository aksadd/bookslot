CREATE FUNCTION bookslot_support_assignment_guard() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF NEW.assigned_user_id IS NOT NULL AND NOT EXISTS(
    SELECT 1 FROM public.platform_admin_grants g
    JOIN public."user" u ON u.id=g.user_id AND u."twoFactorEnabled" IS TRUE
    JOIN public."twoFactor" f ON f."userId"=u.id AND f.verified IS TRUE
    WHERE g.user_id=NEW.assigned_user_id AND g.permission='platform.support.operate'
      AND g.revoked_at IS NULL AND g.expires_at>clock_timestamp()) THEN
    RAISE EXCEPTION 'support assignee is not currently eligible' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION bookslot_support_assignment_guard() FROM PUBLIC;
CREATE TRIGGER support_ticket_assignment_guard
  BEFORE INSERT OR UPDATE OF assigned_user_id ON support_tickets
  FOR EACH ROW EXECUTE FUNCTION bookslot_support_assignment_guard();
