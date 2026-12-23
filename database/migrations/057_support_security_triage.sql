CREATE FUNCTION bookslot_support_ticket_triage() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF NEW.category='urgent_security' THEN
    NEW.priority:='urgent';
    NEW.escalated:=true;
    NEW.response_target_at:=NEW.created_at+interval '1 hour';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION bookslot_support_ticket_triage() FROM PUBLIC;
CREATE TRIGGER support_ticket_security_triage
  BEFORE INSERT ON support_tickets FOR EACH ROW EXECUTE FUNCTION bookslot_support_ticket_triage();

CREATE FUNCTION bookslot_support_ticket_created_audit() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_ticket public.support_tickets%ROWTYPE;
BEGIN
  IF NEW.event='created' THEN
    SELECT * INTO v_ticket FROM public.support_tickets WHERE id=NEW.ticket_id;
    NEW.details:=jsonb_build_object('category',v_ticket.category,'priority',v_ticket.priority,
      'escalated',v_ticket.escalated);
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION bookslot_support_ticket_created_audit() FROM PUBLIC;
CREATE TRIGGER support_ticket_created_audit
  BEFORE INSERT ON support_ticket_events FOR EACH ROW EXECUTE FUNCTION bookslot_support_ticket_created_audit();
