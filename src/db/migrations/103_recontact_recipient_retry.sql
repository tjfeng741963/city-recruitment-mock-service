-- Preserve the one retry budget for each part even after a restart or another deferral.
ALTER TABLE recontact_steps ADD COLUMN recipient_retries INTEGER NOT NULL DEFAULT 0;
