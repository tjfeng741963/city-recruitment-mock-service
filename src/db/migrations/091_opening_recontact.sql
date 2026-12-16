CREATE TABLE recontact_opening_rules (
  position_id INTEGER PRIMARY KEY REFERENCES service_positions(id) ON DELETE CASCADE,
  device_code TEXT NOT NULL,
  account_id TEXT NOT NULL,
  opening_version TEXT NOT NULL,
  enabled_at INTEGER NOT NULL,
  wait_minutes INTEGER NOT NULL CHECK (wait_minutes BETWEEN 1 AND 1440),
  message TEXT NOT NULL
);
