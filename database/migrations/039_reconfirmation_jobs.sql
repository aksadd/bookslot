-- Durable, versioned reconfirmation reminders and deadline decisions.
-- Workers can only use narrowly scoped functions; customer and appointment rows stay private.

ALTER TABLE appointments
  ADD COLUMN reconfirmation_policy_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(reconfirmation_policy_snapshot)='object'),
  ADD COLUMN reconfirmation_reminder_sent_at timestamptz,
  ADD COLUMN reconfirmation_deadline_processed_at timestamptz;

ALTER TABLE customer_management_links ALTER COLUMN created_by_user_id DROP NOT NULL;
ALTER TABLE customer_management_links DROP CONSTRAINT customer_management_links_actions_check;
ALTER TABLE customer_management_links ADD CONSTRAINT customer_management_links_actions_check CHECK (
  actions IN (
    '["cancel"]'::jsonb,
    '["reschedule"]'::jsonb,
    '["cancel", "reschedule"]'::jsonb,
    '["reconfirm"]'::jsonb
  )
);
ALTER TABLE customer_management_links
  ADD COLUMN source_event_id uuid,
  ADD COLUMN capability_key_id text CHECK(capability_key_id IS NULL OR capability_key_id ~ '^[A-Za-z0-9_-]{1,64}$');
CREATE UNIQUE INDEX customer_management_automatic_reconfirmation_event
  ON customer_management_links(organization_id,source_event_id) WHERE source_event_id IS NOT NULL;
CREATE INDEX appointments_reconfirmation_deadline
  ON appointments(organization_id,starts_at) WHERE reconfirmation_reminder_sent_at IS NOT NULL
    AND reconfirmation_deadline_processed_at IS NULL;

CREATE FUNCTION bookslot_reconfirmation_worker_session() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT bookslot_slot_rescue_worker_session()
$$;

CREATE FUNCTION bookslot_reconfirmation_schedule(
  p_organization_id uuid,p_event_id uuid,p_appointment_id uuid,p_version integer,p_kind text
) RETURNS TABLE(due_at timestamptz,expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_appointment appointments%ROWTYPE; v_hours integer; v_minutes integer;
BEGIN
  IF NOT bookslot_reconfirmation_worker_session()
    OR current_setting('bookslot.organization_id',true) IS DISTINCT FROM p_organization_id::text THEN
    RAISE EXCEPTION 'worker operation unavailable' USING ERRCODE='42501';
  END IF;
  IF p_kind NOT IN ('reminder','deadline') OR p_version IS NULL OR p_version<1
    OR NOT EXISTS(SELECT 1 FROM outbox ob WHERE ob.organization_id=p_organization_id AND ob.id=p_event_id
      AND ob.aggregate_id=p_appointment_id AND ob.kind='appointment.reconfirmation.'||p_kind||'.v'||p_version
      AND (ob.payload->>'version')::integer=p_version) THEN RETURN; END IF;
  SELECT * INTO v_appointment FROM appointments a WHERE a.organization_id=p_organization_id AND a.id=p_appointment_id;
  IF NOT FOUND THEN RETURN; END IF;
  IF p_kind='reminder' THEN
    IF (v_appointment.reconfirmation_policy_snapshot->>'reminderHours') !~ '^[0-9]{1,3}$' THEN RETURN; END IF;
    v_hours:=(v_appointment.reconfirmation_policy_snapshot->>'reminderHours')::integer;
    due_at:=v_appointment.starts_at-make_interval(hours=>v_hours);
  ELSE
    IF (v_appointment.reconfirmation_policy_snapshot->>'deadlineHours') !~ '^[0-9]{1,3}$'
      OR (v_appointment.reconfirmation_policy_snapshot->>'graceMinutes') !~ '^[0-9]{1,4}$' THEN RETURN; END IF;
    v_hours:=(v_appointment.reconfirmation_policy_snapshot->>'deadlineHours')::integer;
    v_minutes:=(v_appointment.reconfirmation_policy_snapshot->>'graceMinutes')::integer;
    due_at:=v_appointment.starts_at-make_interval(hours=>v_hours)+make_interval(mins=>v_minutes);
  END IF;
  expires_at:=due_at+interval '7 days';
  RETURN NEXT;
END
$$;

CREATE FUNCTION bookslot_reconfirmation_valid(
  p_organization_id uuid,p_event_id uuid,p_appointment_id uuid,p_version integer,p_kind text,p_now timestamptz
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_appointment appointments%ROWTYPE; v_due timestamptz;
BEGIN
  IF NOT bookslot_reconfirmation_worker_session()
    OR current_setting('bookslot.organization_id',true) IS DISTINCT FROM p_organization_id::text THEN
    RAISE EXCEPTION 'worker operation unavailable' USING ERRCODE='42501';
  END IF;
  IF p_now IS NULL OR p_kind NOT IN ('reminder','deadline') OR NOT EXISTS(
    SELECT 1 FROM outbox ob WHERE ob.organization_id=p_organization_id AND ob.id=p_event_id
      AND ob.aggregate_id=p_appointment_id AND ob.kind='appointment.reconfirmation.'||p_kind||'.v'||p_version
      AND (ob.payload->>'version')::integer=p_version
  ) THEN RETURN false; END IF;
  SELECT * INTO v_appointment FROM appointments a WHERE a.organization_id=p_organization_id AND a.id=p_appointment_id;
  IF NOT FOUND OR v_appointment.version<>p_version OR v_appointment.reconfirmed_at IS NOT NULL THEN RETURN false; END IF;
  IF p_kind='reminder' THEN
    v_due:=v_appointment.starts_at-make_interval(hours=>(v_appointment.reconfirmation_policy_snapshot->>'reminderHours')::integer);
    RETURN v_appointment.status='Confirmed' AND v_appointment.reconfirmation_reminder_sent_at IS NULL
      AND p_now>=v_due AND p_now<v_appointment.starts_at;
  END IF;
  v_due:=v_appointment.starts_at-make_interval(hours=>(v_appointment.reconfirmation_policy_snapshot->>'deadlineHours')::integer)
    +make_interval(mins=>(v_appointment.reconfirmation_policy_snapshot->>'graceMinutes')::integer);
  RETURN v_appointment.status='Awaiting reconfirmation' AND v_appointment.reconfirmation_reminder_sent_at IS NOT NULL
    AND v_appointment.reconfirmation_deadline_processed_at IS NULL AND p_now>=v_due;
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
  RETURN false;
END
$$;

CREATE FUNCTION bookslot_reconfirmation_key_for_event(p_organization_id uuid,p_event_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_key_id text;
BEGIN
  IF NOT bookslot_reconfirmation_worker_session()
    OR current_setting('bookslot.organization_id',true) IS DISTINCT FROM p_organization_id::text THEN
    RAISE EXCEPTION 'worker operation unavailable' USING ERRCODE='42501';
  END IF;
  SELECT l.capability_key_id INTO v_key_id FROM customer_management_links l
    WHERE l.organization_id=p_organization_id AND l.source_event_id=p_event_id;
  RETURN v_key_id;
END
$$;

CREATE FUNCTION bookslot_reconfirmation_prepare_reminder(
  p_organization_id uuid,p_event_id uuid,p_appointment_id uuid,p_version integer,
  p_token_hash text,p_key_id text,p_now timestamptz
) RETURNS TABLE(result_state text,customer_email text,customer_name text,appointment_id uuid,
  appointment_version integer,service_name text,staff_name text,local_date date,local_time time,timezone text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_appointment appointments%ROWTYPE; v_link_id uuid; v_actual_hash text; v_actual_key text;
BEGIN
  IF NOT bookslot_reconfirmation_worker_session()
    OR current_setting('bookslot.organization_id',true) IS DISTINCT FROM p_organization_id::text
    OR p_token_hash IS NULL OR p_token_hash !~ '^[a-f0-9]{64}$'
    OR p_key_id IS NULL OR p_key_id !~ '^[A-Za-z0-9_-]{1,64}$' OR p_now IS NULL THEN
    RAISE EXCEPTION 'worker operation unavailable' USING ERRCODE='42501';
  END IF;
  PERFORM 1 FROM organizations o WHERE o.id=p_organization_id FOR UPDATE;
  SELECT * INTO v_appointment FROM appointments a WHERE a.organization_id=p_organization_id AND a.id=p_appointment_id FOR UPDATE;
  IF NOT FOUND OR v_appointment.version<>p_version OR v_appointment.status<>'Confirmed'
    OR v_appointment.reconfirmed_at IS NOT NULL OR v_appointment.reconfirmation_reminder_sent_at IS NOT NULL
    OR NOT EXISTS(SELECT 1 FROM outbox ob WHERE ob.organization_id=p_organization_id AND ob.id=p_event_id
      AND ob.aggregate_id=p_appointment_id AND ob.kind='appointment.reconfirmation.reminder.v'||p_version
      AND (ob.payload->>'version')::integer=p_version) THEN
    RETURN QUERY SELECT 'obsolete',NULL::text,NULL::text,NULL::uuid,NULL::integer,NULL::text,NULL::text,NULL::date,NULL::time,NULL::text;
    RETURN;
  END IF;
  INSERT INTO customer_management_links(organization_id,id,appointment_id,token_digest,appointment_version,actions,
    created_by_user_id,created_at,expires_at,source_event_id,capability_key_id)
  VALUES(p_organization_id,gen_random_uuid(),p_appointment_id,p_token_hash,p_version+1,'["reconfirm"]',NULL,p_now,
    v_appointment.starts_at,p_event_id,p_key_id)
  ON CONFLICT(organization_id,source_event_id) WHERE source_event_id IS NOT NULL DO NOTHING;
  SELECT l.id,l.token_digest,l.capability_key_id INTO v_link_id,v_actual_hash,v_actual_key FROM customer_management_links l
    WHERE l.organization_id=p_organization_id AND l.source_event_id=p_event_id;
  IF p_token_hash IS DISTINCT FROM v_actual_hash OR p_key_id IS DISTINCT FROM v_actual_key THEN
    RAISE EXCEPTION 'reconfirmation capability mismatch' USING ERRCODE='23514';
  END IF;
  RETURN QUERY SELECT 'ready',v_appointment.customer_email,v_appointment.customer_name,v_appointment.id,v_appointment.version+1,
    coalesce(v_appointment.service_snapshot->>'name',s.name),st.name,v_appointment.local_date,v_appointment.local_time::time,v_appointment.timezone
    FROM services s JOIN staff st ON st.organization_id=s.organization_id
    WHERE s.organization_id=p_organization_id AND s.id=v_appointment.service_id AND st.id=v_appointment.staff_id;
END
$$;

CREATE FUNCTION bookslot_reconfirmation_reminder_sent(
  p_organization_id uuid,p_event_id uuid,p_appointment_id uuid,p_version integer,p_now timestamptz
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_appointment appointments%ROWTYPE; v_next integer;
BEGIN
  IF NOT bookslot_reconfirmation_worker_session()
    OR current_setting('bookslot.organization_id',true) IS DISTINCT FROM p_organization_id::text OR p_now IS NULL THEN
    RAISE EXCEPTION 'worker operation unavailable' USING ERRCODE='42501';
  END IF;
  PERFORM 1 FROM organizations o WHERE o.id=p_organization_id FOR UPDATE;
  SELECT * INTO v_appointment FROM appointments a WHERE a.organization_id=p_organization_id AND a.id=p_appointment_id FOR UPDATE;
  IF NOT FOUND OR v_appointment.version<>p_version OR v_appointment.status<>'Confirmed'
    OR v_appointment.reconfirmed_at IS NOT NULL OR v_appointment.reconfirmation_reminder_sent_at IS NOT NULL
    OR NOT EXISTS(SELECT 1 FROM outbox ob WHERE ob.organization_id=p_organization_id AND ob.id=p_event_id
      AND ob.aggregate_id=p_appointment_id AND ob.kind='appointment.reconfirmation.reminder.v'||p_version
      AND (ob.payload->>'version')::integer=p_version)
    OR NOT EXISTS(SELECT 1 FROM customer_management_links l WHERE l.organization_id=p_organization_id
      AND l.source_event_id=p_event_id AND l.appointment_version=p_version+1 AND l.revoked_at IS NULL) THEN RETURN false; END IF;
  v_next:=p_version+1;
  UPDATE appointments SET status='Awaiting reconfirmation',version=v_next,reconfirmation_reminder_sent_at=p_now
    WHERE organization_id=p_organization_id AND id=p_appointment_id;
  INSERT INTO appointment_history(id,organization_id,appointment_id,actor,action,metadata)
    VALUES(gen_random_uuid(),p_organization_id,p_appointment_id,'system','appointment.reconfirmation-requested',
      jsonb_build_object('version',v_next,'eventId',p_event_id));
  INSERT INTO workspace_events(id,organization_id,actor_user_id,action)
    VALUES(gen_random_uuid(),p_organization_id,NULL,'appointment.reconfirmation-requested');
  INSERT INTO outbox(id,organization_id,kind,aggregate_id,payload)
    VALUES(gen_random_uuid(),p_organization_id,'appointment.reconfirmation.deadline.v'||v_next,p_appointment_id,
      jsonb_build_object('version',v_next,'operationId',p_event_id));
  UPDATE organizations SET version=version+1 WHERE id=p_organization_id;
  RETURN true;
END
$$;

CREATE FUNCTION bookslot_reconfirmation_deadline(
  p_organization_id uuid,p_event_id uuid,p_appointment_id uuid,p_version integer,p_now timestamptz
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_appointment appointments%ROWTYPE; v_release boolean;
BEGIN
  IF NOT bookslot_reconfirmation_worker_session()
    OR current_setting('bookslot.organization_id',true) IS DISTINCT FROM p_organization_id::text OR p_now IS NULL THEN
    RAISE EXCEPTION 'worker operation unavailable' USING ERRCODE='42501';
  END IF;
  PERFORM 1 FROM organizations o WHERE o.id=p_organization_id FOR UPDATE;
  SELECT * INTO v_appointment FROM appointments a WHERE a.organization_id=p_organization_id AND a.id=p_appointment_id FOR UPDATE;
  IF NOT FOUND OR v_appointment.version<>p_version OR v_appointment.status<>'Awaiting reconfirmation'
    OR v_appointment.reconfirmed_at IS NOT NULL OR v_appointment.reconfirmation_reminder_sent_at IS NULL
    OR v_appointment.reconfirmation_deadline_processed_at IS NOT NULL
    OR NOT EXISTS(SELECT 1 FROM outbox ob WHERE ob.organization_id=p_organization_id AND ob.id=p_event_id
      AND ob.aggregate_id=p_appointment_id AND ob.kind='appointment.reconfirmation.deadline.v'||p_version
      AND (ob.payload->>'version')::integer=p_version)
    OR p_now<v_appointment.starts_at-make_interval(hours=>(v_appointment.reconfirmation_policy_snapshot->>'deadlineHours')::integer)
      +make_interval(mins=>(v_appointment.reconfirmation_policy_snapshot->>'graceMinutes')::integer) THEN RETURN 'obsolete'; END IF;
  v_release:=v_appointment.reconfirmation_policy_snapshot->>'autoRelease'='true'
    AND v_appointment.reconfirmation_policy_snapshot->>'manualReview'='false';
  UPDATE appointments SET reconfirmation_deadline_processed_at=p_now,
    status=CASE WHEN v_release THEN 'Cancelled' ELSE status END,
    version=version+CASE WHEN v_release THEN 1 ELSE 0 END
    WHERE organization_id=p_organization_id AND id=p_appointment_id;
  INSERT INTO appointment_history(id,organization_id,appointment_id,actor,action,metadata)
    VALUES(gen_random_uuid(),p_organization_id,p_appointment_id,'system',
      CASE WHEN v_release THEN 'appointment.reconfirmation-auto-released' ELSE 'appointment.reconfirmation-deadline' END,
      jsonb_build_object('version',p_version,'released',v_release));
  INSERT INTO workspace_events(id,organization_id,actor_user_id,action)
    VALUES(gen_random_uuid(),p_organization_id,NULL,
      CASE WHEN v_release THEN 'appointment.reconfirmation-auto-released' ELSE 'appointment.reconfirmation-deadline' END);
  IF v_release THEN
    INSERT INTO outbox(id,organization_id,kind,aggregate_id,payload)
      VALUES(gen_random_uuid(),p_organization_id,'slot-rescue.release',p_appointment_id,
        jsonb_build_object('version',p_version+1,'operationId',p_event_id));
  END IF;
  UPDATE organizations SET version=version+1 WHERE id=p_organization_id;
  RETURN CASE WHEN v_release THEN 'released' ELSE 'review' END;
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
  RETURN 'obsolete';
END
$$;

REVOKE ALL ON FUNCTION bookslot_reconfirmation_worker_session() FROM PUBLIC;
REVOKE ALL ON FUNCTION bookslot_reconfirmation_schedule(uuid,uuid,uuid,integer,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION bookslot_reconfirmation_valid(uuid,uuid,uuid,integer,text,timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION bookslot_reconfirmation_key_for_event(uuid,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION bookslot_reconfirmation_prepare_reminder(uuid,uuid,uuid,integer,text,text,timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION bookslot_reconfirmation_reminder_sent(uuid,uuid,uuid,integer,timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION bookslot_reconfirmation_deadline(uuid,uuid,uuid,integer,timestamptz) FROM PUBLIC;
