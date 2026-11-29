-- 开场「已发」权威标记（2026-11-29）。
--
-- 开场白应当每个会话只发一次。原来这个判定只在客户端本地（.greeted.json +
-- reply_log），客户端重装、换机器、账本被清理后就全丢，老客户会被重新发一遍
-- 开场广告（11-29 实测 HCL / ㅤ / 🍄 三个老会话中招）。
--
-- 服务端这份是权威：客户端逐条回执 status=sent 时写入，GET /agent/opening/state
-- 读它，客户端发开场前先问一次。空串表示没发过；不区分岗位版本——运营改开场
-- 文案也不会给老客户重发（这是业务要求：每个用户一次）。
ALTER TABLE agent_conversations ADD COLUMN opening_sent_at TEXT NOT NULL DEFAULT '';

-- 回填：历史开场回执里已经有成功记录的会话，直接盖上时间戳。
-- 这样 /opening/state 不必每次再扫 opening_log，老客户也不会因为这次升级
-- 被当成「没发过开场」再收一遍广告。
UPDATE agent_conversations
SET opening_sent_at = COALESCE((
  SELECT MAX(log.created_at) FROM opening_log AS log
  WHERE log.session_key = agent_conversations.external_conversation_id
    AND log.status = 'sent'
), '')
WHERE COALESCE(opening_sent_at, '') = '';
