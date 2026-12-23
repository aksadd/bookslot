-- Staging only. Install in a single transaction on the isolated project after checking
-- the assigned Vercel alias. No persistent scheduler key or customer payload in pg_net.
CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net WITH SCHEMA extensions;
SET LOCAL ROLE bookslot_owner;
CREATE TABLE public.bookslot_mail_ticks (
 token_hash text PRIMARY KEY, issued_at timestamptz NOT NULL DEFAULT now(), used boolean NOT NULL DEFAULT false
);
ALTER TABLE public.bookslot_mail_ticks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.bookslot_mail_ticks FROM PUBLIC;
GRANT SELECT,UPDATE(used) ON public.bookslot_mail_ticks TO bookslot_mail_b001;
CREATE POLICY ticks_read ON public.bookslot_mail_ticks FOR SELECT TO bookslot_mail_b001 USING(true);
CREATE POLICY ticks_use ON public.bookslot_mail_ticks FOR UPDATE TO bookslot_mail_b001 USING(NOT used AND issued_at>now()-interval '18 seconds') WITH CHECK(used);
CREATE TABLE public.bookslot_mail_probes (id text PRIMARY KEY,reference_hash text NOT NULL,created_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE public.bookslot_mail_probes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.bookslot_mail_probes FROM PUBLIC;
GRANT SELECT,INSERT(id,reference_hash) ON public.bookslot_mail_probes TO bookslot_mail_b001;
CREATE POLICY probes_worker ON public.bookslot_mail_probes TO bookslot_mail_b001 USING (true) WITH CHECK (true);
RESET ROLE;
CREATE SCHEMA bookslot_ops;
REVOKE ALL ON SCHEMA bookslot_ops FROM PUBLIC,anon,authenticated;
CREATE FUNCTION bookslot_ops.invoke_mail() RETURNS bigint LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE token text:=gen_random_uuid()::text||gen_random_uuid()::text;
BEGIN
 DELETE FROM public.bookslot_mail_probes WHERE created_at<now()-interval '7 days';
 DELETE FROM public.bookslot_mail_ticks WHERE issued_at<now()-interval '5 minutes';
 INSERT INTO public.bookslot_mail_ticks(token_hash) VALUES(encode(sha256(convert_to(token,'UTF8')),'hex'));
 RETURN net.http_post(url:='https://bookslot-staging-mail.vercel.app/api/mail',body:='{}'::jsonb,
 headers:=jsonb_build_object('Content-Type','application/json','x-bookslot-tick',token),timeout_milliseconds:=18000);
END $$;
REVOKE ALL ON FUNCTION bookslot_ops.invoke_mail() FROM PUBLIC,anon,authenticated;
