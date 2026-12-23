-- The status function owner can see only reconfirmation state for the active tenant/session.
-- The application runtime keeps no SELECT privilege on outbox_jobs.
CREATE POLICY outbox_reconfirmation_status_read ON outbox_jobs FOR SELECT USING(
  organization_id::text=current_setting('bookslot.organization_id',true)
  AND consumer IN ('appointment-reconfirmation-reminder','appointment-reconfirmation-deadline')
  AND EXISTS(
    SELECT 1 FROM public.session s
    JOIN public.memberships m ON m.user_id=s."userId" AND m.organization_id=outbox_jobs.organization_id
    WHERE s.id=current_setting('bookslot.session_id',true)
      AND s."userId"=current_setting('bookslot.user_id',true)
      AND s."expiresAt">clock_timestamp()
      AND m.active
      AND (m.role<>'staff' OR EXISTS(
        SELECT 1 FROM public.appointments a
        WHERE a.organization_id=outbox_jobs.organization_id AND a.id=outbox_jobs.aggregate_id
          AND a.staff_id=m.staff_id
      ))
  )
);
