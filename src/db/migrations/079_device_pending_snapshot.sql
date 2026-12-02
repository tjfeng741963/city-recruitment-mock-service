-- 客户端待发快照（2026-12-02）：心跳附带本机未发出的指令摘要，网页只读展示。
-- 整表替换（每台设备一份），因此主键就是 device_code + conv_id。
CREATE TABLE IF NOT EXISTS device_pending_snapshot (
  device_code TEXT NOT NULL,
  conv_id TEXT NOT NULL,
  nickname TEXT NOT NULL DEFAULT '',
  preview TEXT NOT NULL DEFAULT '',
  queued_at INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  captured_at INTEGER NOT NULL,
  PRIMARY KEY(device_code, conv_id)
);
CREATE INDEX IF NOT EXISTS idx_device_pending_snapshot ON device_pending_snapshot(device_code, queued_at);
