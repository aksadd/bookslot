-- Additive read indexes; no data or existing index is removed.
CREATE INDEX appointment_history_page ON appointment_history
 (organization_id,appointment_id,occurred_at DESC,id DESC);
CREATE INDEX appointments_resource_chronological ON appointments
 (organization_id,staff_id,starts_at,id);
