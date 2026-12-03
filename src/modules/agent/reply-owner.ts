import type { DatabaseSync } from "node:sqlite";

export type ReplyOwner =
  | "ai"
  | "human"
  | "old_customer_paused"
  | "old_customer_allowed"
  | "account_paused";

/**
 * 会话的回复归属判定（契约第五节）。
 *
 * 优先级高→低，命中即停：账号暂停 > 人工接管 > 老客户暂停 > 老客户允许 > AI。
 * 账号暂停必须最先判断：一旦暂停，无论会话是否被人工接管，都不应再显示
 * 「人工处理中」——运营看到灰色标签才知道当前整台机器都没在自动回复。
 *
 * 老客户名单按 account_id + 会话键匹配，兼容 `S:<账号>_<联系人>` 与
 * `S:<联系人>_<账号>` 两种历史写法；判定与 old-customers 列表保持同一口径。
 *
 * 纯内存判定：账号暂停与老客户成员行都由调用方批量查好传进来，
 * 避免会话列表逐行各查两次库（N+1）。
 */
export function replyOwner(
  paused: boolean,
  takeover: number,
  member: { id: number; allowed: number } | undefined,
): { reply_owner: ReplyOwner; reply_owner_reason: string; old_customer_member_id?: number } {
  if (paused) {
    return {
      reply_owner: "account_paused",
      reply_owner_reason: "该账号已暂停 AI 回复，恢复后自动继续；到账号页可恢复",
    };
  }
  if (takeover === 1) {
    return {
      reply_owner: "human",
      reply_owner_reason: "运营已人工接管该会话，AI 不会自动回复；在会话页可交还 AI",
    };
  }
  // 一并带回成员行 id：前端标签上「允许/暂停回复」要按 id 调批量接口，
  // 只给昵称会让它在改名或同名时找不到人。
  if (member?.allowed === 0) {
    return {
      reply_owner: "old_customer_paused",
      reply_owner_reason: "该客户在登录时已标为老客户，当前设置为不回复；到「老客户」页可改为允许",
      old_customer_member_id: Number(member.id),
    };
  }
  if (member?.allowed === 1) {
    return {
      reply_owner: "old_customer_allowed",
      reply_owner_reason: "该客户是老客户，当前允许 AI 回复；到「老客户」页可调整",
      old_customer_member_id: Number(member.id),
    };
  }
  return { reply_owner: "ai", reply_owner_reason: "AI 正在正常接待" };
}

/**
 * 账号级急停查询（`agent_account_controls.paused=1`）。
 *
 * 与 `replyOwner` 的入参 `paused` 同源：会话列表批量查好传进来，这里是单点查询，
 * 供 /agent/chat 在生成前拦住 AI 回复。表不存在或设备无记录一律视为未暂停——
 * 急停是「额外加锁」，查询失败不能反过来把所有账号锁死。
 */
export function accountPaused(db: DatabaseSync, deviceCode: string): boolean {
  if (!deviceCode) return false;
  const row = db.prepare("SELECT paused FROM agent_account_controls WHERE device_code=?")
    .get(deviceCode) as { paused: number } | undefined;
  return Number(row?.paused ?? 0) === 1;
}
