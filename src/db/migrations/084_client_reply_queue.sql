CREATE TABLE client_reply_queue (
  device_code TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  observed_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  total INTEGER NOT NULL,
  executable INTEGER NOT NULL,
  items_json TEXT NOT NULL,
  retired_epochs_json TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE client_reply_controls (
  id TEXT PRIMARY KEY,
  device_code TEXT NOT NULL,
  account_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  conv_id TEXT NOT NULL,
  version TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('top','pause','skip','resume')),
  operator_id INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','applied','expired','rejected')),
  reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE INDEX client_reply_controls_device ON client_reply_controls(device_code,created_at);
CREATE UNIQUE INDEX client_reply_controls_active ON client_reply_controls(device_code,conv_id) WHERE status='pending';
