ALTER TABLE agent_messages ADD COLUMN wecom_inbound_id TEXT;
ALTER TABLE recontact_jobs ADD COLUMN next_check_at INTEGER NOT NULL DEFAULT 0;

CREATE INDEX idx_agent_messages_inbound_time
  ON agent_messages (tenant_id, device_code, customer_id, julianday(created_at))
  WHERE direction='inbound';
