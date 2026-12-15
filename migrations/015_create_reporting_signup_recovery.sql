-- Verified signups for the owner dashboard only. Never read by onboarding workflows.
CREATE TABLE IF NOT EXISTS reporting_signup_recovery (
  sweepgo_client_id text NOT NULL,
  signup_date date NOT NULL,
  gmail_message_id text NOT NULL UNIQUE REFERENCES sweepandgo_new_client_email_sources(gmail_message_id),
  kind text NOT NULL CHECK (kind IN ('recurring','one_time')),
  customer_email text NOT NULL,
  customer_phone text,
  recovered_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sweepgo_client_id, kind, signup_date)
);
CREATE INDEX IF NOT EXISTS reporting_signup_recovery_date ON reporting_signup_recovery(signup_date);
INSERT INTO schema_migrations(version) VALUES ('015_create_reporting_signup_recovery') ON CONFLICT DO NOTHING;
