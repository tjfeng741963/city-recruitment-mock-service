CREATE TABLE old_customer_baselines (
  tenant_id INTEGER NOT NULL,
  account_id TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, account_id)
);

CREATE INDEX idx_agent_messages_target_direction
  ON agent_messages (tenant_id, device_code, customer_id, direction, id);

CREATE TABLE old_customer_members (
  id INTEGER PRIMARY KEY,
  tenant_id INTEGER NOT NULL,
  account_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  nickname TEXT NOT NULL,
  allowed INTEGER NOT NULL DEFAULT 0 CHECK (allowed IN (0, 1)),
  UNIQUE (tenant_id, account_id, conversation_id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES old_customer_baselines (tenant_id, account_id)
);
