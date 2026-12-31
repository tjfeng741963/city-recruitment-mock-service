CREATE TABLE IF NOT EXISTS device_reception_blocks (
  device_code TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  observed_tail TEXT NOT NULL DEFAULT '',
  since_ms INTEGER NOT NULL,
  last_seen_ms INTEGER NOT NULL
);

CREATE TRIGGER IF NOT EXISTS clear_reception_block
AFTER DELETE ON windows_runtime_health
BEGIN
  DELETE FROM device_reception_blocks WHERE device_code=OLD.device_code;
END;
