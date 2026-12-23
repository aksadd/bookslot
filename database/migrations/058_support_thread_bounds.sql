CREATE OR REPLACE FUNCTION bookslot_support_ticket_detail_user(p_user text,p_session text,p_org uuid,p_ticket uuid)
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
      'createdAt',m.created_at) ORDER BY m.created_at,m.id),'[]'::jsonb)
      FROM (SELECT * FROM public.support_ticket_messages WHERE ticket_id=p_ticket AND NOT is_internal
        ORDER BY created_at DESC,id DESC LIMIT 200) m),
    'events',(SELECT coalesce(jsonb_agg(jsonb_build_object('event',e.event,'details',e.details,'createdAt',e.created_at)
      ORDER BY e.created_at,e.id),'[]'::jsonb) FROM (SELECT * FROM public.support_ticket_events
      WHERE ticket_id=p_ticket AND public ORDER BY created_at DESC,id DESC LIMIT 200) e));
END $$;

CREATE OR REPLACE FUNCTION bookslot_support_ticket_detail_admin(p_user text,p_session text,p_ticket uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_ticket public.support_tickets%ROWTYPE;
BEGIN
  IF NOT (public.bookslot_platform_admin_authorized(p_user,p_session,'platform.support.read') OR
      public.bookslot_platform_admin_authorized(p_user,p_session,'platform.support.operate')) THEN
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
      ORDER BY m.created_at,m.id),'[]'::jsonb) FROM (SELECT * FROM public.support_ticket_messages
      WHERE ticket_id=p_ticket ORDER BY created_at DESC,id DESC LIMIT 200) m));
END $$;
