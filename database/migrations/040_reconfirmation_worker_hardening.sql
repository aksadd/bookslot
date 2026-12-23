-- Keep reconfirmation provider data bounded and never release after an appointment has started.

CREATE FUNCTION bookslot_reconfirmation_prepare_reminder_v2(
  p_organization_id uuid,p_event_id uuid,p_appointment_id uuid,p_version integer,
  p_token_hash text,p_key_id text,p_now timestamptz
) RETURNS TABLE(result_state text,customer_email text,customer_name text,appointment_id uuid,
  appointment_version integer,service_name text,staff_name text,local_date date,local_time time,timezone text,channels jsonb)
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
    RETURN QUERY SELECT 'obsolete',NULL::text,NULL::text,NULL::uuid,NULL::integer,NULL::text,NULL::text,NULL::date,NULL::time,NULL::text,NULL::jsonb;
    RETURN;
  END IF;
  IF jsonb_typeof(v_appointment.reconfirmation_policy_snapshot->'channels') IS DISTINCT FROM 'array'
    OR jsonb_array_length(v_appointment.reconfirmation_policy_snapshot->'channels')=0 THEN
    RETURN QUERY SELECT 'obsolete',NULL::text,NULL::text,NULL::uuid,NULL::integer,NULL::text,NULL::text,NULL::date,NULL::time,NULL::text,NULL::jsonb;
    RETURN;
  END IF;
  INSERT INTO customer_management_links(organization_id,id,appointment_id,token_digest,appointment_version,actions,
    created_by_user_id,created_at,expires_at,source_event_id,capability_key_id)
  VALUES(p_organization_id,gen_random_uuid(),p_appointment_id,p_token_hash,p_version+1,'["reconfirm"]',NULL,p_now,
    v_appointment.starts_at,p_event_id,p_key_id)
  ON CONFLICT(organization_id,source_event_id) WHERE source_event_id IS NOT NULL DO NOTHING;
  SELECT l.id,l.token_digest,l.capability_key_id INTO v_link_id,v_actual_hash,v_actual_key
    FROM customer_management_links l WHERE l.organization_id=p_organization_id AND l.source_event_id=p_event_id;
  IF p_token_hash IS DISTINCT FROM v_actual_hash OR p_key_id IS DISTINCT FROM v_actual_key THEN
    RAISE EXCEPTION 'reconfirmation capability mismatch' USING ERRCODE='23514';
  END IF;
  RETURN QUERY SELECT 'ready',v_appointment.customer_email,v_appointment.customer_name,v_appointment.id,v_appointment.version+1,
    coalesce(v_appointment.service_snapshot->>'name',s.name),st.name,v_appointment.local_date,v_appointment.local_time::time,
    v_appointment.timezone,v_appointment.reconfirmation_policy_snapshot->'channels'
    FROM services s JOIN staff st ON st.organization_id=s.organization_id
    WHERE s.organization_id=p_organization_id AND s.id=v_appointment.service_id AND st.id=v_appointment.staff_id;
END
$$;
REVOKE ALL ON FUNCTION bookslot_reconfirmation_prepare_reminder_v2(uuid,uuid,uuid,integer,text,text,timestamptz) FROM PUBLIC;

CREATE OR REPLACE FUNCTION bookslot_reconfirmation_valid(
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
    AND v_appointment.reconfirmation_deadline_processed_at IS NULL AND p_now>=v_due AND p_now<v_appointment.starts_at;
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
  RETURN false;
END
$$;

CREATE OR REPLACE FUNCTION bookslot_reconfirmation_deadline(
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
    OR v_appointment.reconfirmation_deadline_processed_at IS NOT NULL OR p_now>=v_appointment.starts_at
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

REVOKE ALL ON FUNCTION bookslot_reconfirmation_valid(uuid,uuid,uuid,integer,text,timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION bookslot_reconfirmation_deadline(uuid,uuid,uuid,integer,timestamptz) FROM PUBLIC;
