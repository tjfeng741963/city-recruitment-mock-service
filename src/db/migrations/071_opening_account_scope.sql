-- 071：开场「已发」按企微账号归档 + 历史会话一次性兜底（2026-11-29）。
--
-- 业务口径（用户确认）：
--   1. 开场白是「每个用户一次」的参数，发出去就盖时间戳，永不再发；
--   2. 判定维度是**企业微信账号**（account_id），不是设备。同一账号换机器
--      （device_code 变了）也共享同一份标记；
--   3. 升级前就存在的会话，一律按「已发」处理，值取该会话**最后一次新增
--      消息的时间**，取不到再退 updated_at / created_at —— 这是保底时间，
--      保证历史客户不会被重发开场广告；
--   4. 升级之后新建的会话从空值开始，真正发完开场才写入。
--
-- 会话键本身带账号前缀（`S:<account_id>_<contact>`），所以 account_id 既能
-- 从设备表拿，也能从键里解析，两条路都兜住。

ALTER TABLE agent_conversations ADD COLUMN account_id TEXT NOT NULL DEFAULT '';

-- ① 优先用设备绑定的企微账号
UPDATE agent_conversations
SET account_id = COALESCE((
  SELECT b.account_id FROM bridge_devices AS b
  WHERE b.device_code = agent_conversations.device_code
), '')
WHERE account_id = '';

-- ② 拿不到设备账号（设备已下线/换号）就从会话键解析：S:1688858099955512_788...
UPDATE agent_conversations
SET account_id = substr(external_conversation_id, 3,
                        instr(substr(external_conversation_id, 3), '_') - 1)
WHERE account_id = ''
  AND external_conversation_id LIKE 'S:%\_%' ESCAPE '\'
  AND instr(substr(external_conversation_id, 3), '_') > 1;

-- ③ 历史会话全部盖上「已发」，时间取最后一次新增
UPDATE agent_conversations
SET opening_sent_at = COALESCE(
  strftime('%Y-%m-%d %H:%M:%S', last_msg_at),
  strftime('%Y-%m-%d %H:%M:%S', updated_at),
  strftime('%Y-%m-%d %H:%M:%S', created_at),
  '1970-01-01 00:00:00'
)
WHERE COALESCE(opening_sent_at, '') = '';

-- ④ 按账号查会话的索引（state / 回执都走这条）
CREATE INDEX IF NOT EXISTS idx_agent_conversations_account
  ON agent_conversations(account_id, external_conversation_id);
