/**
 * 设备登录账号切换（2026-12-03）。
 *
 * 业务口径（老板原话）：「重新登录账户或者换其他账户，得把之前的清空，然后读取
 * 一下聊天记录，把之前有的标记为老客户，老客不处理，新客处理。」
 *
 * 为什么要以设备为粒度：agent_messages 没有 account_id，历史消息只有
 * device_code + customer_id，无法按账号切分。所以「换号」这件事只能靠心跳里
 * 的 account_id 与上次记录比对来判定（迁移 081 的 device_account_state）。
 *
 * 切换时必须同时做四件事，顺序不能换：
 *   1. 作废旧账号的待发指令 —— 新账号领到旧指令会发给错误的人，这是安全问题；
 *   2. 清空旧队列（待发快照、不回复标记）—— 它们都属于旧账号的语境；
 *   3. 把换号那一刻库里已有的会话全部标成老客户（allowed=0）；
 *   4. 开一个 30 分钟的基线窗口，窗口内重新上报的历史会话（消息时间早于切换
 *      时刻）也标老客户 —— 客户端换号后会重新扫描，这批是切换后才入库的老账。
 *
 * 老客户行一律写在**新账号**名下：old_customer_policy 是按
 * bridge_devices.account_id 去查的，写到旧账号下等于没标。
 */
import type { DatabaseSync } from "node:sqlite";
import { directRecipientPeer } from "../messaging/recipient-binding.js";

/** 换号后重新扫描上报的宽限期。太短会漏掉慢客户端，太长会把真正的新客误标。 */
export const SWITCH_BASELINE_WINDOW_MS = 30 * 60_000;
export const ACCOUNT_SWITCH_CANCEL_REASON = "账号已切换，指令作废";

export interface AccountSwitchResult {
  switched: boolean;
  cancelled: number;
  baselined: number;
}

interface AccountStateRow {
  account_id: string;
  switched_at: number;
  baseline_until: number;
}

interface ConversationRow {
  nickname: string | null;
  conversation_id: string | null;
  account_id: string | null;
  tenant_id: number | null;
  last_msg_at: string | null;
}

function readState(db: DatabaseSync, deviceCode: string): AccountStateRow | undefined {
  return db.prepare("SELECT account_id,switched_at,baseline_until FROM device_account_state WHERE device_code=?")
    .get(deviceCode) as AccountStateRow | undefined;
}

/** 会话键有两种写法 `S:<账号>_<对方>` / `S:<对方>_<账号>`，逐个账号试出对方 id。 */
function peerFor(conversationId: string, accounts: string[]): string {
  for (const account of accounts) {
    if (!account) continue;
    const peer = directRecipientPeer(account, conversationId);
    if (peer) return peer;
  }
  return "";
}

/** 毫秒时间戳 / ISO / SQLite `YYYY-MM-DD HH:MM:SS`（UTC）统一成毫秒。 */
function toMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value !== "string" || !value.trim()) return undefined;
  const raw = value.trim();
  // CURRENT_TIMESTAMP 写的是 UTC 但不带时区，直接 Date.parse 会被当本地时间。
  const normalized = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(raw) ? `${raw.replace(" ", "T")}Z` : raw;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function conversationsOf(db: DatabaseSync, deviceCode: string): ConversationRow[] {
  return db.prepare(`SELECT c.nickname,c.account_id,c.tenant_id,c.last_msg_at,
      coalesce(nullif(c.external_conversation_id,''), bc.contact_id) AS conversation_id
    FROM agent_conversations c
    LEFT JOIN bridge_contacts bc ON bc.device_code=c.device_code AND bc.customer_id=c.customer_id
    WHERE c.device_code=?`).all(deviceCode) as unknown as ConversationRow[];
}

/**
 * 心跳里调用：account_id 变化时执行「换号四件事」。
 *
 * 空串不处理（客户端还没登录完成，上报空账号是常态，不能当成换号）；
 * 没有历史记录只登记，不算换号；抛错交给调用方兜住，绝不能让心跳失败。
 */
export function handleAccountSwitch(db: DatabaseSync, deviceCode: string, accountId: string): AccountSwitchResult {
  const next = (accountId ?? "").trim();
  const idle: AccountSwitchResult = { switched: false, cancelled: 0, baselined: 0 };
  if (!next) return idle;

  const state = readState(db, deviceCode);
  if (!state || !state.account_id) {
    // 首次上线（或上次记录为空）：只登记当前账号，不动任何队列和历史。
    db.prepare(`INSERT INTO device_account_state(device_code,account_id,switched_at,baseline_until,updated_at)
      VALUES (?,?,0,0,CURRENT_TIMESTAMP)
      ON CONFLICT(device_code) DO UPDATE SET account_id=excluded.account_id,updated_at=CURRENT_TIMESTAMP`)
      .run(deviceCode, next);
    return idle;
  }
  if (state.account_id === next) return idle;

  const now = Date.now();
  db.exec("BEGIN IMMEDIATE");
  try {
    // ① 旧账号的待发指令一律作废：新账号领到就是发错人。
    const cancelled = Number(db.prepare(
      `UPDATE bridge_commands SET status='failed',error=?
       WHERE device_code=? AND status IN ('queued','claimed')`,
    ).run(ACCOUNT_SWITCH_CANCEL_REASON, deviceCode).changes);

    // ② 旧账号语境的队列全部清空。
    db.prepare("DELETE FROM device_pending_snapshot WHERE device_code=?").run(deviceCode);
    db.prepare("DELETE FROM client_reply_queue WHERE device_code=?").run(deviceCode);
    db.prepare("UPDATE client_reply_controls SET status='expired',reason='企微账号已切换',completed_at=? WHERE device_code=? AND status='pending'").run(now,deviceCode);
    db.prepare("DELETE FROM agent_catchup_dismissed WHERE device_code=?").run(deviceCode);

    // ③ 换号那一刻库里已有的会话 = 接手前的历史客户。
    const device = db.prepare("SELECT tenant_id FROM bridge_devices WHERE device_code=?").get(deviceCode) as
      { tenant_id?: number } | undefined;
    const tenant = Number(device?.tenant_id ?? 1) || 1;
    db.prepare("INSERT OR IGNORE INTO old_customer_baselines(tenant_id,account_id,received_at) VALUES (?,?,?)")
      .run(tenant, next, now);
    const add = db.prepare(
      "INSERT OR IGNORE INTO old_customer_members(tenant_id,account_id,conversation_id,nickname) VALUES (?,?,?,?)",
    );
    let baselined = 0;
    for (const conversation of conversationsOf(db, deviceCode)) {
      const peer = peerFor(String(conversation.conversation_id ?? ""), [
        String(conversation.account_id ?? ""),
        state.account_id,
        next,
      ]);
      if (!peer) continue;
      const saved = add.run(tenant, next, `S:${next}_${peer}`, String(conversation.nickname || peer));
      baselined += Number(saved.changes);
    }

    // ④ 开基线窗口，接住客户端换号后重新扫描上报的历史会话。
    db.prepare(`UPDATE device_account_state
      SET account_id=?,switched_at=?,baseline_until=?,updated_at=CURRENT_TIMESTAMP WHERE device_code=?`)
      .run(next, now, now + SWITCH_BASELINE_WINDOW_MS, deviceCode);

    db.exec("COMMIT");
    return { switched: true, cancelled, baselined };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * 消息入库后调用：基线窗口内、且消息时间早于切换时刻的会话，补标老客户。
 *
 * 这些会话是换号后才进库的（客户端重新扫描上报），内容却属于旧账，
 * 必须在 AI 回复之前拦下来。已有老客户记录不覆盖（INSERT OR IGNORE），
 * 运营手工放开过的 allowed=1 不能被一条历史消息重新按回去。
 */
export function markOldIfBaseline(
  db: DatabaseSync,
  deviceCode: string,
  customerId: number,
  msgTime?: number | string | null,
): boolean {
  const state = readState(db, deviceCode);
  if (!state || !state.account_id) return false;
  const switchedAt = Number(state.switched_at);
  if (!switchedAt || Number(state.baseline_until) <= Date.now()) return false;

  const conversation = db.prepare(`SELECT c.nickname,c.account_id,c.tenant_id,c.last_msg_at,
      coalesce(nullif(c.external_conversation_id,''), bc.contact_id) AS conversation_id
    FROM agent_conversations c
    LEFT JOIN bridge_contacts bc ON bc.device_code=c.device_code AND bc.customer_id=c.customer_id
    WHERE c.device_code=? AND c.customer_id=?`).get(deviceCode, customerId) as ConversationRow | undefined;
  if (!conversation) return false;

  const at = toMs(msgTime) ?? toMs(conversation.last_msg_at);
  if (at === undefined || at >= switchedAt) return false;

  const peer = peerFor(String(conversation.conversation_id ?? ""), [
    String(conversation.account_id ?? ""),
    state.account_id,
  ]);
  if (!peer) return false;

  const tenant = Number(conversation.tenant_id ?? 1) || 1;
  db.prepare("INSERT OR IGNORE INTO old_customer_baselines(tenant_id,account_id,received_at) VALUES (?,?,?)")
    .run(tenant, state.account_id, switchedAt);
  const saved = db.prepare(
    "INSERT OR IGNORE INTO old_customer_members(tenant_id,account_id,conversation_id,nickname) VALUES (?,?,?,?)",
  ).run(tenant, state.account_id, `S:${state.account_id}_${peer}`, String(conversation.nickname || peer));
  return Number(saved.changes) === 1;
}
