CREATE TABLE agent_multi_applicant_drafts (
  device_code TEXT NOT NULL,
  account_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  position_id INTEGER NOT NULL,
  people_json TEXT NOT NULL,
  accepted_date TEXT NOT NULL DEFAULT '',
  accepted_time TEXT NOT NULL DEFAULT '',
  last_turn_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(device_code, account_id, session_key, position_id)
);

CREATE TABLE agent_multi_applicants (
  id INTEGER PRIMARY KEY,
  device_code TEXT NOT NULL,
  account_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  position_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  interview_date TEXT NOT NULL,
  interview_time TEXT NOT NULL,
  admitted_at INTEGER NOT NULL,
  command_id TEXT UNIQUE REFERENCES bridge_commands(id),
  UNIQUE(device_code, account_id, session_key, position_id, phone, interview_date, interview_time)
);
