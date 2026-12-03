-- 暂停期间「不回复」标记（2026-12-03）。
-- 运营在前端点「不回复」时写入一行，catchup 列表据此排除；人工真的回复过
-- （存在 outbound）的会话本来就会被 catchup 的 NOT EXISTS 过滤掉，不必记。
-- 主键是 device_code + customer_id，与 catchup 的会话口径一致。
CREATE TABLE IF NOT EXISTS agent_catchup_dismissed (
  device_code TEXT NOT NULL,
  customer_id INTEGER NOT NULL,
  dismissed_at INTEGER NOT NULL,
  dismissed_by TEXT NOT NULL DEFAULT '',
  PRIMARY KEY(device_code, customer_id)
);
