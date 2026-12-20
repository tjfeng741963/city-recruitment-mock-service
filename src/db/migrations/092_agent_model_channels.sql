-- Keep id=1 and its encrypted data intact for older readers. Removed backups
-- keep only their revision and timestamp, invalidating outstanding tests.
CREATE TABLE agent_model_channels (
  id INTEGER PRIMARY KEY CHECK (id BETWEEN 1 AND 3),
  base_url TEXT NOT NULL,
  encrypted_key TEXT NOT NULL,
  model TEXT NOT NULL,
  revision INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO agent_model_channels(id,base_url,encrypted_key,model,revision,updated_at)
  SELECT id,base_url,encrypted_key,model,revision,updated_at FROM agent_model_settings;
DROP TABLE agent_model_settings;
ALTER TABLE agent_model_channels RENAME TO agent_model_settings;

ALTER TABLE agent_execution_trace ADD COLUMN model_channels_json TEXT NOT NULL DEFAULT '[]';
CREATE INDEX idx_device_model_calls ON agent_execution_trace(created_at)
  WHERE model_channels_json <> '[]';
