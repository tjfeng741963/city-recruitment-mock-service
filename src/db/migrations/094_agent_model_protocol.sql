ALTER TABLE agent_model_settings ADD COLUMN protocol TEXT NOT NULL DEFAULT 'chat'
  CHECK (protocol IN ('chat', 'messages', 'responses'));
