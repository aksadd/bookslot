CREATE OR REPLACE FUNCTION bookslot_support_ticket_user_action(
  p_user text,p_session text,p_org uuid,p_ticket uuid,p_expected integer,p_operation uuid,p_action text,p_body text
) RETURNS TABLE(version integer,state text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_ticket public.support_tickets%ROWTYPE; v_hash text; v_body text; v_prior public.support_ticket_events%ROWTYPE;
BEGIN
  IF NOT public.bookslot_support_user_authorized(p_user,p_session,p_org) OR p_operation IS NULL
    OR p_expected IS NULL OR p_expected<1 OR p_action IS NULL OR p_action NOT IN ('reply','close','reopen') THEN
    RAISE EXCEPTION 'support action denied' USING ERRCODE='42501'; END IF;
  v_body:=CASE WHEN p_action='reply' THEN btrim(regexp_replace(regexp_replace(coalesce(p_body,''),'<[^>]*>','','g'),'[[:cntrl:]]',' ','g')) ELSE '' END;
  IF p_action='reply' AND (length(v_body) NOT BETWEEN 1 AND 4000 OR
    v_body ~* '(password|passcode|one[- ]time code|otp|api[-_ ]?key|secret|token)\s*[:=]\s*\S+' OR v_body ~ '[A-Za-z0-9_-]{48,}')
    THEN RAISE EXCEPTION 'support reply invalid or contains a secret' USING ERRCODE='22023'; END IF;
  v_hash:=md5(p_action||E'\n'||v_body||E'\n'||coalesce(p_expected::text,''));
  SELECT * INTO v_ticket FROM public.support_tickets t WHERE t.id=p_ticket AND t.organization_id=p_org
    AND t.requester_user_id=p_user FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'support ticket not found' USING ERRCODE='P0002'; END IF;
  SELECT * INTO v_prior FROM public.support_ticket_events e WHERE e.actor_user_id=p_user AND e.operation_id=p_operation;
  IF FOUND THEN
    IF v_prior.ticket_id<>p_ticket OR v_prior.request_hash<>v_hash THEN RAISE EXCEPTION 'support operation conflict' USING ERRCODE='22023'; END IF;
    RETURN QUERY SELECT v_ticket.version,v_ticket.state; RETURN;
  END IF;
  IF v_ticket.version<>p_expected THEN RAISE EXCEPTION 'support version conflict' USING ERRCODE='40001'; END IF;
  IF p_action='reply' AND v_ticket.state='closed' THEN RAISE EXCEPTION 'closed support ticket' USING ERRCODE='23514'; END IF;
  IF p_action='close' AND v_ticket.state='closed' THEN RAISE EXCEPTION 'ticket already closed' USING ERRCODE='23514'; END IF;
  IF p_action='reopen' AND v_ticket.state<>'closed' THEN RAISE EXCEPTION 'ticket is not closed' USING ERRCODE='23514'; END IF;
  IF p_action='reply' THEN
    INSERT INTO public.support_ticket_messages(ticket_id,author_user_id,author_role,operation_id,request_hash,body)
    VALUES(p_ticket,p_user,'requester',p_operation,v_hash,v_body);
  END IF;
  UPDATE public.support_tickets AS t
    SET state=CASE WHEN p_action='close' THEN 'closed'
      WHEN p_action='reopen' THEN 'open' WHEN t.state='waiting_on_user' THEN 'open' ELSE t.state END,
      updated_at=clock_timestamp(),version=t.version+1
    WHERE t.id=p_ticket RETURNING t.* INTO v_ticket;
  INSERT INTO public.support_ticket_events(ticket_id,actor_user_id,actor_role,operation_id,request_hash,event,public,details)
  VALUES(p_ticket,p_user,'requester',p_operation,v_hash,CASE WHEN p_action='reply' THEN 'requester-reply' ELSE 'state-changed' END,true,
    jsonb_build_object('state',v_ticket.state));
  RETURN QUERY SELECT v_ticket.version,v_ticket.state;
END $$;
