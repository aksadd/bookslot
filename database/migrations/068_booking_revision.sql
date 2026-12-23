CREATE OR REPLACE FUNCTION bookslot_queue_booking_mail() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public AS $$
DECLARE action text; lead_hours integer; owner_key text; mail_revision integer;
BEGIN
 IF TG_OP='INSERT' THEN
   IF NEW.status <> 'Confirmed' THEN RETURN NEW; END IF;
   action:='confirmed';
 ELSE
   IF NEW.status='Cancelled' AND OLD.status<>'Cancelled' THEN action:='cancelled';
   ELSIF NEW.status='Confirmed' AND OLD.status IN ('Cancelled','Pending verification') THEN action:='confirmed';
   ELSIF NEW.status IN ('Confirmed','Awaiting reconfirmation') AND
      (NEW.starts_at,NEW.ends_at,NEW.staff_id,NEW.service_id) IS DISTINCT FROM
      (OLD.starts_at,OLD.ends_at,OLD.staff_id,OLD.service_id) THEN action:='rescheduled';
   ELSIF NEW.status NOT IN ('Confirmed','Awaiting reconfirmation') THEN action:=NULL;
   ELSE RETURN NEW; END IF;
   UPDATE booking_mail_jobs SET state='superseded',lease=NULL
   WHERE organization_id=NEW.organization_id AND appointment_id=NEW.id AND state IN ('pending','sending');
 END IF;
 IF action IS NULL OR NEW.starts_at<=now() THEN RETURN NEW; END IF;
 -- Appointment updates hold a row lock. Some commands write the time and version separately.
 SELECT greatest(NEW.version,coalesce(max(revision),0)+1) INTO mail_revision
 FROM booking_mail_jobs WHERE organization_id=NEW.organization_id AND appointment_id=NEW.id;
 SELECT user_id INTO owner_key FROM memberships WHERE organization_id=NEW.organization_id
 AND active AND role='owner' ORDER BY user_id LIMIT 1;
 INSERT INTO booking_mail_jobs(organization_id,appointment_id,revision,kind,audience,owner_id,starts_at,timezone,due_at,expires_at)
 SELECT NEW.organization_id,NEW.id,mail_revision,action,a,CASE WHEN a='organizer' THEN owner_key END,
 NEW.starts_at,NEW.timezone,now(),least(NEW.starts_at,now()+interval '22 hours')
 FROM unnest(ARRAY['customer','organizer']) a WHERE a='customer' OR owner_key IS NOT NULL
 ON CONFLICT DO NOTHING;
 IF action<>'cancelled' THEN
 SELECT CASE WHEN preferences->>'reminder' ~ '^[0-9]{1,3}$' THEN (preferences->>'reminder')::integer END
 INTO lead_hours FROM organizations WHERE id=NEW.organization_id;
 IF lead_hours BETWEEN 1 AND 720 AND NEW.starts_at>now()+interval '5 minutes' THEN
 INSERT INTO booking_mail_jobs(organization_id,appointment_id,revision,kind,audience,starts_at,timezone,due_at,expires_at)
 VALUES(NEW.organization_id,NEW.id,mail_revision,'reminder','customer',NEW.starts_at,NEW.timezone,
 greatest(now()+interval '2 minutes',NEW.starts_at-make_interval(hours=>lead_hours)),NEW.starts_at)
 ON CONFLICT DO NOTHING;
 END IF;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION bookslot_queue_booking_mail() FROM PUBLIC;
