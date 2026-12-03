-- 设备登录账号切换（2026-12-03）。
--
-- agent_messages 没有 account_id，只有 device_code + customer_id，历史消息无法
-- 按账号切分。所以「换号」只能以设备为粒度记录：心跳上报的 account_id 与这里
-- 保存的不同，就认为这台机器换了登录账号。
--
-- switched_at：切换发生的毫秒时间戳，基线窗口内判断「消息早于切换」用。
-- baseline_until：基线窗口截止时间（切换 + 30 分钟），窗口内重新扫描上报的
--   历史会话只要消息时间早于 switched_at，仍然算换号前的老客户。
CREATE TABLE IF NOT EXISTS device_account_state (
  device_code TEXT PRIMARY KEY,
  account_id TEXT NOT NULL DEFAULT '',
  switched_at INTEGER NOT NULL DEFAULT 0,
  baseline_until INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
