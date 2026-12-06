ALTER TABLE bridge_commands ADD COLUMN attachment_json TEXT;
ALTER TABLE bridge_commands ADD COLUMN after_command_id TEXT REFERENCES bridge_commands(id);
