-- Keep the RLS status policy independent of tables the worker cannot read.
DROP POLICY outbox_reconfirmation_status_read ON outbox_jobs;
CREATE POLICY outbox_reconfirmation_status_read ON outbox_jobs FOR SELECT USING(
  organization_id::text=current_setting('bookslot.organization_id',true)
  AND consumer IN ('appointment-reconfirmation-reminder','appointment-reconfirmation-deadline')
  AND current_setting('bookslot.reconfirmation_status_read',true)='true'
);

CREATE OR REPLACE FUNCTION bookslot_workspace_reconfirmation_status_v1(
  p_organization_id uuid,
  p_appointment_ids uuid[],
  p_user_id text,
  p_session_id text
) RETURNS TABLE(
  appointment_id uuid,
  reminder_state text,
  reminder_next_attempt_at timestamptz,
  deadline_state text,
  deadline_next_attempt_at timestamptz
)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE
  v_role text;
  v_staff_id uuid;
BEGIN
  IF p_organization_id IS NULL OR p_appointment_ids IS NULL
    OR cardinality(p_appointment_ids)>200
    OR p_user_id IS NULL OR p_user_id=''
    OR p_session_id IS NULL OR p_session_id=''
    OR p_organization_id::text IS DISTINCT FROM current_setting('bookslot.organization_id',true)
    OR p_user_id IS DISTINCT FROM current_setting('bookslot.user_id',true)
    OR p_session_id IS DISTINCT FROM current_setting('bookslot.session_id',true)
    OR NOT EXISTS(
      SELECT 1 FROM public.session s
      WHERE s.id=p_session_id AND s."userId"=p_user_id AND s."expiresAt">clock_timestamp()
    ) THEN
    RAISE EXCEPTION 'reconfirmation status read denied' USING ERRCODE='42501';
  END IF;

  SELECT m.role,m.staff_id INTO v_role,v_staff_id
  FROM public.memberships m
  WHERE m.organization_id=p_organization_id AND m.user_id=p_user_id AND m.active;
  IF NOT FOUND OR v_role NOT IN ('owner','manager','staff','viewer')
    OR (v_role='staff' AND v_staff_id IS NULL) THEN
    RAISE EXCEPTION 'reconfirmation status read denied' USING ERRCODE='42501';
  END IF;
  PERFORM set_config('bookslot.reconfirmation_status_read','true',true);

  RETURN QUERY
    SELECT a.id,
      reminder.state,
      reminder.next_attempt_at,
      deadline.state,
      deadline.next_attempt_at
    FROM public.appointments a
    LEFT JOIN LATERAL (
      SELECT coalesce(j.state,'queued') AS state,
        CASE WHEN j.state IN ('queued','leased','retry','unknown') THEN j.next_attempt_at ELSE NULL END AS next_attempt_at
      FROM public.outbox o
      LEFT JOIN public.outbox_jobs j
        ON j.organization_id=o.organization_id AND j.outbox_id=o.id
        AND j.consumer='appointment-reconfirmation-reminder'
      WHERE o.organization_id=a.organization_id AND o.aggregate_id=a.id
        AND o.kind='appointment.reconfirmation.reminder.v'||
          CASE WHEN a.status='Awaiting reconfirmation' THEN a.version-1 ELSE a.version END
      ORDER BY o.created_at DESC,o.id DESC
      LIMIT 1
    ) reminder ON true
    LEFT JOIN LATERAL (
      SELECT coalesce(j.state,'queued') AS state,
        CASE WHEN j.state IN ('queued','leased','retry','unknown') THEN j.next_attempt_at ELSE NULL END AS next_attempt_at
      FROM public.outbox o
      LEFT JOIN public.outbox_jobs j
        ON j.organization_id=o.organization_id AND j.outbox_id=o.id
        AND j.consumer='appointment-reconfirmation-deadline'
      WHERE o.organization_id=a.organization_id AND o.aggregate_id=a.id
        AND o.kind='appointment.reconfirmation.deadline.v'||a.version
      ORDER BY o.created_at DESC,o.id DESC
      LIMIT 1
    ) deadline ON true
    WHERE a.organization_id=p_organization_id
      AND a.id=ANY(p_appointment_ids)
      AND a.status IN ('Confirmed','Awaiting reconfirmation')
      AND a.reconfirmed_at IS NULL
      AND a.reconfirmation_policy_snapshot->>'policyEnabled'='true'
      AND (v_role<>'staff' OR a.staff_id=v_staff_id)
    ORDER BY a.starts_at,a.id;
END;
$$;

REVOKE ALL ON FUNCTION bookslot_workspace_reconfirmation_status_v1(uuid,uuid[],text,text) FROM PUBLIC;
