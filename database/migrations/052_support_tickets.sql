-- Support cases are isolated from customer data and exposed only through checked functions.
ALTER TABLE platform_admin_grants
  DROP CONSTRAINT platform_admin_grants_permission_check;
ALTER TABLE platform_admin_grants
  ADD CONSTRAINT platform_admin_grants_permission_check
  CHECK (permission IN ('platform.health.read','platform.jobs.read','platform.jobs.operate',
    'platform.audit.read','platform.support.read','platform.support.operate'));

CREATE TABLE support_tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  receipt_id text NOT NULL UNIQUE,
  requester_user_id text NOT NULL,
  organization_id uuid,
  operation_id uuid NOT NULL,
  request_hash text NOT NULL CHECK(request_hash ~ '^[0-9a-f]{32}$'),
  category text NOT NULL CHECK(category IN ('booking','account','accessibility','integration','general','urgent_security')),
  description text NOT NULL CHECK(length(description) BETWEEN 10 AND 4000),
  state text NOT NULL DEFAULT 'open' CHECK(state IN ('open','waiting_on_support','waiting_on_user','closed')),
  priority text NOT NULL DEFAULT 'normal' CHECK(priority IN ('normal','high','urgent')),
  assigned_user_id text,
  escalated boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  response_target_at timestamptz NOT NULL,
  first_response_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK(version>0),
  UNIQUE(requester_user_id,operation_id)
);
CREATE INDEX support_tickets_user_recent ON support_tickets(requester_user_id,updated_at DESC,id DESC);
CREATE INDEX support_tickets_queue_recent ON support_tickets(state,escalated DESC,updated_at DESC,id DESC);

CREATE TABLE support_ticket_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id uuid NOT NULL REFERENCES support_tickets(id) ON DELETE RESTRICT,
  author_user_id text NOT NULL,
  author_role text NOT NULL CHECK(author_role IN ('requester','support')),
  is_internal boolean NOT NULL DEFAULT false,
  operation_id uuid NOT NULL,
  request_hash text NOT NULL CHECK(request_hash ~ '^[0-9a-f]{32}$'),
  body text NOT NULL CHECK(length(body) BETWEEN 1 AND 4000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(ticket_id,author_user_id,operation_id)
);
CREATE INDEX support_ticket_messages_thread ON support_ticket_messages(ticket_id,created_at,id);

CREATE TABLE support_ticket_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id uuid NOT NULL REFERENCES support_tickets(id) ON DELETE RESTRICT,
  actor_user_id text NOT NULL,
  actor_role text NOT NULL CHECK(actor_role IN ('requester','support')),
  operation_id uuid NOT NULL,
  request_hash text NOT NULL CHECK(request_hash ~ '^[0-9a-f]{32}$'),
  event text NOT NULL CHECK(event IN ('created','requester-reply','support-reply','internal-note','state-changed','priority-changed','assigned','escalated')),
  public boolean NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(details)='object'
    AND NOT (details ?| ARRAY['body','email','phone','password','token','secret','otp'])),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(actor_user_id,operation_id)
);
CREATE INDEX support_ticket_events_thread ON support_ticket_events(ticket_id,created_at,id);

ALTER TABLE support_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE support_tickets FORCE ROW LEVEL SECURITY;
CREATE POLICY support_tickets_owner ON support_tickets FOR ALL
  USING(current_user=(SELECT pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
    WHERE c.oid='public.support_tickets'::regclass))
  WITH CHECK(current_user=(SELECT pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
    WHERE c.oid='public.support_tickets'::regclass));
ALTER TABLE support_ticket_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE support_ticket_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY support_ticket_messages_owner ON support_ticket_messages FOR ALL
  USING(current_user=(SELECT pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
    WHERE c.oid='public.support_ticket_messages'::regclass))
  WITH CHECK(current_user=(SELECT pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
    WHERE c.oid='public.support_ticket_messages'::regclass));
ALTER TABLE support_ticket_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE support_ticket_events FORCE ROW LEVEL SECURITY;
CREATE POLICY support_ticket_events_owner ON support_ticket_events FOR ALL
  USING(current_user=(SELECT pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
    WHERE c.oid='public.support_ticket_events'::regclass))
  WITH CHECK(current_user=(SELECT pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
    WHERE c.oid='public.support_ticket_events'::regclass));

CREATE FUNCTION bookslot_support_user_authorized(p_user text,p_session text,p_org uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT p_user IS NOT NULL AND p_session IS NOT NULL AND p_org IS NOT NULL AND EXISTS(
    SELECT 1 FROM public.session s JOIN public.memberships m ON m.user_id=s."userId"
    WHERE s.id=p_session AND s."userId"=p_user AND s."expiresAt">clock_timestamp()
      AND m.organization_id=p_org AND m.active IS TRUE)
$$;
REVOKE ALL ON FUNCTION bookslot_support_user_authorized(text,text,uuid) FROM PUBLIC;

CREATE FUNCTION bookslot_support_ticket_create(
  p_user text,p_session text,p_org uuid,p_operation uuid,p_category text,p_description text,p_consent boolean
) RETURNS TABLE(id uuid,receipt_id text,state text,priority text,created_at timestamptz,version integer)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_id uuid; v_hash text; v_text text; v_existing public.support_tickets%ROWTYPE;
BEGIN
  IF NOT public.bookslot_support_user_authorized(p_user,p_session,p_org) OR p_consent IS DISTINCT FROM TRUE
    OR p_operation IS NULL OR p_category IS NULL OR p_category NOT IN ('booking','account','accessibility','integration','general','urgent_security')
    OR p_description IS NULL OR length(p_description)>8000 THEN
    RAISE EXCEPTION 'support ticket denied' USING ERRCODE='42501';
  END IF;
  v_text:=btrim(regexp_replace(regexp_replace(p_description,'<[^>]*>','','g'),'[[:cntrl:]]',' ','g'));
  v_text:=regexp_replace(v_text,'[[:space:]]+',' ','g');
  IF length(v_text) NOT BETWEEN 10 AND 4000 OR v_text ~* '(password|passcode|one[- ]time code|otp|api[-_ ]?key|secret|token)\s*[:=]\s*\S+'
    OR v_text ~ '[A-Za-z0-9_-]{48,}' THEN
    RAISE EXCEPTION 'support description invalid or contains a secret' USING ERRCODE='22023';
  END IF;
  v_hash:=md5(p_category||E'\n'||v_text||E'\nconsent');
  SELECT * INTO v_existing FROM public.support_tickets t
    WHERE t.requester_user_id=p_user AND t.operation_id=p_operation FOR UPDATE;
  IF FOUND THEN
    IF v_existing.request_hash<>v_hash OR v_existing.organization_id<>p_org THEN
      RAISE EXCEPTION 'support operation conflict' USING ERRCODE='22023';
    END IF;
    RETURN QUERY SELECT v_existing.id,v_existing.receipt_id,v_existing.state,v_existing.priority,
      v_existing.created_at,v_existing.version; RETURN;
  END IF;
  v_id:=gen_random_uuid();
  INSERT INTO public.support_tickets(id,receipt_id,requester_user_id,organization_id,operation_id,request_hash,
    category,description,priority,response_target_at)
  VALUES(v_id,'BS-'||upper(substr(replace(v_id::text,'-',''),1,12)),p_user,p_org,p_operation,v_hash,
    p_category,v_text,CASE WHEN p_category='urgent_security' THEN 'urgent' ELSE 'normal' END,
    clock_timestamp()+interval '48 hours');
  INSERT INTO public.support_ticket_events(ticket_id,actor_user_id,actor_role,operation_id,request_hash,event,public,details)
  VALUES(v_id,p_user,'requester',p_operation,v_hash,'created',true,
    jsonb_build_object('category',p_category,'priority',CASE WHEN p_category='urgent_security' THEN 'urgent' ELSE 'normal' END));
  RETURN QUERY SELECT t.id,t.receipt_id,t.state,t.priority,t.created_at,t.version FROM public.support_tickets t WHERE t.id=v_id;
END $$;
REVOKE ALL ON FUNCTION bookslot_support_ticket_create(text,text,uuid,uuid,text,text,boolean) FROM PUBLIC;

CREATE FUNCTION bookslot_support_ticket_list_user(p_user text,p_session text,p_org uuid)
RETURNS TABLE(id uuid,receipt_id text,category text,state text,priority text,description text,
  created_at timestamptz,updated_at timestamptz,version integer)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF NOT public.bookslot_support_user_authorized(p_user,p_session,p_org) THEN
    RAISE EXCEPTION 'support ticket access denied' USING ERRCODE='42501'; END IF;
  RETURN QUERY SELECT t.id,t.receipt_id,t.category,t.state,t.priority,t.description,t.created_at,t.updated_at,t.version
    FROM public.support_tickets t WHERE t.requester_user_id=p_user AND t.organization_id=p_org
    ORDER BY t.updated_at DESC,t.id DESC LIMIT 100;
END $$;
REVOKE ALL ON FUNCTION bookslot_support_ticket_list_user(text,text,uuid) FROM PUBLIC;

CREATE FUNCTION bookslot_support_ticket_detail_user(p_user text,p_session text,p_org uuid,p_ticket uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_ticket public.support_tickets%ROWTYPE;
BEGIN
  IF NOT public.bookslot_support_user_authorized(p_user,p_session,p_org) THEN
    RAISE EXCEPTION 'support ticket access denied' USING ERRCODE='42501'; END IF;
  SELECT * INTO v_ticket FROM public.support_tickets t WHERE t.id=p_ticket AND t.organization_id=p_org
    AND t.requester_user_id=p_user;
  IF NOT FOUND THEN RAISE EXCEPTION 'support ticket not found' USING ERRCODE='P0002'; END IF;
  RETURN jsonb_build_object('ticket',jsonb_build_object('id',v_ticket.id,'receiptId',v_ticket.receipt_id,
    'category',v_ticket.category,'description',v_ticket.description,'state',v_ticket.state,'priority',v_ticket.priority,
    'createdAt',v_ticket.created_at,'updatedAt',v_ticket.updated_at,'version',v_ticket.version),
    'messages',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',m.id,'role',m.author_role,'body',m.body,
      'createdAt',m.created_at) ORDER BY m.created_at,m.id),'[]'::jsonb) FROM public.support_ticket_messages m
      WHERE m.ticket_id=p_ticket AND NOT m.is_internal),
    'events',(SELECT coalesce(jsonb_agg(jsonb_build_object('event',e.event,'details',e.details,'createdAt',e.created_at)
      ORDER BY e.created_at,e.id),'[]'::jsonb) FROM public.support_ticket_events e
      WHERE e.ticket_id=p_ticket AND e.public));
END $$;
REVOKE ALL ON FUNCTION bookslot_support_ticket_detail_user(text,text,uuid,uuid) FROM PUBLIC;

CREATE FUNCTION bookslot_support_ticket_user_action(
  p_user text,p_session text,p_org uuid,p_ticket uuid,p_expected integer,p_operation uuid,p_action text,p_body text
) RETURNS TABLE(version integer,state text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_ticket public.support_tickets%ROWTYPE; v_hash text; v_body text; v_prior public.support_ticket_events%ROWTYPE;
BEGIN
  IF NOT public.bookslot_support_user_authorized(p_user,p_session,p_org) OR p_operation IS NULL
    OR p_action IS NULL OR p_action NOT IN ('reply','close','reopen') THEN RAISE EXCEPTION 'support action denied' USING ERRCODE='42501'; END IF;
  v_body:=CASE WHEN p_action='reply' THEN btrim(regexp_replace(regexp_replace(coalesce(p_body,''),'<[^>]*>','','g'),'[[:cntrl:]]',' ','g')) ELSE '' END;
  IF p_action='reply' AND (length(v_body) NOT BETWEEN 1 AND 4000 OR v_body ~* '(password|passcode|one[- ]time code|otp|api[-_ ]?key|secret|token)\s*[:=]\s*\S+')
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
  UPDATE public.support_tickets SET state=CASE WHEN p_action='close' THEN 'closed'
    WHEN p_action='reopen' THEN 'open' WHEN state='waiting_on_user' THEN 'open' ELSE state END,
    updated_at=clock_timestamp(),version=version+1 WHERE id=p_ticket RETURNING * INTO v_ticket;
  INSERT INTO public.support_ticket_events(ticket_id,actor_user_id,actor_role,operation_id,request_hash,event,public,details)
  VALUES(p_ticket,p_user,'requester',p_operation,v_hash,CASE p_action WHEN 'reply' THEN 'requester-reply'
    WHEN 'close' THEN 'state-changed' ELSE 'state-changed' END,true,
    jsonb_build_object('state',v_ticket.state));
  RETURN QUERY SELECT v_ticket.version,v_ticket.state;
END $$;
REVOKE ALL ON FUNCTION bookslot_support_ticket_user_action(text,text,uuid,uuid,integer,uuid,text,text) FROM PUBLIC;

CREATE FUNCTION bookslot_support_ticket_page(
  p_user text,p_session text,p_limit integer,p_state text DEFAULT NULL,p_before_at timestamptz DEFAULT NULL,p_before_id uuid DEFAULT NULL
) RETURNS TABLE(id uuid,receipt_id text,organization_id uuid,requester_user_id text,category text,state text,
  priority text,description text,assigned_user_id text,escalated boolean,created_at timestamptz,updated_at timestamptz,
  response_target_at timestamptz,first_response_at timestamptz,version integer)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF p_limit NOT BETWEEN 1 AND 100 OR ((p_before_at IS NULL)<>(p_before_id IS NULL))
    OR (p_state IS NOT NULL AND p_state NOT IN ('open','waiting_on_support','waiting_on_user','closed'))
    OR NOT public.bookslot_platform_admin_authorized(p_user,p_session,'platform.support.read') THEN
    RAISE EXCEPTION 'support console access denied' USING ERRCODE='42501'; END IF;
  RETURN QUERY SELECT t.id,t.receipt_id,t.organization_id,t.requester_user_id,t.category,t.state,t.priority,
    t.description,t.assigned_user_id,t.escalated,t.created_at,t.updated_at,t.response_target_at,t.first_response_at,t.version
    FROM public.support_tickets t WHERE (p_state IS NULL OR t.state=p_state)
      AND (p_before_at IS NULL OR (t.updated_at,t.id)<(p_before_at,p_before_id))
    ORDER BY t.updated_at DESC,t.id DESC LIMIT p_limit;
END $$;
REVOKE ALL ON FUNCTION bookslot_support_ticket_page(text,text,integer,text,timestamptz,uuid) FROM PUBLIC;

CREATE FUNCTION bookslot_support_ticket_detail_admin(p_user text,p_session text,p_ticket uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_ticket public.support_tickets%ROWTYPE;
BEGIN
  IF NOT public.bookslot_platform_admin_authorized(p_user,p_session,'platform.support.read') THEN
    RAISE EXCEPTION 'support console access denied' USING ERRCODE='42501'; END IF;
  SELECT * INTO v_ticket FROM public.support_tickets t WHERE t.id=p_ticket;
  IF NOT FOUND THEN RAISE EXCEPTION 'support ticket not found' USING ERRCODE='P0002'; END IF;
  RETURN jsonb_build_object('ticket',jsonb_build_object('id',v_ticket.id,'receiptId',v_ticket.receipt_id,
    'organizationId',v_ticket.organization_id,'requesterUserId',v_ticket.requester_user_id,'category',v_ticket.category,
    'description',v_ticket.description,'state',v_ticket.state,'priority',v_ticket.priority,
    'assignedUserId',v_ticket.assigned_user_id,'escalated',v_ticket.escalated,'createdAt',v_ticket.created_at,
    'updatedAt',v_ticket.updated_at,'responseTargetAt',v_ticket.response_target_at,
    'firstResponseAt',v_ticket.first_response_at,'version',v_ticket.version),
    'messages',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',m.id,'authorUserId',m.author_user_id,
      'authorRole',m.author_role,'internal',m.is_internal,'body',m.body,'createdAt',m.created_at)
      ORDER BY m.created_at,m.id),'[]'::jsonb) FROM public.support_ticket_messages m WHERE m.ticket_id=p_ticket));
END $$;
REVOKE ALL ON FUNCTION bookslot_support_ticket_detail_admin(text,text,uuid) FROM PUBLIC;

CREATE FUNCTION bookslot_support_ticket_admin_action(
  p_user text,p_session text,p_ticket uuid,p_expected integer,p_operation uuid,p_action text,p_value text,p_body text
) RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_ticket public.support_tickets%ROWTYPE; v_hash text; v_body text; v_prior public.support_ticket_events%ROWTYPE;
BEGIN
  IF NOT public.bookslot_platform_admin_authorized(p_user,p_session,'platform.support.operate') OR p_operation IS NULL
    OR p_action IS NULL OR p_action NOT IN ('state','priority','assign','escalate','reply','internal_note') THEN
    RAISE EXCEPTION 'support operation denied' USING ERRCODE='42501'; END IF;
  v_body:=btrim(regexp_replace(regexp_replace(coalesce(p_body,''),'<[^>]*>','','g'),'[[:cntrl:]]',' ','g'));
  IF p_action IN ('reply','internal_note') AND (length(v_body) NOT BETWEEN 1 AND 4000 OR
    v_body ~* '(password|passcode|one[- ]time code|otp|api[-_ ]?key|secret|token)\s*[:=]\s*\S+') THEN
    RAISE EXCEPTION 'support message invalid or contains a secret' USING ERRCODE='22023'; END IF;
  v_hash:=md5(p_action||E'\n'||coalesce(p_value,'')||E'\n'||v_body||E'\n'||coalesce(p_expected::text,''));
  SELECT * INTO v_ticket FROM public.support_tickets t WHERE t.id=p_ticket FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'support ticket not found' USING ERRCODE='P0002'; END IF;
  SELECT * INTO v_prior FROM public.support_ticket_events e WHERE e.actor_user_id=p_user AND e.operation_id=p_operation;
  IF FOUND THEN
    IF v_prior.ticket_id<>p_ticket OR v_prior.request_hash<>v_hash THEN RAISE EXCEPTION 'support operation conflict' USING ERRCODE='22023'; END IF;
    RETURN v_ticket.version;
  END IF;
  IF v_ticket.version<>p_expected THEN RAISE EXCEPTION 'support version conflict' USING ERRCODE='40001'; END IF;
  IF p_action='state' AND p_value NOT IN ('open','waiting_on_support','waiting_on_user','closed') THEN RAISE EXCEPTION 'invalid state' USING ERRCODE='22023'; END IF;
  IF p_action='priority' AND p_value NOT IN ('normal','high','urgent') THEN RAISE EXCEPTION 'invalid priority' USING ERRCODE='22023'; END IF;
  IF p_action='assign' AND p_value IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.platform_admin_grants g
    WHERE g.user_id=p_value AND g.permission='platform.support.operate' AND g.revoked_at IS NULL AND g.expires_at>clock_timestamp())
    THEN RAISE EXCEPTION 'invalid support assignee' USING ERRCODE='22023'; END IF;
  IF p_action='reply' AND v_ticket.state='closed' THEN RAISE EXCEPTION 'closed support ticket' USING ERRCODE='23514'; END IF;
  IF p_action IN ('reply','internal_note') THEN
    INSERT INTO public.support_ticket_messages(ticket_id,author_user_id,author_role,is_internal,operation_id,request_hash,body)
    VALUES(p_ticket,p_user,'support',p_action='internal_note',p_operation,v_hash,v_body);
  END IF;
  UPDATE public.support_tickets SET
    state=CASE WHEN p_action='state' THEN p_value WHEN p_action='reply' THEN 'waiting_on_user' ELSE state END,
    priority=CASE WHEN p_action='priority' THEN p_value ELSE priority END,
    assigned_user_id=CASE WHEN p_action='assign' THEN nullif(p_value,'') ELSE assigned_user_id END,
    escalated=CASE WHEN p_action='escalate' THEN true ELSE escalated END,
    first_response_at=CASE WHEN p_action='reply' AND first_response_at IS NULL THEN clock_timestamp() ELSE first_response_at END,
    updated_at=clock_timestamp(),version=version+1 WHERE id=p_ticket RETURNING * INTO v_ticket;
  INSERT INTO public.support_ticket_events(ticket_id,actor_user_id,actor_role,operation_id,request_hash,event,public,details)
  VALUES(p_ticket,p_user,'support',p_operation,v_hash,CASE p_action WHEN 'state' THEN 'state-changed'
    WHEN 'priority' THEN 'priority-changed' WHEN 'assign' THEN 'assigned' WHEN 'escalate' THEN 'escalated'
    WHEN 'reply' THEN 'support-reply' ELSE 'internal-note' END,p_action<>'internal_note',
    jsonb_build_object('state',v_ticket.state,'priority',v_ticket.priority,'escalated',v_ticket.escalated));
  RETURN v_ticket.version;
END $$;
REVOKE ALL ON FUNCTION bookslot_support_ticket_admin_action(text,text,uuid,integer,uuid,text,text,text) FROM PUBLIC;
