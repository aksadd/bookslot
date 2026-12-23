-- Durable, tenant-scoped Slot Rescue issue and expiry workers.
-- The worker never receives broad access to appointments, waitlists, or customers.

CREATE OR REPLACE FUNCTION bookslot_slot_rescue_worker_session() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT EXISTS(
    SELECT 1 FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles g ON g.oid=m.roleid
    JOIN pg_catalog.pg_roles a ON a.oid=m.member
    WHERE a.rolname=session_user AND g.rolname='bookslot_job_worker'
  ) AND current_setting('bookslot.job_role',true)='worker'
$$;

ALTER TABLE waitlist_offers ADD COLUMN capability_key_id text
  CHECK(capability_key_id IS NULL OR capability_key_id ~ '^[A-Za-z0-9_-]{1,64}$');

CREATE FUNCTION bookslot_slot_rescue_issue(
  p_organization_id uuid,
  p_event_id uuid,
  p_appointment_id uuid,
  p_version integer,
  p_token_hash text,
  p_key_id text,
  p_now timestamptz
) RETURNS TABLE(
  result_state text,
  offer_id uuid,
  expires_at timestamptz,
  customer_email text,
  customer_name text,
  slot_date date,
  slot_time time,
  slot_timezone text,
  service_name text,
  staff_name text,
  capability_key_id text
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE
  v_preferences jsonb;
  v_published boolean;
  v_status text;
  v_appointment_version integer;
  v_starts_at timestamptz;
  v_busy_until timestamptz;
  v_staff_id uuid;
  v_service_id uuid;
  v_entry record;
  v_offer record;
  v_expiry timestamptz;
  v_minutes integer;
  v_offer_id uuid;
  v_operation_id uuid;
BEGIN
  IF NOT bookslot_slot_rescue_worker_session()
    OR current_setting('bookslot.organization_id',true) IS DISTINCT FROM p_organization_id::text
    OR p_event_id IS NULL OR p_appointment_id IS NULL OR p_version IS NULL OR p_version < 1
    OR p_token_hash IS NULL OR p_token_hash !~ '^[a-f0-9]{64}$'
    OR p_key_id IS NULL OR p_key_id !~ '^[A-Za-z0-9_-]{1,64}$' OR p_now IS NULL THEN
    RAISE EXCEPTION 'worker operation unavailable' USING ERRCODE='42501';
  END IF;

  PERFORM 1 FROM organizations o WHERE o.id=p_organization_id FOR UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'obsolete',NULL::uuid,NULL::timestamptz,NULL::text,NULL::text,NULL::date,NULL::time,NULL::text,NULL::text,NULL::text,NULL::text; RETURN; END IF;

  SELECT o.preferences,o.published INTO v_preferences,v_published FROM organizations o WHERE o.id=p_organization_id;
  IF v_published IS DISTINCT FROM true
    OR v_preferences->>'waitlistRecovery' IS DISTINCT FROM 'true'
    OR v_preferences->>'recoveryMode' IS DISTINCT FROM 'auto' THEN
    RETURN QUERY SELECT 'disabled',NULL::uuid,NULL::timestamptz,NULL::text,NULL::text,NULL::date,NULL::time,NULL::text,NULL::text,NULL::text,NULL::text;
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM outbox ob
    WHERE ob.organization_id=p_organization_id AND ob.id=p_event_id
      AND ob.aggregate_id=p_appointment_id
      AND ob.kind IN ('slot-rescue.release','slot-rescue.advance')
      AND (ob.payload->>'version')::integer=p_version
  ) THEN
    RETURN QUERY SELECT 'obsolete',NULL::uuid,NULL::timestamptz,NULL::text,NULL::text,NULL::date,NULL::time,NULL::text,NULL::text,NULL::text,NULL::text;
    RETURN;
  END IF;

  SELECT a.status,a.version,a.starts_at,a.busy_until,a.staff_id,a.service_id
    INTO v_status,v_appointment_version,v_starts_at,v_busy_until,v_staff_id,v_service_id
    FROM appointments a
    WHERE a.organization_id=p_organization_id AND a.id=p_appointment_id FOR UPDATE;
  IF NOT FOUND OR v_status IS DISTINCT FROM 'Cancelled' OR v_starts_at<=p_now
    OR (EXISTS(SELECT 1 FROM outbox ob WHERE ob.organization_id=p_organization_id AND ob.id=p_event_id AND ob.kind='slot-rescue.release')
      AND v_appointment_version<>p_version) THEN
    RETURN QUERY SELECT 'obsolete',NULL::uuid,NULL::timestamptz,NULL::text,NULL::text,NULL::date,NULL::time,NULL::text,NULL::text,NULL::text,NULL::text;
    RETURN;
  END IF;

  IF EXISTS(SELECT 1 FROM waitlist_offers o WHERE o.organization_id=p_organization_id
    AND o.operation_id=p_event_id AND o.state<>'issued') THEN
    RETURN QUERY SELECT 'resolved',NULL::uuid,NULL::timestamptz,NULL::text,NULL::text,NULL::date,NULL::time,NULL::text,NULL::text,NULL::text,NULL::text;
    RETURN;
  END IF;

  SELECT o.id,o.waitlist_entry_id,o.operation_id,o.token_hash,o.expires_at,o.capability_key_id,w.customer_id
    INTO v_offer
    FROM waitlist_offers o
    JOIN waitlist_entries w ON w.organization_id=o.organization_id AND w.id=o.waitlist_entry_id
    WHERE o.organization_id=p_organization_id AND o.original_appointment_id=p_appointment_id
      AND o.state='issued' AND o.expires_at>p_now
    ORDER BY o.created_at,o.id LIMIT 1 FOR UPDATE OF o,w;
  IF FOUND THEN
    IF v_offer.operation_id<>p_event_id THEN
      RETURN QUERY SELECT 'held',NULL::uuid,NULL::timestamptz,NULL::text,NULL::text,NULL::date,NULL::time,NULL::text,NULL::text,NULL::text,NULL::text;
      RETURN;
    END IF;
    IF v_offer.token_hash<>p_token_hash OR v_offer.capability_key_id<>p_key_id THEN
      RAISE EXCEPTION 'offer capability mismatch' USING ERRCODE='23514';
    END IF;
    SELECT c.email_normalized,c.name,a.local_date,a.local_time::time,a.timezone,s.name,st.name
      INTO customer_email,customer_name,slot_date,slot_time,slot_timezone,service_name,staff_name
      FROM waitlist_entries w
      JOIN customers c ON c.organization_id=w.organization_id AND c.id=w.customer_id
      JOIN appointments a ON a.organization_id=w.organization_id AND a.id=p_appointment_id
      JOIN services s ON s.organization_id=a.organization_id AND s.id=a.service_id
      JOIN staff st ON st.organization_id=a.organization_id AND st.id=a.staff_id
      WHERE w.organization_id=p_organization_id AND w.id=v_offer.waitlist_entry_id;
    RETURN QUERY SELECT 'ready',v_offer.id,v_offer.expires_at,customer_email,customer_name,slot_date,slot_time,slot_timezone,service_name,staff_name,v_offer.capability_key_id;
    RETURN;
  END IF;

  -- A prior manual offer, or an issued offer whose deadline is awaiting its expiry job,
  -- keeps the slot unavailable to another automatic candidate.
  IF EXISTS(SELECT 1 FROM waitlist_offers o WHERE o.organization_id=p_organization_id AND o.original_appointment_id=p_appointment_id AND o.state='issued') THEN
    RETURN QUERY SELECT 'held',NULL::uuid,NULL::timestamptz,NULL::text,NULL::text,NULL::date,NULL::time,NULL::text,NULL::text,NULL::text,NULL::text;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM appointments a
    WHERE a.organization_id=p_organization_id AND a.id<>p_appointment_id AND a.staff_id=v_staff_id
      AND a.status NOT IN ('Cancelled','No-show')
      AND tstzrange(a.starts_at,a.busy_until,'[)') && tstzrange(v_starts_at,v_busy_until,'[)')
  ) THEN
    RETURN QUERY SELECT 'occupied',NULL::uuid,NULL::timestamptz,NULL::text,NULL::text,NULL::date,NULL::time,NULL::text,NULL::text,NULL::text,NULL::text;
    RETURN;
  END IF;

  SELECT CASE WHEN (v_preferences->>'offerMinutes') ~ '^[0-9]{1,4}$'
      AND (v_preferences->>'offerMinutes')::integer BETWEEN 5 AND 1440
      THEN (v_preferences->>'offerMinutes')::integer ELSE 15 END INTO v_minutes;

  SELECT w.id,w.version,w.customer_id,c.email_normalized,c.name,s.name AS service_name,st.name AS staff_name
    INTO v_entry
    FROM waitlist_entries w
    JOIN customers c ON c.organization_id=w.organization_id AND c.id=w.customer_id
    JOIN services s ON s.organization_id=w.organization_id AND s.id=v_service_id AND s.enabled=true AND s.capacity=1
    JOIN staff st ON st.organization_id=w.organization_id AND st.id=v_staff_id AND st.active=true
    WHERE w.organization_id=p_organization_id AND w.state='active'
      AND w.contact_consent_at IS NOT NULL AND w.contact_verified_at IS NOT NULL
      AND (w.service_id IS NULL OR w.service_id=v_service_id)
      AND (w.staff_id IS NULL OR w.staff_id=v_staff_id)
      AND v_starts_at BETWEEN w.earliest_at AND w.latest_at
      AND NOT EXISTS(SELECT 1 FROM waitlist_offers o WHERE o.organization_id=w.organization_id AND o.waitlist_entry_id=w.id AND o.state='issued')
      AND NOT EXISTS(SELECT 1 FROM appointments x WHERE x.organization_id=w.organization_id AND x.customer_id=w.customer_id
        AND x.id<>p_appointment_id AND x.status NOT IN ('Cancelled','No-show')
        AND tstzrange(x.starts_at,x.busy_until,'[)') && tstzrange(v_starts_at,v_busy_until,'[)'))
    ORDER BY w.created_at,w.id
    LIMIT 1 FOR UPDATE OF w SKIP LOCKED;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'no-candidate',NULL::uuid,NULL::timestamptz,NULL::text,NULL::text,NULL::date,NULL::time,NULL::text,NULL::text,NULL::text,NULL::text;
    RETURN;
  END IF;

  v_expiry:=LEAST(p_now + make_interval(mins=>v_minutes),v_starts_at);
  IF v_expiry<=p_now THEN
    RETURN QUERY SELECT 'no-candidate',NULL::uuid,NULL::timestamptz,NULL::text,NULL::text,NULL::date,NULL::time,NULL::text,NULL::text,NULL::text,NULL::text;
    RETURN;
  END IF;
  v_offer_id:=gen_random_uuid();
  v_operation_id:=p_event_id;
  INSERT INTO waitlist_offers(organization_id,id,waitlist_entry_id,original_appointment_id,token_hash,capability_key_id,expires_at,operation_id,created_at)
    VALUES(p_organization_id,v_offer_id,v_entry.id,p_appointment_id,p_token_hash,p_key_id,v_expiry,v_operation_id,p_now);
  UPDATE waitlist_entries SET state='offered',version=version+1,updated_at=p_now
    WHERE organization_id=p_organization_id AND id=v_entry.id;
  INSERT INTO workspace_events(id,organization_id,actor_user_id,action)
    VALUES(gen_random_uuid(),p_organization_id,NULL,'waitlist.offer-issued.automatic');
  INSERT INTO outbox(id,organization_id,kind,aggregate_id,payload)
    VALUES(gen_random_uuid(),p_organization_id,'waitlist.offer-issued',v_entry.id,
      jsonb_build_object('version',v_entry.version+1,'operationId',p_event_id));
  INSERT INTO outbox(id,organization_id,kind,aggregate_id,payload)
    VALUES(gen_random_uuid(),p_organization_id,'slot-rescue.expire',v_offer_id,
      jsonb_build_object('version',1,'operationId',gen_random_uuid()));
  UPDATE organizations SET version=version+1 WHERE id=p_organization_id;
  customer_email:=v_entry.email_normalized;
  customer_name:=v_entry.name;
  slot_date:=(SELECT a.local_date FROM appointments a WHERE a.organization_id=p_organization_id AND a.id=p_appointment_id);
  slot_time:=(SELECT a.local_time::time FROM appointments a WHERE a.organization_id=p_organization_id AND a.id=p_appointment_id);
  slot_timezone:=(SELECT a.timezone FROM appointments a WHERE a.organization_id=p_organization_id AND a.id=p_appointment_id);
  service_name:=v_entry.service_name;
  staff_name:=v_entry.staff_name;
  RETURN QUERY SELECT 'ready',v_offer_id,v_expiry,customer_email,customer_name,slot_date,slot_time,slot_timezone,service_name,staff_name,p_key_id;
END
$$;

CREATE FUNCTION bookslot_slot_rescue_key_for_event(p_organization_id uuid,p_event_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_key_id text;
BEGIN
  IF NOT bookslot_slot_rescue_worker_session()
    OR current_setting('bookslot.organization_id',true) IS DISTINCT FROM p_organization_id::text THEN
    RAISE EXCEPTION 'worker operation unavailable' USING ERRCODE='42501';
  END IF;
  SELECT o.capability_key_id INTO v_key_id FROM waitlist_offers o
    WHERE o.organization_id=p_organization_id AND o.operation_id=p_event_id AND o.state='issued';
  RETURN v_key_id;
END
$$;

CREATE FUNCTION bookslot_slot_rescue_event_valid(
  p_organization_id uuid,p_event_id uuid,p_appointment_id uuid,p_version integer,p_now timestamptz
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_kind text; v_status text; v_appointment_version integer; v_preferences jsonb; v_published boolean;
BEGIN
  IF NOT bookslot_slot_rescue_worker_session()
    OR current_setting('bookslot.organization_id',true) IS DISTINCT FROM p_organization_id::text THEN
    RAISE EXCEPTION 'worker operation unavailable' USING ERRCODE='42501';
  END IF;
  SELECT ob.kind INTO v_kind FROM outbox ob WHERE ob.organization_id=p_organization_id AND ob.id=p_event_id
    AND ob.aggregate_id=p_appointment_id AND ob.kind IN ('slot-rescue.release','slot-rescue.advance')
    AND (ob.payload->>'version')::integer=p_version;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT a.status,a.version INTO v_status,v_appointment_version FROM appointments a
    WHERE a.organization_id=p_organization_id AND a.id=p_appointment_id;
  SELECT o.preferences,o.published INTO v_preferences,v_published FROM organizations o WHERE o.id=p_organization_id;
  RETURN v_status='Cancelled' AND v_appointment_version IS NOT NULL AND v_published=true
    AND v_preferences->>'waitlistRecovery'='true' AND v_preferences->>'recoveryMode'='auto'
    AND (v_kind<>'slot-rescue.release' OR v_appointment_version=p_version)
    AND p_now IS NOT NULL;
END
$$;

CREATE FUNCTION bookslot_slot_rescue_expiry_schedule(
  p_organization_id uuid,p_event_id uuid,p_offer_id uuid,p_version integer
) RETURNS TABLE(due_at timestamptz,expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_expiry timestamptz;
BEGIN
  IF NOT bookslot_slot_rescue_worker_session()
    OR current_setting('bookslot.organization_id',true) IS DISTINCT FROM p_organization_id::text THEN
    RAISE EXCEPTION 'worker operation unavailable' USING ERRCODE='42501';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM outbox ob WHERE ob.organization_id=p_organization_id AND ob.id=p_event_id
    AND ob.aggregate_id=p_offer_id AND ob.kind='slot-rescue.expire' AND (ob.payload->>'version')::integer=p_version) THEN
    RETURN;
  END IF;
  SELECT o.expires_at INTO v_expiry FROM waitlist_offers o WHERE o.organization_id=p_organization_id AND o.id=p_offer_id;
  IF v_expiry IS NULL THEN RETURN; END IF;
  RETURN QUERY SELECT v_expiry,v_expiry+interval '7 days';
END
$$;

CREATE FUNCTION bookslot_slot_rescue_expiry_valid(
  p_organization_id uuid,p_event_id uuid,p_offer_id uuid,p_version integer,p_now timestamptz
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_expiry timestamptz; v_state text;
BEGIN
  IF NOT bookslot_slot_rescue_worker_session()
    OR current_setting('bookslot.organization_id',true) IS DISTINCT FROM p_organization_id::text THEN
    RAISE EXCEPTION 'worker operation unavailable' USING ERRCODE='42501';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM outbox ob WHERE ob.organization_id=p_organization_id AND ob.id=p_event_id
    AND ob.aggregate_id=p_offer_id AND ob.kind='slot-rescue.expire' AND (ob.payload->>'version')::integer=p_version) THEN RETURN false; END IF;
  SELECT o.expires_at,o.state INTO v_expiry,v_state FROM waitlist_offers o WHERE o.organization_id=p_organization_id AND o.id=p_offer_id;
  RETURN v_state='issued' AND v_expiry<=p_now;
END
$$;

CREATE FUNCTION bookslot_slot_rescue_expire(
  p_organization_id uuid,p_event_id uuid,p_offer_id uuid,p_version integer,p_now timestamptz
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_offer record; v_entry_version integer;
BEGIN
  IF NOT bookslot_slot_rescue_worker_session()
    OR current_setting('bookslot.organization_id',true) IS DISTINCT FROM p_organization_id::text THEN
    RAISE EXCEPTION 'worker operation unavailable' USING ERRCODE='42501';
  END IF;
  PERFORM 1 FROM organizations o WHERE o.id=p_organization_id FOR UPDATE;
  SELECT o.id,o.waitlist_entry_id,o.original_appointment_id,o.expires_at,o.state,o.version
    INTO v_offer FROM waitlist_offers o WHERE o.organization_id=p_organization_id AND o.id=p_offer_id FOR UPDATE;
  IF NOT FOUND OR v_offer.state<>'issued' OR v_offer.expires_at>p_now OR v_offer.version<>p_version
    OR NOT EXISTS(SELECT 1 FROM outbox ob WHERE ob.organization_id=p_organization_id AND ob.id=p_event_id
      AND ob.aggregate_id=p_offer_id AND ob.kind='slot-rescue.expire' AND (ob.payload->>'version')::integer=p_version) THEN
    RETURN false;
  END IF;
  UPDATE waitlist_offers SET state='expired',version=version+1,resolved_at=p_now
    WHERE organization_id=p_organization_id AND id=p_offer_id AND state='issued';
  UPDATE waitlist_entries SET state='active',version=version+1,updated_at=p_now
    WHERE organization_id=p_organization_id AND id=v_offer.waitlist_entry_id AND state='offered'
    RETURNING version INTO v_entry_version;
  IF v_entry_version IS NOT NULL THEN
    INSERT INTO workspace_events(id,organization_id,actor_user_id,action)
      VALUES(gen_random_uuid(),p_organization_id,NULL,'waitlist.offer-expired');
    INSERT INTO outbox(id,organization_id,kind,aggregate_id,payload)
      VALUES(gen_random_uuid(),p_organization_id,'slot-rescue.advance',v_offer.original_appointment_id,
        jsonb_build_object('version',v_entry_version,'operationId',gen_random_uuid()));
    UPDATE organizations SET version=version+1 WHERE id=p_organization_id;
  END IF;
  RETURN true;
END
$$;

CREATE FUNCTION bookslot_slot_rescue_delivery_failed(
  p_organization_id uuid,p_event_id uuid,p_now timestamptz
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE v_offer record; v_entry_version integer;
BEGIN
  IF NOT bookslot_slot_rescue_worker_session()
    OR current_setting('bookslot.organization_id',true) IS DISTINCT FROM p_organization_id::text THEN
    RAISE EXCEPTION 'worker operation unavailable' USING ERRCODE='42501';
  END IF;
  PERFORM 1 FROM organizations o WHERE o.id=p_organization_id FOR UPDATE;
  SELECT o.id,o.waitlist_entry_id,o.original_appointment_id,o.state,o.expires_at
    INTO v_offer FROM waitlist_offers o WHERE o.organization_id=p_organization_id AND o.operation_id=p_event_id FOR UPDATE;
  IF NOT FOUND OR v_offer.state<>'issued' OR v_offer.expires_at<=p_now THEN RETURN false; END IF;
  UPDATE waitlist_offers SET state='expired',version=version+1,resolved_at=p_now
    WHERE organization_id=p_organization_id AND id=v_offer.id AND state='issued';
  UPDATE waitlist_entries SET state='active',version=version+1,updated_at=p_now
    WHERE organization_id=p_organization_id AND id=v_offer.waitlist_entry_id AND state='offered'
    RETURNING version INTO v_entry_version;
  IF v_entry_version IS NOT NULL THEN
    INSERT INTO workspace_events(id,organization_id,actor_user_id,action)
      VALUES(gen_random_uuid(),p_organization_id,NULL,'waitlist.offer-delivery-failed');
    INSERT INTO outbox(id,organization_id,kind,aggregate_id,payload)
      VALUES(gen_random_uuid(),p_organization_id,'slot-rescue.advance',v_offer.original_appointment_id,
        jsonb_build_object('version',v_entry_version,'operationId',gen_random_uuid()));
    UPDATE organizations SET version=version+1 WHERE id=p_organization_id;
  END IF;
  RETURN true;
END
$$;

REVOKE ALL ON FUNCTION bookslot_slot_rescue_worker_session() FROM PUBLIC;
REVOKE ALL ON FUNCTION bookslot_slot_rescue_issue(uuid,uuid,uuid,integer,text,text,timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION bookslot_slot_rescue_key_for_event(uuid,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION bookslot_slot_rescue_event_valid(uuid,uuid,uuid,integer,timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION bookslot_slot_rescue_expiry_schedule(uuid,uuid,uuid,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION bookslot_slot_rescue_expiry_valid(uuid,uuid,uuid,integer,timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION bookslot_slot_rescue_expire(uuid,uuid,uuid,integer,timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION bookslot_slot_rescue_delivery_failed(uuid,uuid,timestamptz) FROM PUBLIC;
