-- Keep availability, calendar and utilization reads proportional to bookable history.
CREATE INDEX appointments_active_chronological
  ON appointments (organization_id, starts_at, id)
  WHERE status NOT IN ('Cancelled','No-show');
CREATE INDEX appointments_active_resource_chronological
  ON appointments (organization_id, staff_id, starts_at, id)
  WHERE status NOT IN ('Cancelled','No-show');
