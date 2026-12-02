ALTER TABLE recontact_rules ADD COLUMN second_round_json TEXT;
ALTER TABLE recontact_steps ADD COLUMN round INTEGER NOT NULL DEFAULT 1 CHECK (round IN (1, 2));
ALTER TABLE recontact_anchors ADD COLUMN retry_at INTEGER NOT NULL DEFAULT 0;
