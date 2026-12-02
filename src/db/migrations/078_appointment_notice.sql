-- 面试通知正文与群通知重试（2026-12-02）。
-- 备注模板只有 32 字，装不下面试时间地点；通知正文单独存一列，
-- 回查时能看到当时实际渲染出的内容，而不是被后来改模板覆盖。
ALTER TABLE appointment_dispatch ADD COLUMN notice TEXT NOT NULL DEFAULT '';
-- 群绑定失效不再直接判死：记录下次可领取时间和已重试次数，
-- 群恢复后自动补发，真实发送成功才算群已通知。
ALTER TABLE bridge_commands ADD COLUMN retry_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bridge_commands ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;
