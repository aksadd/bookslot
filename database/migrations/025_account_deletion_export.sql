CREATE TABLE account_deletion_requests (
  id uuid PRIMARY KEY,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
  operation_id uuid NOT NULL,
  request_hash text NOT NULL CHECK(request_hash ~ '^[a-f0-9]{64}$'),
  receipt_hash text NOT NULL CHECK(receipt_hash ~ '^[a-f0-9]{64}$'),
  state text NOT NULL DEFAULT 'requested' CHECK(state IN ('requested','queued','completed','cancelled','blocked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz,
  execute_after timestamptz,
  cancelled_at timestamptz,
  completed_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 1000000),
  UNIQUE(user_id,operation_id),
  CHECK(state NOT IN ('queued','completed','blocked') OR (confirmed_at IS NOT NULL AND execute_after IS NOT NULL)),
  CHECK((state='cancelled')=(cancelled_at IS NOT NULL)),
  CHECK((state='completed')=(completed_at IS NOT NULL))
);
CREATE UNIQUE INDEX account_deletion_one_open
  ON account_deletion_requests(user_id) WHERE state IN ('requested','queued');
CREATE INDEX account_deletion_due ON account_deletion_requests(execute_after,id)
  WHERE state='queued';
ALTER TABLE account_deletion_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_deletion_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY account_deletion_self ON account_deletion_requests
  USING(user_id=current_setting('bookslot.user_id',true) AND current_setting('bookslot.job_role',true) IS NULL)
  WITH CHECK(user_id=current_setting('bookslot.user_id',true) AND current_setting('bookslot.job_role',true) IS NULL);
CREATE POLICY account_deletion_receipt_read ON account_deletion_requests FOR SELECT
  USING(receipt_hash=current_setting('bookslot.deletion_receipt_hash',true));
CREATE POLICY account_deletion_receipt_cancel ON account_deletion_requests FOR UPDATE
  USING(receipt_hash=current_setting('bookslot.deletion_receipt_hash',true) AND state IN ('requested','queued'))
  WITH CHECK(state='cancelled' AND receipt_hash=repeat('0',64));
CREATE POLICY account_deletion_worker ON account_deletion_requests
  FOR SELECT USING(bookslot_job_is_worker() AND current_setting('bookslot.job_role',true)='worker');
CREATE POLICY account_deletion_worker_update ON account_deletion_requests
  FOR UPDATE USING(bookslot_job_is_worker() AND current_setting('bookslot.job_role',true)='worker')
  WITH CHECK(bookslot_job_is_worker() AND current_setting('bookslot.job_role',true)='worker');
CREATE POLICY account_deletion_owner ON account_deletion_requests
  USING(current_user=(SELECT tableowner FROM pg_catalog.pg_tables WHERE schemaname='public' AND tablename='account_deletion_requests'))
  WITH CHECK(current_user=(SELECT tableowner FROM pg_catalog.pg_tables WHERE schemaname='public' AND tablename='account_deletion_requests'));

CREATE TABLE account_deletion_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL REFERENCES account_deletion_requests(id) ON DELETE RESTRICT,
  event text NOT NULL CHECK(event IN ('requested','confirmed','cancelled','completed','owner-protected')),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX account_deletion_events_recent ON account_deletion_events(request_id,occurred_at,id);
ALTER TABLE account_deletion_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_deletion_events FORCE ROW LEVEL SECURITY;
CREATE POLICY account_deletion_event_self ON account_deletion_events FOR SELECT
  USING(EXISTS(SELECT 1 FROM account_deletion_requests r WHERE r.id=request_id AND r.user_id=current_setting('bookslot.user_id',true)));
CREATE POLICY account_deletion_event_insert ON account_deletion_events FOR INSERT
  WITH CHECK(EXISTS(SELECT 1 FROM account_deletion_requests r WHERE r.id=request_id AND r.user_id=current_setting('bookslot.user_id',true) AND r.state IN ('requested','queued','cancelled')));
CREATE POLICY account_deletion_event_owner ON account_deletion_events
  USING(current_user=(SELECT tableowner FROM pg_catalog.pg_tables WHERE schemaname='public' AND tablename='account_deletion_events'))
  WITH CHECK(current_user=(SELECT tableowner FROM pg_catalog.pg_tables WHERE schemaname='public' AND tablename='account_deletion_events'));

CREATE TABLE account_export_grants (
  token_hash text PRIMARY KEY CHECK(token_hash ~ '^[a-f0-9]{64}$'),
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  session_id text NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CHECK(expires_at>created_at AND expires_at<=created_at+interval '15 minutes')
);
CREATE INDEX account_export_active ON account_export_grants(user_id,session_id,expires_at) WHERE revoked_at IS NULL;
ALTER TABLE account_export_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_export_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY account_export_self ON account_export_grants
  USING(user_id=current_setting('bookslot.user_id',true))
  WITH CHECK(user_id=current_setting('bookslot.user_id',true));

CREATE POLICY workspace_invitation_account_deletion_owner ON public.workspace_invitations
  USING(current_user=(SELECT tableowner FROM pg_catalog.pg_tables WHERE schemaname='public' AND tablename='workspace_invitations'))
  WITH CHECK(current_user=(SELECT tableowner FROM pg_catalog.pg_tables WHERE schemaname='public' AND tablename='workspace_invitations'));
CREATE POLICY workspace_owner_transfer_account_deletion_owner ON public.workspace_owner_transfers
  USING(current_user=(SELECT tableowner FROM pg_catalog.pg_tables WHERE schemaname='public' AND tablename='workspace_owner_transfers'))
  WITH CHECK(current_user=(SELECT tableowner FROM pg_catalog.pg_tables WHERE schemaname='public' AND tablename='workspace_owner_transfers'));

CREATE FUNCTION bookslot_finalize_account_deletion(p_request_id uuid, at_time timestamptz)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public
AS $$
DECLARE r public.account_deletion_requests%ROWTYPE; old_email text; worker boolean;
BEGIN
  SELECT EXISTS(
    SELECT 1 FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles g ON g.oid=m.roleid
    JOIN pg_catalog.pg_roles a ON a.oid=m.member
    WHERE a.rolname=session_user AND g.rolname='bookslot_job_worker'
  ) INTO worker;
  IF NOT worker OR current_setting('bookslot.job_role',true)<>'worker' THEN
    RAISE EXCEPTION 'Restricted account deletion worker required' USING ERRCODE='42501';
  END IF;
  SELECT * INTO r FROM public.account_deletion_requests WHERE id=p_request_id FOR UPDATE;
  IF NOT FOUND OR r.state<>'queued' OR r.execute_after>at_time THEN RETURN 'absent'; END IF;
  PERFORM 1 FROM public."user" WHERE id=r.user_id FOR UPDATE;
  IF EXISTS(SELECT 1 FROM public.memberships WHERE user_id=r.user_id AND active AND role='owner') THEN
    UPDATE public.account_deletion_requests SET state='blocked',receipt_hash=repeat('0',64),attempts=attempts+1 WHERE id=r.id;
    INSERT INTO public.account_deletion_events(request_id,event,occurred_at) VALUES(r.id,'owner-protected',at_time);
    RETURN 'blocked';
  END IF;
  SELECT email INTO old_email FROM public."user" WHERE id=r.user_id;
  UPDATE public.platform_admin_grants SET revoked_at=coalesce(revoked_at,at_time) WHERE user_id=r.user_id;
  DELETE FROM public.session WHERE "userId"=r.user_id;
  DELETE FROM public.account WHERE "userId"=r.user_id;
  DELETE FROM public."twoFactor" WHERE "userId"=r.user_id;
  DELETE FROM public.verification WHERE identifier IN (old_email,r.user_id);
  UPDATE public.workspace_invitations SET created_by=NULL WHERE created_by=r.user_id;
  UPDATE public.workspace_invitations SET accepted_by=NULL WHERE accepted_by=r.user_id;
  UPDATE public.workspace_owner_transfers SET state='revoked',decided_at=at_time,accepted_by=NULL
    WHERE state='pending' AND from_user=r.user_id;
  DELETE FROM public.memberships WHERE user_id=r.user_id;
  UPDATE public."user" SET name='Deleted account',email='deleted+'||replace(r.user_id,'-','')||'@deleted.invalid',
    "emailVerified"=false,image=NULL,"updatedAt"=at_time WHERE id=r.user_id;
  UPDATE public.account_deletion_requests SET state='completed',receipt_hash=repeat('0',64),completed_at=at_time,attempts=attempts+1 WHERE id=r.id;
  INSERT INTO public.account_deletion_events(request_id,event,occurred_at) VALUES(r.id,'completed',at_time);
  RETURN 'completed';
END;
$$;
REVOKE ALL ON FUNCTION bookslot_finalize_account_deletion(uuid,timestamptz) FROM PUBLIC;

CREATE FUNCTION bookslot_prevent_deleted_account_session() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM public.account_deletion_requests r WHERE r.user_id=NEW."userId" AND r.state='queued') THEN
    RAISE EXCEPTION 'Account deletion is pending' USING ERRCODE='23514',CONSTRAINT='account_deletion_pending';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION bookslot_prevent_deleted_account_session() FROM PUBLIC;
CREATE TRIGGER prevent_deleted_account_session BEFORE INSERT ON public.session
  FOR EACH ROW EXECUTE FUNCTION bookslot_prevent_deleted_account_session();
