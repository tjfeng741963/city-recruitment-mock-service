ALTER TABLE agent_model_settings ADD COLUMN stream INTEGER NOT NULL DEFAULT 0
  CHECK (stream = 0 OR (stream = 1 AND protocol = 'responses'));
