CREATE TABLE support_ticket_denied_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id text NOT NULL,
  permission text NOT NULL CHECK(permission='platform.support.operate'),
  operation_id uuid NOT NULL,
  ticket_id uuid,
  action text NOT NULL CHECK(action IN ('state','priority','assign','escalate','reply','internal_note')),
  outcome text NOT NULL DEFAULT 'denied' CHECK(outcome='denied'),
  reason text NOT NULL DEFAULT 'platform support authorization denied' CHECK(length(reason)<=100),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(actor_user_id,operation_id)
);
CREATE INDEX support_ticket_denials_recent ON support_ticket_denied_actions(created_at DESC,id DESC);
ALTER TABLE support_ticket_denied_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE support_ticket_denied_actions FORCE ROW LEVEL SECURITY;
CREATE POLICY support_ticket_denials_owner ON support_ticket_denied_actions FOR ALL
  USING(current_user=(SELECT pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
    WHERE c.oid='public.support_ticket_denied_actions'::regclass))
  WITH CHECK(current_user=(SELECT pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
    WHERE c.oid='public.support_ticket_denied_actions'::regclass));

CREATE FUNCTION bookslot_support_denied_action_v1(
  p_user text,p_session text,p_ticket uuid,p_action text,p_operation uuid
) RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF p_user IS NULL OR p_session IS NULL OR p_operation IS NULL OR p_action IS NULL
    OR p_action NOT IN ('state','priority','assign','escalate','reply','internal_note')
    OR NOT EXISTS(SELECT 1 FROM public.session s WHERE s.id=p_session AND s."userId"=p_user AND s."expiresAt">clock_timestamp()) THEN
    RETURN false;
  END IF;
  INSERT INTO public.support_ticket_denied_actions(actor_user_id,permission,operation_id,ticket_id,action)
    VALUES(p_user,'platform.support.operate',p_operation,p_ticket,p_action) ON CONFLICT(actor_user_id,operation_id) DO NOTHING;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION bookslot_support_denied_action_v1(text,text,uuid,text,uuid) FROM PUBLIC;
