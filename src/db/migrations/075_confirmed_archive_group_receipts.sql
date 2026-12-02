-- Older Agent versions set this flag when a notification was queued.
-- Keep the commands intact so previously queued attempts cannot be replayed.
UPDATE agent_archive
SET group_notified = 0
WHERE group_notified = 1 AND NOT EXISTS (
  SELECT 1 FROM bridge_commands AS cmd
  WHERE cmd.idempotency_key = 'group-notify:' || agent_archive.session_key
    AND cmd.status = 'succeeded'
    AND cmd.simulated = 0
    AND cmd.receipt_at IS NOT NULL
    AND substr(cmd.contact_id, 1, 2) = 'R:'
    AND substr(cmd.message_id, 1, length(cmd.contact_id) + 1) = cmd.contact_id || ':'
    AND trim(substr(cmd.message_id, length(cmd.contact_id) + 2)) <> ''
);
