CREATE INDEX appointments_attendance_summary
  ON appointments (organization_id, staff_id, status)
  WHERE status IN ('Completed','No-show');
