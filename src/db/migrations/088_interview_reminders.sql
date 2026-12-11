CREATE TABLE interview_reminder_rules (
  position_id INTEGER PRIMARY KEY REFERENCES service_positions(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  send_minute INTEGER NOT NULL DEFAULT 1080 CHECK(send_minute BETWEEN 540 AND 1259),
  template TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE recontact_jobs ADD COLUMN reminder_json TEXT;
