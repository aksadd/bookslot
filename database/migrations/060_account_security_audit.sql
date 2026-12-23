-- Account audit is append-only, minimized and independent of workspace membership.
-- User IDs deliberately have no FK so evidence survives account deletion.
CREATE TABLE account_audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  action text NOT NULL CHECK(action IN (
    'account.created',
    'account.credential.created',
    'account.password.changed',
    'account.profile.name.changed',
    'account.mfa.state.changed',
    'account.mfa.factor.created',
    'account.mfa.factor.verified',
    'account.mfa.factor.removed',
    'account.mfa.recovery_codes.rotated',
    'account.session.created',
    'account.session.revoked',
    'account.preferences.changed',
    'account.preferences.deleted',
    'account.deletion.requested',
    'account.deletion.confirmed',
    'account.deletion.cancelled',
    'account.deletion.completed',
    'account.deletion.owner-protected'
  )),
  summary jsonb NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(summary)='object'),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK(summary - ARRAY[
    'enabled','verified','nameChanged','locale','theme',
    'appointmentReminders','securityAlerts','marketingEmail'
  ]::text[]='{}'::jsonb)
);
CREATE INDEX account_audit_user_timeline ON account_audit_events(user_id,occurred_at DESC,id DESC);
ALTER TABLE account_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY account_audit_owner_insert ON account_audit_events FOR INSERT
  WITH CHECK(current_user=(SELECT tableowner FROM pg_catalog.pg_tables
    WHERE schemaname='public' AND tablename='account_audit_events'));
CREATE POLICY account_audit_owner_select ON account_audit_events FOR SELECT
  USING(current_user=(SELECT tableowner FROM pg_catalog.pg_tables
    WHERE schemaname='public' AND tablename='account_audit_events'));
REVOKE ALL ON account_audit_events FROM PUBLIC;

CREATE FUNCTION bookslot_account_audit_append_v1(p_user_id text,p_action text,p_summary jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF p_user_id IS NULL OR length(p_user_id)=0 OR length(p_user_id)>200 THEN RETURN; END IF;
  INSERT INTO public.account_audit_events(user_id,action,summary)
    VALUES(p_user_id,p_action,COALESCE(p_summary,'{}'::jsonb));
END;
$$;
REVOKE ALL ON FUNCTION bookslot_account_audit_append_v1(text,text,jsonb) FROM PUBLIC;

CREATE FUNCTION bookslot_account_user_audit_trigger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    PERFORM public.bookslot_account_audit_append_v1(NEW.id,'account.created','{}'::jsonb);
    RETURN NEW;
  END IF;
  IF OLD.name IS DISTINCT FROM NEW.name THEN
    PERFORM public.bookslot_account_audit_append_v1(NEW.id,'account.profile.name.changed','{"nameChanged":true}'::jsonb);
  END IF;
  IF OLD."twoFactorEnabled" IS DISTINCT FROM NEW."twoFactorEnabled" THEN
    PERFORM public.bookslot_account_audit_append_v1(
      NEW.id,'account.mfa.state.changed',jsonb_build_object('enabled',NEW."twoFactorEnabled")
    );
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION bookslot_account_user_audit_trigger() FROM PUBLIC;
CREATE TRIGGER account_user_audit_insert AFTER INSERT ON public."user"
  FOR EACH ROW EXECUTE FUNCTION bookslot_account_user_audit_trigger();
CREATE TRIGGER account_user_audit_update AFTER UPDATE OF name,"twoFactorEnabled" ON public."user"
  FOR EACH ROW EXECUTE FUNCTION bookslot_account_user_audit_trigger();

CREATE FUNCTION bookslot_account_credential_audit_trigger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF NEW."providerId"='credential' AND NEW.password IS NOT NULL THEN
    IF TG_OP='INSERT' THEN
      PERFORM public.bookslot_account_audit_append_v1(NEW."userId",'account.credential.created','{}'::jsonb);
    ELSIF OLD.password IS DISTINCT FROM NEW.password THEN
      PERFORM public.bookslot_account_audit_append_v1(NEW."userId",'account.password.changed','{}'::jsonb);
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION bookslot_account_credential_audit_trigger() FROM PUBLIC;
CREATE TRIGGER account_credential_audit_insert AFTER INSERT ON public.account
  FOR EACH ROW EXECUTE FUNCTION bookslot_account_credential_audit_trigger();
CREATE TRIGGER account_credential_audit_update AFTER UPDATE OF password ON public.account
  FOR EACH ROW EXECUTE FUNCTION bookslot_account_credential_audit_trigger();

CREATE FUNCTION bookslot_account_session_audit_trigger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    PERFORM public.bookslot_account_audit_append_v1(NEW."userId",'account.session.created','{}'::jsonb);
    RETURN NEW;
  END IF;
  PERFORM public.bookslot_account_audit_append_v1(OLD."userId",'account.session.revoked','{}'::jsonb);
  RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION bookslot_account_session_audit_trigger() FROM PUBLIC;
CREATE TRIGGER account_session_audit_insert AFTER INSERT ON public.session
  FOR EACH ROW EXECUTE FUNCTION bookslot_account_session_audit_trigger();
CREATE TRIGGER account_session_audit_delete AFTER DELETE ON public.session
  FOR EACH ROW EXECUTE FUNCTION bookslot_account_session_audit_trigger();

CREATE FUNCTION bookslot_account_two_factor_audit_trigger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    PERFORM public.bookslot_account_audit_append_v1(
      NEW."userId",'account.mfa.factor.created',jsonb_build_object('verified',NEW.verified)
    );
    RETURN NEW;
  ELSIF TG_OP='DELETE' THEN
    PERFORM public.bookslot_account_audit_append_v1(OLD."userId",'account.mfa.factor.removed','{}'::jsonb);
    RETURN OLD;
  END IF;
  IF OLD.verified IS DISTINCT FROM NEW.verified AND NEW.verified IS TRUE THEN
    PERFORM public.bookslot_account_audit_append_v1(NEW."userId",'account.mfa.factor.verified','{"verified":true}'::jsonb);
  END IF;
  IF OLD."backupCodes" IS DISTINCT FROM NEW."backupCodes" THEN
    PERFORM public.bookslot_account_audit_append_v1(NEW."userId",'account.mfa.recovery_codes.rotated','{}'::jsonb);
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION bookslot_account_two_factor_audit_trigger() FROM PUBLIC;
CREATE TRIGGER account_two_factor_audit_insert AFTER INSERT ON public."twoFactor"
  FOR EACH ROW EXECUTE FUNCTION bookslot_account_two_factor_audit_trigger();
CREATE TRIGGER account_two_factor_audit_update AFTER UPDATE OF verified,"backupCodes" ON public."twoFactor"
  FOR EACH ROW EXECUTE FUNCTION bookslot_account_two_factor_audit_trigger();
CREATE TRIGGER account_two_factor_audit_delete AFTER DELETE ON public."twoFactor"
  FOR EACH ROW EXECUTE FUNCTION bookslot_account_two_factor_audit_trigger();

CREATE FUNCTION bookslot_account_preferences_audit_trigger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE p jsonb;
BEGIN
  IF TG_OP='DELETE' THEN
    PERFORM public.bookslot_account_audit_append_v1(OLD.user_id,'account.preferences.deleted','{}'::jsonb);
    RETURN OLD;
  END IF;
  p:=jsonb_build_object(
    'locale',NEW.locale,'theme',NEW.theme,
    'appointmentReminders',NEW.notifications->'appointmentReminders',
    'securityAlerts',NEW.notifications->'securityAlerts',
    'marketingEmail',NEW.notifications->'marketingEmail'
  );
  PERFORM public.bookslot_account_audit_append_v1(NEW.user_id,'account.preferences.changed',p);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION bookslot_account_preferences_audit_trigger() FROM PUBLIC;
CREATE TRIGGER account_preferences_audit_insert AFTER INSERT ON public.account_preferences
  FOR EACH ROW EXECUTE FUNCTION bookslot_account_preferences_audit_trigger();
CREATE TRIGGER account_preferences_audit_update AFTER UPDATE ON public.account_preferences
  FOR EACH ROW EXECUTE FUNCTION bookslot_account_preferences_audit_trigger();
CREATE TRIGGER account_preferences_audit_delete AFTER DELETE ON public.account_preferences
  FOR EACH ROW EXECUTE FUNCTION bookslot_account_preferences_audit_trigger();

CREATE FUNCTION bookslot_account_deletion_audit_trigger() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_user text;
BEGIN
  SELECT r.user_id INTO v_user FROM public.account_deletion_requests r WHERE r.id=NEW.request_id;
  IF v_user IS NOT NULL THEN
    PERFORM public.bookslot_account_audit_append_v1(v_user,'account.deletion.'||NEW.event,'{}'::jsonb);
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION bookslot_account_deletion_audit_trigger() FROM PUBLIC;
CREATE TRIGGER account_deletion_event_audit AFTER INSERT ON public.account_deletion_events
  FOR EACH ROW EXECUTE FUNCTION bookslot_account_deletion_audit_trigger();

CREATE FUNCTION bookslot_account_audit_page_v1(
  p_user_id text,p_limit integer,p_after_at timestamptz DEFAULT NULL,p_after_id uuid DEFAULT NULL
) RETURNS TABLE(id uuid,action text,summary jsonb,occurred_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
  IF p_user_id IS DISTINCT FROM current_setting('bookslot.user_id',true)
    OR p_limit NOT BETWEEN 1 AND 101
    OR ((p_after_at IS NULL)<>(p_after_id IS NULL)) THEN
    RAISE EXCEPTION 'account audit read denied' USING ERRCODE='42501';
  END IF;
  RETURN QUERY SELECT e.id,e.action,e.summary,e.occurred_at
    FROM public.account_audit_events e WHERE e.user_id=p_user_id
      AND (p_after_at IS NULL OR (e.occurred_at,e.id)<(p_after_at,p_after_id))
    ORDER BY e.occurred_at DESC,e.id DESC LIMIT p_limit;
END;
$$;
REVOKE ALL ON FUNCTION bookslot_account_audit_page_v1(text,integer,timestamptz,uuid) FROM PUBLIC;
