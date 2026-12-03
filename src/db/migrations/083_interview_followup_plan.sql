ALTER TABLE recontact_rules ADD COLUMN schedule_json TEXT;
ALTER TABLE recontact_anchors ADD COLUMN cycle_id TEXT;
ALTER TABLE recontact_jobs ADD COLUMN schedule_json TEXT;
ALTER TABLE recontact_jobs ADD COLUMN cycle_id TEXT;
ALTER TABLE recontact_steps ADD COLUMN followup_round INTEGER;
ALTER TABLE recontact_capability ADD COLUMN supports_interview_followup INTEGER NOT NULL DEFAULT 0;
CREATE TABLE recontact_interview_cycles (
  id TEXT PRIMARY KEY,
  tenant_id INTEGER NOT NULL,
  account_id TEXT NOT NULL,
  contact_id TEXT NOT NULL,
  position_id INTEGER NOT NULL,
  device_code TEXT NOT NULL,
  provider TEXT NOT NULL,
  mode_generation TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  max_sends INTEGER NOT NULL DEFAULT 3,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_sent_at INTEGER,
  first_inbound_source TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX recontact_cycle_contact ON recontact_interview_cycles(tenant_id,account_id,contact_id,position_id,created_at);
