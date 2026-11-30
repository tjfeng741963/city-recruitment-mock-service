CREATE TABLE appointment_confirmations (
  device_code TEXT NOT NULL,
  archive_key TEXT NOT NULL,
  activated_at INTEGER NOT NULL,
  PRIMARY KEY(device_code,archive_key)
);
CREATE TABLE appointment_dispatch (
  id TEXT PRIMARY KEY,
  device_code TEXT NOT NULL,
  account_id TEXT NOT NULL,
  archive_key TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  remark TEXT NOT NULL,
  source_json TEXT NOT NULL,
  config_json TEXT NOT NULL,
  remark_command_id TEXT NOT NULL UNIQUE,
  notice_command_id TEXT UNIQUE,
  verified_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(device_code,account_id,archive_key)
);
