CREATE TABLE IF NOT EXISTS sweepandgo_portal_field_shifts (
  shift_id bigint PRIMARY KEY CHECK (shift_id > 0),
  employee_id bigint NOT NULL CHECK (employee_id > 0),
  work_date date NOT NULL,
  duration_minutes integer NOT NULL CHECK (duration_minutes BETWEEN 1 AND 1440),
  observed_at timestamptz NOT NULL DEFAULT NOW(),
  source text NOT NULL DEFAULT 'sweepandgo_shifts_portal'
    CHECK (source = 'sweepandgo_shifts_portal')
);
CREATE INDEX IF NOT EXISTS sweepandgo_portal_field_shifts_work_date
  ON sweepandgo_portal_field_shifts (work_date);
INSERT INTO schema_migrations (version)
VALUES ('014_create_sweepandgo_portal_field_shifts')
ON CONFLICT (version) DO NOTHING;
