-- A notification references its appointment. No patient details, email addresses,
-- links, free text or private notes are copied into the queue.
CREATE TABLE booking_mail_jobs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL,
 appointment_id uuid NOT NULL, revision integer NOT NULL,
 kind text NOT NULL CHECK(kind IN ('confirmed','rescheduled','cancelled','reminder')),
 audience text NOT NULL CHECK(audience IN ('customer','organizer')),
 owner_id text, starts_at timestamptz NOT NULL, timezone text NOT NULL,
 due_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','sending','accepted','delivered','failed','superseded','bounced','suppressed','expired')),
 lease uuid, first_attempt_at timestamptz, attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
 reference_hash text, recipient_tag text, created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY (organization_id,appointment_id) REFERENCES appointments(organization_id,id) ON DELETE CASCADE,
 UNIQUE(organization_id,appointment_id,revision,kind,audience)
);
ALTER TABLE booking_mail_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON booking_mail_jobs FROM PUBLIC;
CREATE INDEX booking_mail_due ON booking_mail_jobs(due_at) WHERE state IN ('pending','sending');
CREATE INDEX booking_mail_ref ON booking_mail_jobs(reference_hash) WHERE reference_hash IS NOT NULL;
CREATE POLICY booking_mail_processor ON booking_mail_jobs USING
 (bookslot_mail_is_worker() AND current_setting('bookslot.mail_role',true)='worker');
CREATE FUNCTION bookslot_queue_booking_mail() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public AS $$
DECLARE action text; lead_hours integer; owner_key text;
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
 SELECT user_id INTO owner_key FROM memberships WHERE organization_id=NEW.organization_id
 AND active AND role='owner' ORDER BY user_id LIMIT 1;
 INSERT INTO booking_mail_jobs(organization_id,appointment_id,revision,kind,audience,owner_id,starts_at,timezone,due_at,expires_at)
 SELECT NEW.organization_id,NEW.id,NEW.version,action,a,CASE WHEN a='organizer' THEN owner_key END,
 NEW.starts_at,NEW.timezone,now(),least(NEW.starts_at,now()+interval '22 hours')
 FROM unnest(ARRAY['customer','organizer']) a WHERE a='customer' OR owner_key IS NOT NULL
 ON CONFLICT DO NOTHING;
 IF action<>'cancelled' THEN
 SELECT CASE WHEN preferences->>'reminder' ~ '^[0-9]{1,3}$' THEN (preferences->>'reminder')::integer END
 INTO lead_hours FROM organizations WHERE id=NEW.organization_id;
 IF lead_hours BETWEEN 1 AND 720 AND NEW.starts_at>now()+interval '5 minutes' THEN
 INSERT INTO booking_mail_jobs(organization_id,appointment_id,revision,kind,audience,starts_at,timezone,due_at,expires_at)
 VALUES(NEW.organization_id,NEW.id,NEW.version,'reminder','customer',NEW.starts_at,NEW.timezone,
 greatest(now()+interval '2 minutes',NEW.starts_at-make_interval(hours=>lead_hours)),NEW.starts_at)
 ON CONFLICT DO NOTHING;
 END IF;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION bookslot_queue_booking_mail() FROM PUBLIC;
CREATE TRIGGER queue_booking_mail AFTER INSERT OR UPDATE OF starts_at,ends_at,status,staff_id,service_id ON appointments
 FOR EACH ROW EXECUTE FUNCTION bookslot_queue_booking_mail();
-- Claim through the restricted worker. The helper discloses only the recipient of a current lease.
CREATE FUNCTION bookslot_booking_recipient(job uuid,claim uuid) RETURNS text
 LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
 SELECT CASE WHEN j.audience='customer' THEN lower(a.customer_email)
 ELSE (SELECT lower(u.email) FROM memberships m JOIN "user" u ON u.id=m.user_id
 WHERE m.user_id=j.owner_id AND m.active AND m.role='owner' AND u."emailVerified"
 AND m.organization_id=j.organization_id AND lower(u.email)<>lower(a.customer_email)) END
 FROM booking_mail_jobs j JOIN appointments a ON a.organization_id=j.organization_id AND a.id=j.appointment_id
 WHERE j.id=job AND j.lease=claim AND j.state='sending' AND j.due_at>now()
 AND j.expires_at>now() AND a.starts_at=j.starts_at AND
 ((j.kind='cancelled' AND a.status='Cancelled') OR (j.kind<>'cancelled' AND a.status IN ('Confirmed','Awaiting reconfirmation')))
 AND EXISTS(SELECT FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid
 JOIN pg_roles w ON w.oid=m.member WHERE r.rolname='bookslot_mail_worker' AND w.rolname=session_user)
$$;
REVOKE ALL ON FUNCTION bookslot_booking_recipient(uuid,uuid) FROM PUBLIC;
