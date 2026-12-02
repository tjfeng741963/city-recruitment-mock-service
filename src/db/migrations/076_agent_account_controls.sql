-- 账号级 AI 急停（契约 20261202）。主键用 device_code 而不是 account_id：
-- 急停表达的是「这台机器先别发」，换登录账号后运营的意图仍然有效。
CREATE TABLE IF NOT EXISTS agent_account_controls (
  device_code TEXT PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  paused INTEGER NOT NULL DEFAULT 0,
  paused_at INTEGER,
  resumed_at INTEGER,
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
