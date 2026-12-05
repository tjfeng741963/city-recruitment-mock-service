-- Preserve prior control history and pending operations while extending the action constraint.
ALTER TABLE client_reply_controls RENAME TO client_reply_controls_prior;
CREATE TABLE client_reply_controls (
  id TEXT PRIMARY KEY,
  device_code TEXT NOT NULL,
  account_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  conv_id TEXT NOT NULL,
  version TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('top','pause','skip','resume','review_opening')),
  operator_id INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','applied','expired','rejected')),
  reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  completed_at INTEGER,
  review_note TEXT NOT NULL DEFAULT '',
  verified_unsent INTEGER NOT NULL DEFAULT 0
);
INSERT INTO client_reply_controls
  (id,device_code,account_id,epoch,conv_id,version,action,operator_id,status,reason,created_at,completed_at)
SELECT id,device_code,account_id,epoch,conv_id,version,action,operator_id,status,reason,created_at,completed_at
FROM client_reply_controls_prior;
DROP TABLE client_reply_controls_prior;
CREATE INDEX client_reply_controls_device ON client_reply_controls(device_code,created_at);
CREATE UNIQUE INDEX client_reply_controls_active ON client_reply_controls(device_code,conv_id) WHERE status='pending';
