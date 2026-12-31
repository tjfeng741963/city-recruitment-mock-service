import { replyModePending } from "../dify/reply-mode-transition.js";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { DIFY_GROUP_NOTIFICATION_PREFIX, deviceInviteGroupBinding, ensureGroupConversation, resolveDeviceInviteGroup } from "../../shared/invite-group.js";
import type { MessageChannelProvider, OutboundMessageInput, OutboundMessageResult } from "./message-channel-provider.js";
import { NOOP_NOTIFIER, type StreamNotifier } from "./stream-events.js";
import { foregroundMessageWaiting, mainReplyBusy, nextDelayedJobAnswer, nextRegistrationRecovery, noteRecontactCapability, queueDueRecontact, reconcileRecontact, recontactCommandInfo, revokeRecontactDevice } from "../recontact/recontact.js";
import { optionalRecontact } from "../recontact/recontact-effect.js";
import { appointmentCommandValid, completeAppointmentRemark } from "../agent/appointment-dispatch.js";
import { buildArchiveNoticeLine } from "../agent/archive-notify.js";
import { isAssignedCloudAgent } from "../agent/cloud-agent-assignment.js";
import { accountPaused } from "../agent/reply-owner.js";
import { nextSkippedConfirmation, nextWitnessedAppointment, recoverMissingGroupNotices, recoveredGroupNoticeIsCurrent } from "../agent/appointment-group-recovery.js";
import { APPLICANT_GROUP_PREFIX, applicantNoticeIsCurrent } from "../agent/multi-applicant-registration.js";
import { MANUAL_ATTACHMENT_ABANDONED, manualAttachmentCurrent } from "../agent/conversation-attachments.js";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export class BridgeError extends Error {
  constructor(message: string, readonly statusCode = 409) { super(message); }
}
interface BridgeDevice { device_code: string; account_id: string; state: string; heartbeat_at: number; client_commit: string }
export interface BridgeCommand {
  id: string; device_code: string; customer_id: number; contact_id: string; content: string;
  status: string; lease_token: string; message_id: string; simulated: number; idempotency_key: string;
  created_at: number;
  /** 群通知退避：下次可领取时间与已重试次数（迁移 078）。 */
  retry_at: number; retry_count: number;
  /** message（默认，发消息）| refresh_login_qr（让客户端刷新登录二维码） */
  kind: string;
  attachment_json: string | null;
  after_command_id: string | null;
  error: string;
}
export const commandSource = (command: Pick<BridgeCommand, "idempotency_key">) => command.idempotency_key.endsWith(":reply")
  ? command.idempotency_key.slice(0, -6) + ":outbound" : command.idempotency_key + ":outbound";
const normalizedText = (text: string) => text.replace(/\r\n?/g, "\n").trim();
const isDifyReminder = (command: BridgeCommand) => command.idempotency_key.startsWith("followup:") && command.idempotency_key.endsWith(":dify");
const isApplicantGroupNotice = (command: BridgeCommand) => command.idempotency_key.startsWith(APPLICANT_GROUP_PREFIX);
const isAgentGroupNotice = (command: BridgeCommand) => command.idempotency_key.startsWith("group-notify:") || isApplicantGroupNotice(command);
const isAttachment = (command: BridgeCommand) => command.kind === "manual_attachment" || command.kind === "appointment_location";
const isManualMedia = (command: BridgeCommand) => isAttachment(command) && JSON.parse(command.attachment_json ?? "{}").kind !== "text";

export class DeviceBridgeStore {
  constructor(private readonly db: DatabaseSync, private readonly now: () => number = Date.now,
    private readonly notifier: StreamNotifier = NOOP_NOTIFIER) {}

  enabled(code: string): boolean {
    return Boolean(this.db.prepare("SELECT id FROM agent_devices WHERE json_extract(data_json,'$.device_code')=? AND status='enabled'").get(code));
  }
  pair(code: string): string {
    const device = this.db.prepare("SELECT tenant_id FROM agent_devices WHERE json_extract(data_json,'$.device_code')=? AND status='enabled'").get(code);
    if (!device) throw new BridgeError("Enabled device not found", 404);
    const token = randomBytes(32).toString("hex");
    const pending = this.db.prepare("SELECT * FROM bridge_commands WHERE device_code=? AND status IN ('claimed','queued')").all(code) as unknown as BridgeCommand[];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(`INSERT INTO bridge_devices(device_code,token_hash,tenant_id) VALUES (?,?,?)
        ON CONFLICT(device_code) DO UPDATE SET token_hash=excluded.token_hash,state='offline',heartbeat_at=0`).run(code, digest(token),device.tenant_id);
      this.db.prepare("UPDATE reply_mode_transition SET client_at=0,client_ready=0 WHERE device_code=?").run(code);
      this.db.prepare("DELETE FROM windows_runtime_health WHERE device_code=?").run(code);
      // Rotating credentials cannot silently replay commands that may have been sent.
      for (const command of pending) {
        command.status = command.status === "claimed" ? "unknown" : "failed";
        this.db.prepare("UPDATE bridge_commands SET status=? WHERE id=?").run(command.status, command.id);
        this.applyUnconfirmed(command, command.status as "unknown" | "failed");
      }
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    for (const command of pending) this.notifyUnconfirmed(command);
    return token;
  }
  expireClaims(code: string): void {
    const now = this.now();
    const expired = this.db.prepare("SELECT * FROM bridge_commands WHERE device_code=? AND status='claimed' AND lease_until<=?")
      .all(code, now) as unknown as BridgeCommand[];
    const abandoned = this.db.prepare(`SELECT c.* FROM bridge_commands c LEFT JOIN bridge_commands p ON p.id=c.after_command_id
      LEFT JOIN bridge_devices d ON d.device_code=c.device_code WHERE c.device_code=? AND c.kind='manual_attachment' AND c.status='queued'
      AND (max(c.created_at,COALESCE(c.retry_at,0))<=? OR json_extract(c.attachment_json,'$.account_id')<>COALESCE(d.account_id,'') OR p.status IN ('failed','unknown') OR p.simulated=1)`)
      .all(code, now - 10 * 60_000) as unknown as BridgeCommand[];
    if (!expired.length && !abandoned.length) return;
    const settled: BridgeCommand[] = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const command of expired) {
        if (!this.db.prepare("UPDATE bridge_commands SET status='unknown' WHERE id=? AND status='claimed' AND lease_until<=?")
          .run(command.id, now).changes) continue;
        this.applyUnconfirmed(command, "unknown");
        command.status = "unknown";
        settled.push(command);
      }
      for (const command of abandoned) {
        if (this.command(command.id)?.status !== "queued") continue;
        this.applyReceipt(command, "failed", "", false);
        command.status = "failed";
        command.error = MANUAL_ATTACHMENT_ABANDONED;
        this.db.prepare("UPDATE bridge_commands SET error=? WHERE id=?").run(command.error, command.id);
        settled.push(command);
      }
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    for (const command of settled) this.notifyUnconfirmed(command);
  }
  private notifyUnconfirmed(command: BridgeCommand): void {
    this.notifier.commandUpdated(command.device_code, {
      id: command.id, customer_id: command.customer_id, status: command.status,
      error: command.error || (command.status === "unknown" ? "Device outcome unknown; manual review required" : "Device reported delivery failure"),
    });
  }
  private applyUnconfirmed(command: BridgeCommand, status: "unknown" | "failed"): void {
    this.db.prepare("UPDATE agent_messages SET status=? WHERE source_event_id=? AND direction='outbound'").run(status, commandSource(command));
    this.db.prepare("UPDATE message_deliveries SET status=?,last_error=?,next_retry_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE event_id=?")
      .run(status === "unknown" ? "sending" : "failed",
        status === "unknown" ? "Device outcome unknown; manual review required" : "Device reported delivery failure", command.idempotency_key);
  }
  /**
   * 群通知暂时发不出去时留在队列里等群恢复，而不是直接判死。
   * 退避 30 秒 / 2 分钟 / 10 分钟；已重试 3 次仍失败才落 failed，
   * 让运营在登记页看到「待重发」而不是误以为已经通知过。
   */
  private deferGroupNotice(command: BridgeCommand, now: number, reason: string): void {
    const retries = Number(command.retry_count ?? 0);
    if (retries >= 3) {
      this.db.prepare("UPDATE bridge_commands SET status='failed',retry_count=?,error=? WHERE id=? AND status='queued'")
        .run(retries, reason, command.id);
      return;
    }
    const backoff = [30_000, 120_000, 600_000][retries] ?? 600_000;
    this.db.prepare("UPDATE bridge_commands SET retry_at=?,retry_count=?,error=? WHERE id=? AND status='queued'")
      .run(now + backoff, retries + 1, reason, command.id);
  }
  private refreshConversationPreview(code: string, customerId: number): void {
    // A late observation can correct a receipt's provisional send time backwards.
    const latest = this.db.prepare("SELECT content,created_at FROM agent_messages WHERE device_code=? AND customer_id=? ORDER BY julianday(created_at) DESC,id DESC LIMIT 1")
      .get(code, customerId) as { content: string; created_at: string } | undefined;
    if (latest) this.db.prepare("UPDATE agent_conversations SET last_msg=?,last_msg_at=?,updated_at=CURRENT_TIMESTAMP WHERE device_code=? AND customer_id=? AND (last_msg IS NOT ? OR last_msg_at IS NOT ?)")
      .run(latest.content, latest.created_at, code, customerId, latest.content, latest.created_at);
  }
  authenticate(code: string, token: string): boolean {
    const row = this.db.prepare("SELECT token_hash FROM bridge_devices WHERE device_code=?").get(code) as { token_hash: string } | undefined;
    return Boolean(row && timingSafeEqual(Buffer.from(row.token_hash, "hex"), Buffer.from(digest(token), "hex")));
  }
  status(code: string): BridgeDevice | null {
    const row = this.db.prepare("SELECT device_code,account_id,state,heartbeat_at,client_commit FROM bridge_devices WHERE device_code=?").get(code) as unknown as BridgeDevice | undefined;
    if (!row) return null;
    return { ...row, state: row.state === "online" && this.now() - row.heartbeat_at > 60_000 ? "offline" : row.state };
  }
  runtimeHealth(code: string) {
    const row = this.db.prepare("SELECT * FROM windows_runtime_health WHERE device_code=?").get(code) as {
      observed_at: number; wecom_available: number; reply_ready: number; reason: string; sync_state: string; backlog: number;
    } | undefined;
    if (!row) return null;
    const connected = this.now() - row.observed_at <= 60_000;
    return {
      connected, wecom_available: connected && Boolean(row.wecom_available),
      reply_ready: connected && Boolean(row.reply_ready),
      reason: connected ? row.reason : "heartbeat_timeout",
      sync: connected ? row.sync_state : "unknown", backlog: row.backlog,
    };
  }

  clearRuntimeHealth(code: string) {
    this.db.prepare("DELETE FROM windows_runtime_health WHERE device_code=?").run(code);
  }

  reportIdentityConflict(code: string, observed: string) {
    this.heartbeat(code, "offline");
    this.updateRuntimeHealth(code, {
      reason: "identity_conflict", observed_account_tail: /^\d{4,}$/.test(observed) ? observed.slice(-4) : "",
    });
  }

  receptionBlock(code: string) {
    const row = this.db.prepare("SELECT * FROM device_reception_blocks WHERE device_code=?").get(code);
    if (!row || this.now() - Number(row.last_seen_ms) > 60_000) return null;
    return {
      reason: String(row.reason), observed_tail: String(row.observed_tail),
      seconds: Math.max(0, Math.floor((this.now() - Number(row.since_ms)) / 1000)),
    };
  }

  identityBlocked(code: string) {
    return !!this.db.prepare("SELECT 1 FROM device_reception_blocks WHERE device_code=? AND reason='identity_conflict'").get(code);
  }

  updateRuntimeHealth(code: string, value: unknown): void {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const data = value as Record<string, unknown>;
    const reasons = ["ready", "starting", "loop_stalled", "authorization", "wechat_login",
      "wechat_unavailable", "desktop_unavailable", "identity_conflict", "recipient_picker_open", "reply_paused", "auto_send_failed",
      // 运营在网页按了账号级急停：客户端仍能扫描入库，只是不生成/发送回复。
      // 单独成一个值，看板才能把「主动暂停」和「故障停摆」区分开。
      "account_paused",
      // 模型账号余额不足：客户端与企微都正常，卡在生成这一步。
      // 单独成一个值，看板才能区分「欠费」和「故障」。
      "llm_balance",
      // 保留旧客户端的会话级核验告警。客户端在领取前独立检查桌面。
      "recipient_blocked"];
    const reason = typeof data.reason === "string" && reasons.includes(data.reason) ? data.reason : "reply_paused";
    const sync = typeof data.sync === "string" && ["unknown", "current", "catching_up", "error"].includes(data.sync) ? data.sync : "unknown";
    const backlog = typeof data.backlog === "number" && Number.isSafeInteger(data.backlog)
      ? Math.max(0, Math.min(1_000_000, data.backlog)) : 0;
    const old = this.runtimeHealth(code);
    const available = data.wecom_available === true;
    const ready = available && data.reply_ready === true && reason === "ready";
    this.db.prepare("INSERT INTO windows_runtime_health VALUES (?,?,?,?,?,?,?) ON CONFLICT(device_code) DO UPDATE SET observed_at=excluded.observed_at,wecom_available=excluded.wecom_available,reply_ready=excluded.reply_ready,reason=excluded.reason,sync_state=excluded.sync_state,backlog=excluded.backlog")
      .run(code, this.now(), Number(available), Number(ready), reason, sync, backlog);
    const blocked = reason === "identity_conflict" || reason === "recipient_picker_open";
    if (blocked) {
      const tail = reason === "identity_conflict" && typeof data.observed_account_tail === "string"
        && /^\d{4}$/.test(data.observed_account_tail) ? data.observed_account_tail : "";
      const now = this.now();
      this.db.prepare(`INSERT INTO device_reception_blocks(device_code,reason,observed_tail,since_ms,last_seen_ms)
        VALUES (?,?,?,?,?) ON CONFLICT(device_code) DO UPDATE SET reason=excluded.reason,
        observed_tail=excluded.observed_tail,last_seen_ms=excluded.last_seen_ms,
        since_ms=CASE WHEN reason=excluded.reason AND observed_tail=excluded.observed_tail
          AND last_seen_ms>=excluded.last_seen_ms-60000 THEN since_ms ELSE excluded.since_ms END`)
        .run(code, reason, tail, now, now);
    } else {
      this.db.prepare("DELETE FROM device_reception_blocks WHERE device_code=?").run(code);
    }
    if ((blocked && old?.reason !== reason) || (old && old.reply_ready !== ready)) {
      const state = ready ? "online" : "offline";
      const transition = ready ? "reply_ready" : reason;
      this.db.prepare("INSERT INTO device_events(device_code,event_type,reason,created_at) VALUES (?,?,?,?)")
        .run(code, state, transition, new Date(this.now()).toISOString());
      this.notifier.deviceUpdated(code, state, transition);
    }
  }

  heartbeat(code: string, state: "online" | "offline" | "scanning", accountId = "", commit = ""): void {
    const device = this.status(code);
    if (!device) throw new BridgeError("Device not paired", 404);
    if (state === "online" && !accountId) throw new BridgeError("Logged-in account id is required", 422);
    // 外部心跳在写入前核对原绑定，内部迁移仍保留旧账号清理逻辑。
    const previousAccount = device.account_id ?? "";
    const rebound = Boolean(accountId && previousAccount && accountId !== previousAccount);
    // status() 返回的是生效状态（超时的 online 已折算成 offline），所以这里
    // 的“变化”与路由层观察到的一致：设备重复上报同一状态时既不落流水也不推送。
    const changed = device.state !== state;
    // client_commit 只在客户端真的报了才覆盖：旧版客户端不带这个字段，
    // 不能因为一次心跳就把已知版本抹成空。
    this.db.prepare("UPDATE bridge_devices SET state=?,heartbeat_at=?,"
      + "account_id=CASE WHEN ?<>'' THEN ? ELSE account_id END,"
      + "client_commit=CASE WHEN ?<>'' THEN ? ELSE client_commit END WHERE device_code=?")
      .run(state, this.now(), accountId, accountId, commit, commit, code);
    if (rebound) {
      revokeRecontactDevice(this.db,code,this.now());
      this.db.prepare("INSERT INTO device_events(device_code,event_type,reason,created_at) VALUES (?,?,?,?)")
        .run(code, "account_rebound", `${previousAccount}->${accountId}`, new Date(this.now()).toISOString());
      this.db.prepare("DELETE FROM device_group_chats WHERE device_code=?").run(code);
      this.db.prepare("UPDATE device_group_snapshots SET synced_at=0 WHERE device_code=?").run(code);
    }
    if (changed) {
      // 掉线事件流水：推送节流以它为基准，重启不丢。
      this.db.prepare("INSERT INTO device_events(device_code,event_type,reason,created_at) VALUES (?,?,?,?)")
        .run(code, state, "reported", new Date(this.now()).toISOString());
      this.notifier.deviceUpdated(code, state, "reported");
    }
    // The admin UI (GET /api/v1/agent/devices) reads online/last_online from
    // agent_devices.data_json, not from bridge_devices — mirror each heartbeat
    // there so the Vue device dot follows the bridge state.
    this.syncAgentDevice(code, state === "online");
  }

  /**
   * 保存客户端心跳附带的待发快照（迁移 079）。
   *
   * 整表替换而不是追加：快照代表「此刻本机队列」，客户端每次上报都是全量；
   * 追加会让已发出去的条目永远留在网页上。字段非法时只跳过该条或截断，
   * 因为这是心跳的旁路数据，不能反过来让心跳失败（老客户端还要靠心跳在线）。
   */
  savePendingSnapshot(code: string, items: unknown): void {
    const list = Array.isArray(items) ? items.slice(0, 20) : [];
    const seen = new Set<string>();
    const rows: Array<{ conv_id: string; nickname: string; preview: string; queued_at: number; error: string }> = [];
    for (const item of list) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const data = item as Record<string, unknown>;
      const convId = typeof data.conv_id === "string" ? data.conv_id.trim().slice(0, 200) : "";
      // 同一会话重复会让主键冲突、整批回滚；按客户端给的倒序保留最新一条。
      if (!convId || seen.has(convId)) continue;
      seen.add(convId);
      rows.push({
        conv_id: convId,
        nickname: typeof data.nickname === "string" ? data.nickname.trim().slice(0, 100) : "",
        preview: typeof data.preview === "string" ? data.preview.slice(0, 60) : "",
        queued_at: typeof data.queued_at === "number" && Number.isSafeInteger(data.queued_at) && data.queued_at > 0
          ? data.queued_at : 0,
        error: typeof data.error === "string" ? data.error.slice(0, 200) : "",
      });
    }
    const capturedAt = this.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM device_pending_snapshot WHERE device_code=?").run(code);
      const insert = this.db.prepare(`INSERT INTO device_pending_snapshot
        (device_code,conv_id,nickname,preview,queued_at,error,captured_at) VALUES (?,?,?,?,?,?,?)`);
      for (const row of rows) insert.run(code, row.conv_id, row.nickname, row.preview, row.queued_at, row.error, capturedAt);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  /**
   * 心跳超时清扫：把 `state='online'` 且超过 60s 没有心跳的设备条件 UPDATE 成
   * offline。只有 rowcount>0 的行才落 device_events(reason='heartbeat_timeout')
   * 并计入返回列表——重复扫描天然幂等，不会重复推送。调用方（server.ts 定时器）
   * 负责对扫到的设备逐个 notifier.deviceUpdated(code, "offline")。
   */
  sweepStale(): string[] {
    const cutoff = this.now() - 60_000;
    const stale = this.db.prepare("SELECT device_code FROM bridge_devices WHERE state='online' AND heartbeat_at<?")
      .all(cutoff) as unknown as Array<{ device_code: string }>;
    if (!stale.length) return [];
    const swept: string[] = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const { device_code } of stale) {
        const flipped = this.db.prepare("UPDATE bridge_devices SET state='offline' WHERE device_code=? AND state='online' AND heartbeat_at<?")
          .run(device_code, cutoff);
        if (flipped.changes) {
          swept.push(device_code);
          this.db.prepare("INSERT INTO device_events(device_code,event_type,reason,created_at) VALUES (?,'offline','heartbeat_timeout',?)")
            .run(device_code, new Date(this.now()).toISOString());
        }
      }
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    for (const code of swept) this.syncAgentDevice(code, false);
    return swept;
  }

  private syncAgentDevice(code: string, online: boolean): void {
    const row = this.db.prepare("SELECT id,data_json FROM agent_devices WHERE json_extract(data_json,'$.device_code')=?").get(code) as { id: number; data_json: string } | undefined;
    if (!row) return;
    const data = JSON.parse(row.data_json || "{}") as Record<string, unknown>;
    data.online = online;
    if (online) data.last_online = new Date(this.now()).toISOString();
    this.db.prepare("UPDATE agent_devices SET data_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(JSON.stringify(data), row.id);
  }

  /**
   * 保存企微登录二维码截图（每个设备只留最新一张）。
   *
   * 为什么按 device_code 覆盖而不是追加：二维码约 2 分钟刷新一次，历史帧对
   * 扫码者毫无用处；一张 PNG base64 几百 KB，留着会让 SQLite 迅速膨胀。
   */
  saveLoginQr(code: string, imageB64: string, width: number, height: number, capturedAt: string): void {
    if (!this.enabled(code)) throw new BridgeError("Enabled device not found", 404);
    this.db.prepare(`INSERT INTO device_login_qr(device_code,image_b64,width,height,captured_at,updated_at)
      VALUES (?,?,?,?,?,CURRENT_TIMESTAMP)
      ON CONFLICT(device_code) DO UPDATE SET image_b64=excluded.image_b64,width=excluded.width,
        height=excluded.height,captured_at=excluded.captured_at,updated_at=CURRENT_TIMESTAMP`)
      .run(code, imageB64, Math.max(0, Math.trunc(width)), Math.max(0, Math.trunc(height)), capturedAt);
  }

  /** 读最新二维码；没有返回 null（网页据此显示「正在等设备上传」）。 */
  loginQr(code: string): { image_b64: string; width: number; height: number; captured_at: string; updated_at: string } | null {
    const row = this.db.prepare("SELECT image_b64,width,height,captured_at,updated_at FROM device_login_qr WHERE device_code=?")
      .get(code) as { image_b64: string; width: number; height: number; captured_at: string; updated_at: string } | undefined;
    return row ?? null;
  }

  /** 登录恢复后清掉残留二维码，避免网页继续显示已经失效的旧图。 */
  clearLoginQr(code: string): void {
    this.db.prepare("DELETE FROM device_login_qr WHERE device_code=?").run(code);
  }

  /** 分配一个新的客户编号。
   *
   * 只统计整数 customer_id：群聊会话的 customer_id 是字符串（如「预约报名群」），
   * 一旦混进来，SQLite 的 MAX() 会返回文本（TEXT 类型排序高于 INTEGER），
   * 再 +1 得到 1，与已有客户撞 UNIQUE(device_code,customer_id)，整条上报 500。
   * 2026-11-26 生产上 64 条消息就是这样卡了两天（客户端遇 500 会 break 整个队列）。
   */
  private allocateCustomerId(): number {
    const row = this.db.prepare(`SELECT MAX(value) AS id FROM (
      SELECT MAX(customer_id) value FROM agent_conversations WHERE typeof(customer_id)='integer' UNION ALL
      SELECT MAX(customer_id) FROM bridge_contacts WHERE typeof(customer_id)='integer' UNION ALL
      SELECT 0)`).get() as { id: number | null } | undefined;
    return Number(row?.id ?? 0) + 1;
  }

  contact(code: string, contactId: string, nickname: string): number {
    const existing = this.db.prepare("SELECT customer_id FROM bridge_contacts WHERE device_code=? AND contact_id=?").get(code, contactId) as { customer_id: number } | undefined;
    if (existing) {
      // 老会话的 external_conversation_id 是空的，顺手补上：8090 推档案要靠它定位
      this.db.prepare("UPDATE agent_conversations SET external_conversation_id=? WHERE device_code=? AND customer_id=? AND (external_conversation_id IS NULL OR external_conversation_id='')")
        .run(contactId, code, existing.customer_id);
      return existing.customer_id;
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const customerId = this.allocateCustomerId();
      const deviceRow = this.db.prepare(
        "SELECT tenant_id, account_id FROM bridge_devices WHERE device_code=?",
      ).get(code) as { tenant_id?: number; account_id?: string } | undefined;
      const tenant = deviceRow?.tenant_id ?? 1;
      // 开场「已发」按企微账号归档（迁移 071）：新会话一建就把账号写进去。
      // 设备还没上报账号时，从会话键 S:<account>_<contact> 解析兜底。
      const accountId = String(deviceRow?.account_id || "")
        || (/^S:(\d+)_/.exec(String(contactId)) || [])[1] || "";
      this.db.prepare("INSERT INTO bridge_contacts(device_code,contact_id,customer_id,nickname,tenant_id) VALUES (?,?,?,?,?)").run(code, contactId, customerId, nickname, tenant);
      this.db.prepare("INSERT INTO agent_conversations(device_code,customer_id,nickname,external_conversation_id,tenant_id,account_id) VALUES (?,?,?,?,?,?)").run(code, customerId, nickname, contactId, tenant, accountId);
      this.db.exec("COMMIT");
      return customerId;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  inboundEvent(code: string, eventId: string, contactId: string, content: string): string {
    const hash = digest(JSON.stringify([contactId, content]));
    const old = this.db.prepare("SELECT content_hash FROM bridge_inbound WHERE device_code=? AND event_id=?").get(code, eventId) as { content_hash: string } | undefined;
    if (old && old.content_hash !== hash) throw new BridgeError("Inbound event id was reused with different content");
    this.db.prepare("INSERT OR IGNORE INTO bridge_inbound(device_code,event_id,content_hash) VALUES (?,?,?)").run(code, eventId, hash);
    return `bridge-inbound:${digest(JSON.stringify([code, eventId]))}`;
  }
  observeOutbound(code: string, eventId: string, contactId: string, content: string, nickname: string, sentAt?: string) {
    const hash = digest(JSON.stringify([contactId, content, sentAt ?? null]));
    const old = this.db.prepare("SELECT content_hash,source_event_id FROM bridge_outbound WHERE device_code=? AND event_id=?")
      .get(code, eventId) as { content_hash: string; source_event_id: string } | undefined;
    if (old && old.content_hash !== hash) throw new BridgeError("Outbound event id was reused with different content");
    const customerId = this.contact(code, contactId, nickname);
    if (old) return { customer_id: customerId, source_event_id: old.source_event_id, created: false };

    const command = this.db.prepare("SELECT * FROM bridge_commands WHERE device_code=? AND message_id=? AND status='succeeded' AND simulated=0")
      .get(code, eventId) as unknown as BridgeCommand | undefined;
    const recontact = command?.kind === "recontact" ? recontactCommandInfo(this.db,command.id) : undefined;
    const media = recontact?.recontact_kind === "image" || recontact?.recontact_kind === "video";
    if (command && (command.contact_id !== contactId || (!media && !isManualMedia(command) && normalizedText(command.content) !== normalizedText(content)))) {
      throw new BridgeError("Observed message conflicts with command receipt");
    }
    const sourceEventId = command && !recontact ? commandSource(command) : `bridge-outbound:${digest(JSON.stringify([code, eventId]))}`;
    const stamp = sentAt ?? new Date(this.now()).toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT INTO bridge_outbound(device_code,event_id,contact_id,content_hash,source_event_id) VALUES (?,?,?,?,?)")
        .run(code, eventId, contactId, hash, sourceEventId);
      const tenant = this.db.prepare("SELECT tenant_id FROM agent_conversations WHERE device_code=? AND customer_id=?").get(code,customerId)?.tenant_id ?? 1;
      const inserted = this.db.prepare("INSERT OR IGNORE INTO agent_messages(device_code,customer_id,direction,content,status,created_at,source_event_id,tenant_id) VALUES (?,?,'outbound',?,'sent',?,?,?)")
        .run(code, customerId, content, stamp, sourceEventId,tenant);
      if (command && sentAt) {
        this.db.prepare("UPDATE agent_messages SET created_at=? WHERE source_event_id=? AND direction='outbound'").run(stamp, sourceEventId);
        this.refreshConversationPreview(code, customerId);
      } else this.db.prepare("UPDATE agent_conversations SET last_msg=?,last_msg_at=?,updated_at=CURRENT_TIMESTAMP WHERE device_code=? AND customer_id=? AND (last_msg_at IS NULL OR julianday(last_msg_at)<=julianday(?))")
        .run(content, stamp, code, customerId, stamp);
      this.db.exec("COMMIT");
      return { customer_id: customerId, source_event_id: sourceEventId, created: Number(inserted.changes) === 1 };
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  enqueue(input: OutboundMessageInput, { queueWhileOffline = false, attachmentJson = null, afterCommandId = null }: {
    queueWhileOffline?: boolean; attachmentJson?: string | null; afterCommandId?: string | null;
  } = {}): BridgeCommand {
    const old = this.db.prepare("SELECT * FROM bridge_commands WHERE device_code=? AND idempotency_key=?").get(input.deviceCode, input.idempotencyKey) as unknown as BridgeCommand | undefined;
    if (old) {
      if (old.customer_id !== input.customerId || old.content !== input.content || old.attachment_json !== attachmentJson || old.after_command_id !== afterCommandId) throw new BridgeError("Bridge idempotency conflict");
      return old;
    }
    if (!this.enabled(input.deviceCode) || (!queueWhileOffline && this.status(input.deviceCode)?.state !== "online")) throw new BridgeError("Message device is offline");
    const mapping = this.db.prepare("SELECT contact_id FROM bridge_contacts WHERE device_code=? AND customer_id=?").get(input.deviceCode, input.customerId) as { contact_id: string } | undefined;
    if (!mapping) throw new BridgeError("Contact mapping required");
    const id = randomUUID();
    this.db.prepare("INSERT INTO bridge_commands(id,device_code,customer_id,contact_id,content,idempotency_key,created_at,kind,attachment_json,after_command_id) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(id, input.deviceCode, input.customerId, mapping.contact_id, input.content, input.idempotencyKey, this.now(),
        attachmentJson ? "manual_attachment" : "message", attachmentJson, afterCommandId);
    return this.command(id)!;
  }
  /**
   * 登录二维码刷新指令（2026-11-23）。
   *
   * 网页点「刷新二维码」时调用：写一条无正文、无联系人的指令，客户端领到后
   * 点企微登录窗的「刷新」，再立即截一帧新码上传。
   *
   * 为什么需要 kind：这条指令不发给任何客户，不能走 enqueue（它要求
   * bridge_contacts 映射）。kind 让客户端明确分支，也避免老客户端把空
   * content 当消息发出去。
   *
   * 幂等窗口默认 60 秒：同一设备一分钟内重复点只入队一条，防止连点把
   * 指令队列刷满。
   */
  enqueueRefreshQr(code: string, windowMs = 60_000): { command: BridgeCommand; created: boolean } {
    if (!this.enabled(code)) throw new BridgeError("Device disabled");
    const key = `refresh-qr:${Math.floor(this.now() / windowMs)}`;
    const find = () =>
      this.db.prepare("SELECT * FROM bridge_commands WHERE device_code=? AND idempotency_key=?")
        .get(code, key) as unknown as BridgeCommand | undefined;
    const old = find();
    if (old) return { command: old, created: false };
    const id = randomUUID();
    try {
      this.db.prepare(
        `INSERT INTO bridge_commands(id,device_code,customer_id,contact_id,content,idempotency_key,kind,created_at)
         VALUES (?,?,0,'','',?, 'refresh_login_qr',?)`,
      ).run(id, code, key, this.now());
    } catch {
      // 并发点两次：唯一约束会挡下第二条，直接读回第一条
      const raced = find();
      if (raced) return { command: raced, created: false };
      throw new BridgeError("Failed to enqueue refresh command");
    }
    return { command: this.command(id)!, created: true };
  }
  command(id: string): BridgeCommand | null {
    return this.db.prepare("SELECT * FROM bridge_commands WHERE id=?").get(id) as unknown as BridgeCommand ?? null;
  }

  /** 给客户设置备注（2026-11-25）。
   *
   * 走同一条指令队列，客户端领到后按 kind=set_remark 执行界面操作，
   * 与消息发送串行，不会抢焦点。payload 里带 name/remark，
   * conversation_id 用于回读校验（从 S:自己_对方 里取对方 id）。
   */
  enqueueSetRemark(code: string, payload: Record<string, unknown>): BridgeCommand {
    if (!this.enabled(code)) throw new BridgeError("Enabled device not found", 404);
    const id = randomUUID();
    this.db.prepare(
      `INSERT INTO bridge_commands(id,device_code,customer_id,contact_id,content,idempotency_key,kind,created_at)
       VALUES (?,?,0,'',?,?, 'set_remark',?)`,
    ).run(id, code, JSON.stringify(payload), `set-remark:${id}`, this.now());
    return this.command(id)!;
  }
  /** 设备上报的群聊清单整体替换（device_group_chats 表）。 */
  saveGroups(code: string, groups: Array<{ conv_id: string; name: string }>, accountId?: string): number {
    const device = this.status(code);
    if (accountId !== undefined && (!accountId || device?.account_id !== accountId || device.state !== "online")) {
      throw new BridgeError("Group snapshot does not match the current logged-in account");
    }
    if (accountId === undefined && this.groupSnapshot(code)) {
      throw new BridgeError("An account-bound group snapshot is required");
    }
    // Older clients cannot distinguish an empty group list from a failed read.
    if (!groups.length && accountId === undefined) return this.listGroups(code).length;
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM device_group_chats WHERE device_code=?").run(code);
      const stamp = this.now();
      const insert = this.db.prepare("INSERT INTO device_group_chats(device_code,conv_id,name,updated_at) VALUES (?,?,?,?)");
      for (const group of groups) {
        insert.run(code, group.conv_id, group.name, stamp);
      }
      if (accountId !== undefined) {
        this.db.prepare(`INSERT INTO device_group_snapshots(device_code,account_id,synced_at) VALUES (?,?,?)
          ON CONFLICT(device_code) DO UPDATE SET account_id=excluded.account_id,synced_at=excluded.synced_at`)
          .run(code, accountId, stamp);
      }
      this.db.exec("COMMIT");
      return groups.length;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  groupSnapshot(code: string): { account_id: string; synced_at: number } | undefined {
    return this.db.prepare("SELECT account_id,synced_at FROM device_group_snapshots WHERE device_code=?")
      .get(code) as { account_id: string; synced_at: number } | undefined;
  }

  groupSync(code: string) {
    const snapshot = this.groupSnapshot(code);
    if (!snapshot) {
      return { sync_state: this.listGroups(code).length ? "legacy" : "waiting", synced_at: null };
    }
    const current = this.status(code);
    if (!snapshot.synced_at || snapshot.account_id !== current?.account_id) {
      return { sync_state: "waiting", synced_at: null };
    }
    return { sync_state: current.state === "online" && this.now() - snapshot.synced_at <= 120_000 ? "synced" : "stale",
      synced_at: new Date(snapshot.synced_at).toISOString() };
  }

  listGroups(code: string): Array<{ conv_id: string; name: string }> {
    return this.db.prepare(`SELECT conv_id,name FROM device_group_chats g WHERE g.device_code=?
      AND g.updated_at >= COALESCE((
        SELECT unixepoch(created_at,'subsec')*1000 FROM device_events
        WHERE device_code=g.device_code AND event_type='account_rebound' ORDER BY created_at DESC LIMIT 1
      ),0) ORDER BY name`).all(code) as Array<{ conv_id: string; name: string }>;
  }

  private queueDueDifyReminder(code: string, account: string, now: number) {
    if (!account) return;
    const due = this.db.prepare(`SELECT r.archive_key, r.interview_date, r.interview_time, r.interview_address, c.customer_id
      FROM dify_interview_reminders r
      JOIN agent_archive a ON a.session_key=r.archive_key AND a.dify_device_code=r.device_code
      JOIN service_positions p ON p.id=a.position_id AND p.status='enabled'
      JOIN agent_conversations c ON c.id=a.dify_conversation_row_id AND c.device_code=r.device_code
      JOIN bridge_contacts b ON b.device_code=r.device_code AND b.customer_id=c.customer_id AND b.contact_id=a.dify_external_session
      WHERE r.device_code=? AND a.dify_account_id=? AND r.command_id IS NULL AND r.suppressed=0
        AND r.due_at<=? AND r.expires_at>? AND a.interview_confirmed=1 AND COALESCE(a.arrival_status,'')=''
        AND c.external_conversation_id=a.dify_external_session AND COALESCE(c.takeover,0)=0
        AND a.interview_date=r.interview_date AND a.interview_time=r.interview_time AND a.interview_address=r.interview_address
      ORDER BY r.due_at,r.archive_key LIMIT 1`);
    if (!due.get(code,account,now,now)) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const task = due.get(code,account,now,now) as {archive_key:string;customer_id:number;interview_date:string;interview_time:string;interview_address:string} | undefined;
      if (task) {
        const address = task.interview_address.replace(/[【】]/g, c => c === "【" ? "〔" : "〕");
        const command = this.enqueue({deviceCode:code,customerId:task.customer_id,
          idempotencyKey:`followup:${code}:${task.customer_id}:${task.interview_date}:dify`,
          content:`提醒一下，今天的面试时间是${task.interview_time}，地点在${address}。到了给我发个消息。`,
        });
        this.db.prepare("UPDATE dify_interview_reminders SET command_id=? WHERE archive_key=?").run(command.id,task.archive_key);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * 领一条指令。
   *
   * `onlyKind` 给登录态用：二维码过期时设备在服务端是 offline，消息指令本来
   * 也发不出去；客户端只要 `refresh_login_qr`，不能去碰消息队列（碰了会把
   * 真实待发消息白占 60 秒租约）。
   */
  // A group send can finish just after the sender's readback. Only a dated,
  // unclaimed observation from that same send window can complete the notice.
  private reconcileGroupObservations(code: string, account: string): void {
    const pending = this.db.prepare(`SELECT b.id, b.contact_id, b.content, a.session_key, a.name, a.phone,
        a.position_id, a.interview_date, a.interview_time, a.interview_address
      FROM bridge_commands b JOIN agent_archive a ON b.idempotency_key='group-notify:'||a.session_key
      JOIN agent_conversations c ON c.device_code=b.device_code AND c.external_conversation_id=a.session_key
      WHERE b.device_code=? AND b.status='unknown' AND b.kind='message' AND b.contact_id LIKE 'R:%'
        AND b.simulated=0 AND b.message_id='' AND b.lease_token<>'' AND b.receipt_at BETWEEN b.created_at AND b.lease_until
        AND c.account_id=? AND a.session_key LIKE 'S:%' AND a.interview_confirmed=1 AND a.group_notified=0
        AND NOT EXISTS (SELECT 1 FROM device_events e WHERE e.device_code=b.device_code
          AND e.event_type='account_rebound' AND unixepoch(e.created_at)*1000>=b.created_at-999)`).all(code, account);
    if (!pending.length) return;
    const group = resolveDeviceInviteGroup(this.db, code, deviceInviteGroupBinding(this.db, code));
    if (!group) return;
    for (const row of pending) {
      if (row.contact_id !== group.conv_id || !row.name || !row.phone || !row.interview_date || !row.interview_time) continue;
      const content = buildArchiveNoticeLine(this.db, {
        name: String(row.name), phone: String(row.phone), positionId: Number(row.position_id),
        interviewDate: String(row.interview_date), interviewTime: String(row.interview_time),
        interviewAddress: String(row.interview_address || ""),
      });
      if (row.content !== content) continue;
      const matches = this.db.prepare(`SELECT o.event_id,o.content_hash,m.created_at
        FROM bridge_commands b JOIN bridge_outbound o ON o.device_code=b.device_code AND o.contact_id=b.contact_id
        JOIN agent_messages m ON m.device_code=b.device_code AND m.customer_id=b.customer_id
          AND m.source_event_id=o.source_event_id AND m.direction='outbound' AND m.status='sent' AND m.content=b.content
        WHERE b.id=? AND unixepoch(m.created_at)*1000 BETWEEN max(b.created_at,b.lease_until-60000)-999 AND b.receipt_at
          AND NOT EXISTS (SELECT 1 FROM bridge_commands other WHERE other.device_code=b.device_code AND other.id<>b.id
            AND (other.message_id=o.event_id OR (other.contact_id=b.contact_id AND other.content=b.content
              AND other.lease_until>=b.lease_until-60000 AND other.lease_until-60000<=b.receipt_at)))
        LIMIT 2`).all(row.id);
      if (matches.length !== 1) continue;
      const observed = matches[0];
      const event = String(observed.event_id);
      if (!event.startsWith(group.conv_id + ":") || !/^\d+$/.test(event.slice(group.conv_id.length + 1))
          || observed.content_hash !== digest(JSON.stringify([group.conv_id, content, observed.created_at]))) continue;
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const updated = this.db.prepare(`UPDATE bridge_commands SET status='succeeded',message_id=?,error=''
          WHERE id=? AND status='unknown' AND message_id='' AND content=?`).run(event, row.id, content);
        if (updated.changes) this.db.prepare("UPDATE agent_archive SET group_notified=1 WHERE session_key=?").run(row.session_key);
        this.db.exec("COMMIT");
      } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    }
  }

  claim(code: string, onlyKind = "", supportsRecontact = false, supportsAppointment = false, deferRecontact = false,
    supportsInterviewFollowup = false, supportsManualAttachment = false, supportsRecoveryAnchor = false):
    (BridgeCommand & { nickname: string } & Partial<NonNullable<ReturnType<typeof recontactCommandInfo>>>) | null {
    if (onlyKind !== "refresh_login_qr" && this.receptionBlock(code)) return null;
    this.expireClaims(code);
    const device = this.status(code);
    if (!this.enabled(code) || replyModePending(this.db, code)) return null;
    const heartbeatFresh = Boolean(device?.heartbeat_at && this.now() - device.heartbeat_at <= 60_000);
    // 刷新指令和备注指令允许在 offline（健康检查未通过）下领取，只要心跳新鲜：
    // 设置备注走的是「点通讯录改备注」，跟「能不能发消息」没有关系，用发送就绪
    // 当门槛会让它永久卡在队列里（2026-11-26：窗口黑掉时一条备注都领不出来，
    // 网页上点了也没反应）。消息指令仍要求 online，与原来一致。
    const offlineAllowed = onlyKind === "refresh_login_qr" || onlyKind === "set_remark";
    if (device?.state !== "online" && !(offlineAllowed && heartbeatFresh)) return null;
    if (!onlyKind && device?.account_id) {
      this.reconcileGroupObservations(code, device.account_id);
      recoverMissingGroupNotices(this.db, code, device.account_id);
    }
    const now = this.now();
    deferRecontact = deferRecontact || optionalRecontact(this.db,()=>mainReplyBusy(this.db,code,now)
      || foregroundMessageWaiting(this.db,code,now))!==false;
    // Dify 提醒只在正常回复态排队；登录态只领刷新指令，不碰消息队列。
    if (!onlyKind && device?.state === "online" && this.db.prepare("SELECT 1 FROM agent_devices WHERE json_extract(data_json,'$.device_code')=? AND json_extract(data_json,'$.reply_provider')='dify'").get(code)) {
      this.queueDueDifyReminder(code, device?.account_id ?? "", now);
    }
    if (!onlyKind && supportsRecontact && device?.state === "online") {
      const prepared=optionalRecontact(this.db,()=>{
        noteRecontactCapability(this.db,code,device.account_id,now,supportsInterviewFollowup);
        queueDueRecontact(this.db,code,now,supportsInterviewFollowup,deferRecontact);
        return true;
      });
      if (!prepared) deferRecontact=true;
    }
    const pending = onlyKind
      ? this.db.prepare(`SELECT c.*, NULL AS reminder_expires_at FROM bridge_commands c
          WHERE c.device_code=? AND c.status='queued' AND c.kind=? AND c.kind NOT IN ('appointment_remark','appointment_notice','appointment_location','manual_attachment','recontact')
          AND (c.retry_at IS NULL OR c.retry_at<=?) ORDER BY c.created_at,c.rowid LIMIT 1`)
      : this.db.prepare(`SELECT c.*,r.expires_at AS reminder_expires_at FROM bridge_commands c
          LEFT JOIN dify_interview_reminders r ON r.command_id=c.id
          WHERE c.device_code=? AND c.status='queued' AND (r.command_id IS NULL OR r.due_at<=?)
          AND (c.kind<>'recontact' OR ?=1)
          AND (?=1 OR NOT EXISTS (SELECT 1 FROM recontact_steps s JOIN recontact_jobs j ON j.id=s.job_id WHERE s.command_id=c.id AND j.schedule_json IS NOT NULL))
          AND (c.kind NOT IN ('appointment_remark','appointment_notice','appointment_location') OR ?=1)
          AND (c.kind<>'appointment_location' OR EXISTS (
            SELECT 1 FROM bridge_commands p WHERE p.id=c.after_command_id AND p.status='succeeded' AND p.simulated=0))
          AND (c.kind<>'manual_attachment' OR (?=1 AND (c.after_command_id IS NULL OR EXISTS (
            SELECT 1 FROM bridge_commands p WHERE p.id=c.after_command_id AND p.status='succeeded' AND p.simulated=0))))
          AND (c.retry_at IS NULL OR c.retry_at<=?) ORDER BY c.kind='recontact',c.created_at,c.rowid LIMIT 1`);
    type PendingCommand = BridgeCommand & {reminder_expires_at: number | null};
    const appointmentReady = supportsAppointment && !accountPaused(this.db, code);
    const nextQueued = () =>
      (onlyKind ? pending.get(code, onlyKind, now) : pending.get(code, now,Number(supportsRecontact && !deferRecontact),Number(supportsInterviewFollowup),Number(appointmentReady),Number(supportsManualAttachment),now)) as unknown as PendingCommand | undefined;
    let next = nextQueued();
    while (next) {
      if (next.kind === "manual_attachment" && Number(next.retry_at) > 0
        && !manualAttachmentCurrent(this.db, code, next.id)) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
          this.applyReceipt(next, "failed", "", false);
          next.status = "failed";
          next.error = "素材、收件账号或前一条文字的回执已变化，未发送";
          this.db.prepare("UPDATE bridge_commands SET error=? WHERE id=?").run(next.error, next.id);
          this.db.exec("COMMIT");
        } catch (error) { this.db.exec("ROLLBACK"); throw error; }
        this.notifyUnconfirmed(next);
        next = nextQueued();
        continue;
      }
      if (next.kind === "appointment_remark" || next.kind === "appointment_notice" || next.kind === "appointment_location") {
        if (appointmentCommandValid(this.db, code, next.id)) break;
        this.db.prepare("UPDATE bridge_commands SET status='failed',error=? WHERE id=? AND status='queued'")
          .run("预约资料、账号、备注模板或报名群已变化，任务已停止，请人工核对。", next.id);
        next = nextQueued();
        continue;
      }
      // 刷新二维码：超 5 分钟没人领就作废（客户端可能关机了，再刷也没意义）。
      // 它不参与 dify 提醒/群通知的过滤，直接交给下面领走。
      if (next.kind === "refresh_login_qr") {
        if (this.now() - Number(next.created_at) > 5 * 60_000) {
          this.db.prepare("UPDATE bridge_commands SET status='failed' WHERE id=? AND status='queued'").run(next.id);
          next = nextQueued();
          continue;
        }
        break;
      }
      if (isDifyReminder(next)) {
        const valid = next.reminder_expires_at !== null && next.reminder_expires_at > now && this.db.prepare(`SELECT 1 FROM dify_interview_reminders r
          JOIN agent_archive a ON a.session_key=r.archive_key
          JOIN service_positions p ON p.id=a.position_id AND p.status='enabled'
          JOIN agent_devices d ON json_extract(d.data_json,'$.device_code')=a.dify_device_code AND d.status='enabled'
          JOIN agent_conversations c ON c.id=a.dify_conversation_row_id AND c.device_code=a.dify_device_code
          WHERE r.command_id=? AND r.suppressed=0 AND a.dify_device_code=? AND a.dify_account_id=? AND a.dify_external_session=?
            AND c.external_conversation_id=a.dify_external_session AND c.customer_id=? AND COALESCE(c.takeover,0)=0
            AND a.interview_confirmed=1 AND COALESCE(a.arrival_status,'')=''
            AND a.interview_date=r.interview_date AND a.interview_time=r.interview_time AND a.interview_address=r.interview_address
            AND json_extract(d.data_json,'$.reply_provider')='dify'`)
          .get(next.id,code,device?.account_id ?? "",next.contact_id,next.customer_id);
        if (valid) break;
      } else if (isAgentGroupNotice(next)) {
        if (isApplicantGroupNotice(next) && !applicantNoticeIsCurrent(this.db, code, device?.account_id ?? "", next.id, now)) {
          this.db.prepare("UPDATE bridge_commands SET status='failed',error=? WHERE id=? AND status='queued'")
            .run("报名人、面试场次或接待账号已变化，未发送群通知。",next.id);
          next = nextQueued();
          continue;
        }
        const proof = next.attachment_json && JSON.parse(next.attachment_json);
        if (proof?.kind === "recovered_group_notice" && !recoveredGroupNoticeIsCurrent(this.db,code,
            next.idempotency_key.slice("group-notify:".length),device?.account_id ?? "",next.contact_id,proof,next.content)) {
          this.db.prepare("UPDATE bridge_commands SET status='failed',error=? WHERE id=? AND status='queued'")
            .run("预约、最新来信或群内登记已变化，补群通知未发送。",next.id);
          next = nextQueued();
          continue;
        }
        const group = resolveDeviceInviteGroup(this.db, code, deviceInviteGroupBinding(this.db, code));
        const switched = this.db.prepare(`SELECT 1 FROM device_events
          WHERE device_code=? AND event_type='account_rebound' AND created_at>=? LIMIT 1`)
          .get(code, new Date(Number(next.created_at) || 0).toISOString());
        if (group && group.conv_id === next.contact_id && !switched) {
          ensureGroupConversation(this.db, code, group.conv_id, group.name);
          break;
        }
      } else if (!next.idempotency_key.startsWith(DIFY_GROUP_NOTIFICATION_PREFIX)) {
        break;
      } else {
        const archiveKey = next.idempotency_key.slice(DIFY_GROUP_NOTIFICATION_PREFIX.length);
        const archive = this.db.prepare(`SELECT dify_account_id FROM agent_archive WHERE session_key=?
          AND dify_device_code=? AND interview_confirmed=1`).get(archiveKey, code) as { dify_account_id: string } | undefined;
        const group = resolveDeviceInviteGroup(this.db, code, deviceInviteGroupBinding(this.db, code));
        if (archive?.dify_account_id === device?.account_id && group?.conv_id === next.contact_id) {
          ensureGroupConversation(this.db, code, group.conv_id, group.name);
          break;
        }
      }
      if (isAgentGroupNotice(next)) {
        // 群绑定暂时核对不上：留在队列等恢复，不把这条登记判成已失败。
        this.deferGroupNotice(next, now, "通知群无法核对，消息未发送。请核对群绑定后处理这条登记。");
      } else {
        this.db.prepare("UPDATE bridge_commands SET status='failed' WHERE id=? AND status='queued'").run(next.id);
      }
      next = nextQueued();
    }
    // This is the unfinished original reply. The desktop rejects follow-up
    // campaigns on held conversations. Use the account-bound text sender only
    // when idle, and reserve the specific inbound in the same transaction.
    if (!next && !onlyKind && supportsManualAttachment && supportsRecontact && !deferRecontact) {
      return optionalRecontact(this.db, () => {
        const held = nextRegistrationRecovery(this.db, code, now) ?? nextDelayedJobAnswer(this.db, code, now, supportsRecoveryAnchor);
        const skipped = held ? undefined : nextSkippedConfirmation(this.db, this, code, now)
          ?? nextWitnessedAppointment(this.db, code, now, supportsRecoveryAnchor);
        const recovery = held ?? skipped;
        if (!recovery) return null;
        const { target, prompt, key } = recovery;
        const attachment = skipped?.attachment ?? { kind: "text", account_id: target.account_id,
          ...("recovery_anchor" in recovery && recovery.recovery_anchor ? { recovery_anchor: recovery.recovery_anchor } : {}) };
        const id = randomUUID();
        const inserted = this.db.prepare(`INSERT OR IGNORE INTO bridge_commands
          (id,device_code,tenant_id,customer_id,contact_id,content,idempotency_key,created_at,kind,attachment_json,
           status,lease_token,lease_until,after_command_id)
          SELECT ?,?,?,?,?,?,?,?,'manual_attachment',?,'claimed',?,?,?
          WHERE NOT EXISTS (SELECT 1 FROM bridge_commands WHERE device_code=? AND status IN ('claimed','queued'))`)
          .run(id, code, target.tenant_id, target.customer_id, target.contact_id, prompt, key, now,
            JSON.stringify(attachment), randomBytes(24).toString("hex"), now + 60_000, skipped?.after ?? null, code);
        if (!inserted.changes) return null;
        return { ...this.command(id)!, nickname: target.nickname, attachment };
      }) ?? null;
    }
    if (!next) return null;
    // 回复就绪检查只针对「发消息」。登录二维码刷新恰恰发生在未登录、不可能
    // reply_ready 的时候；设置备注也只是点通讯录改备注，不需要发送就绪。
    // 用同一条 health 门槛会把这两类指令永久卡在队列里。
    const health = this.runtimeHealth(code);
    if (next.kind === "set_remark" && health?.reason === "recipient_picker_open") return null;
    if (next.kind !== "refresh_login_qr" && next.kind !== "set_remark") {
      const recipientOnly = health?.reason === "recipient_blocked" && health.wecom_available
        && !isAssignedCloudAgent(this.db, code);
      if (health && !health.reply_ready && health.reason !== "auto_send_failed" && !recipientOnly) return null;
    }
    const claimed = this.db.prepare(`UPDATE bridge_commands AS next SET status='claimed',lease_token=?,lease_until=?
      WHERE next.id=? AND next.status='queued' AND NOT EXISTS (
        SELECT 1 FROM bridge_commands active WHERE active.device_code=next.device_code
        AND active.status='claimed' AND active.lease_until>?
        AND (next.kind='recontact' OR active.kind='recontact'))`)
      .run(randomBytes(24).toString("hex"), Math.min(now + 60_000, next.reminder_expires_at ?? Infinity), next.id, now);
    if (!claimed.changes) return null;
    const command = this.command(next.id);
    if (!command) return null;
    // The device sends by typing the conversation name into the WeCom search
    // box, so the claimed payload must carry the nickname — contact_id is an
    // opaque internal id that is useless for keyboard automation.
    const conversation = this.db.prepare("SELECT nickname FROM agent_conversations WHERE device_code=? AND customer_id=?")
      .get(code, command.customer_id) as { nickname?: string } | undefined;
    return { ...command, nickname: conversation?.nickname ?? "",
      ...(command.attachment_json ? { attachment: JSON.parse(command.attachment_json) } : {}),
      ...(command.kind === "appointment_notice" || command.kind === "appointment_location" ? (() => {
        const task = this.db.prepare("SELECT account_id,conversation_id,remark FROM appointment_dispatch WHERE notice_command_id=?")
          .get(command.after_command_id || command.id);
        return {
          appointment_account_id: String(task?.account_id ?? ""),
          appointment_conversation_id: String(task?.conversation_id ?? ""),
          // 备注核对值：客户端拿本机企微备注与它比对，而不是和通知全文比对。
          appointment_remark: String(task?.remark ?? ""),
        };
      })() : {}),
      ...(command.kind === "recontact" ? recontactCommandInfo(this.db,command.id) : {}) };
  }
  receipt(code: string, id: string, lease: string, status: "succeeded" | "failed" | "unknown" | "deferred", messageId = "", simulated = false, error = ""): void {
    const command = this.command(id);
    if (!command || command.device_code !== code || !lease || command.lease_token !== lease) throw new BridgeError("Invalid command receipt", 403);
    if (status === "deferred") {
      if (!["set_remark", "appointment_remark"].includes(command.kind) || messageId || simulated || error !== "recipient_picker_open") {
        throw new BridgeError("Invalid defer receipt", 422);
      }
      const changed = this.db.prepare(`UPDATE bridge_commands SET status='queued',lease_token='',lease_until=0
        WHERE id=? AND status='claimed' AND lease_until>?`).run(id, this.now()).changes;
      if (!changed) throw new BridgeError("Remark no longer has an active lease");
      return;
    }
    if (command.kind === "appointment_remark") {
      if (["succeeded", "failed"].includes(command.status)) {
        if (command.status !== status || command.message_id !== messageId) throw new BridgeError("Conflicting receipt");
        return;
      }
      if (!["claimed", "unknown"].includes(command.status)) throw new BridgeError("Remark was not claimed");
      this.db.exec("BEGIN IMMEDIATE");
      try {
        if (status === "succeeded" && (simulated || !completeAppointmentRemark(this.db, code, id, messageId))) {
          throw new BridgeError("备注读回证据与预约任务不一致，未生成群通知", 422);
        }
        this.db.prepare("UPDATE bridge_commands SET status=?,message_id=?,error=?,receipt_at=? WHERE id=?")
          .run(status, messageId, error.slice(0, 500), this.now(), id);
        this.db.exec("COMMIT");
      } catch (failure) { this.db.exec("ROLLBACK"); throw failure; }
      return;
    }
    // 刷新二维码和设置备注都不产生客户消息，回执没有 message_id 可回。
    // 2026-11-27 现场：只豁免了刷新二维码，set_remark 成功回执被
    // 「Successful receipt requires message_id」422 拒掉，指令留在 claimed，
    // 60 秒租约过期后被标成 failed——看起来备注全失败，其实界面操作成功了。
    const noMessageKind = command.kind === "refresh_login_qr" || command.kind === "set_remark";
    if (command.kind === "appointment_notice" && status === "succeeded" && simulated) throw new BridgeError("预约通知需要真实私聊消息回执", 422);
    if (isApplicantGroupNotice(command) && status === "succeeded" && simulated) throw new BridgeError("报名群通知需要真实群消息回执", 422);
    if (status === "succeeded" && !noMessageKind && !messageId.trim()) throw new BridgeError("Successful receipt requires message_id", 422);
    const groupNotice = command.idempotency_key.startsWith(DIFY_GROUP_NOTIFICATION_PREFIX)
      || command.kind === "appointment_notice"
      || (isAgentGroupNotice(command) && command.contact_id.startsWith("R:"));
    if (isAttachment(command) && simulated) throw new BridgeError("素材发送需要真实会话回执", 422);
    const privateMessage = command.contact_id.startsWith("S:");
    const terminal = ["succeeded", "failed"].includes(command.status);
    // An older Win may retransmit an already recorded opaque ID after a
    // network interruption. A terminal replay does not assert a new send.
    if (privateMessage && terminal) {
      if (command.status !== status || command.message_id !== messageId || Boolean(command.simulated) !== simulated) throw new BridgeError("Conflicting receipt");
      return;
    }
    if (status === "succeeded" && !simulated && !noMessageKind && (privateMessage || groupNotice || isDifyReminder(command) || command.kind === "recontact" || isAttachment(command))) {
      const prefix = command.contact_id + ":";
      const tail = messageId.slice(prefix.length);
      if (!messageId.startsWith(prefix) || !tail.trim() || (privateMessage && tail.includes(":"))) {
        throw new BridgeError("Receipt does not match the target conversation", 422);
      }
    }
    if (terminal) {
      if (command.status !== status || command.message_id !== messageId || Boolean(command.simulated) !== simulated) throw new BridgeError("Conflicting receipt");
      return;
    }
    if (status === "succeeded" && !simulated && !noMessageKind &&
      this.db.prepare("SELECT id FROM bridge_commands WHERE device_code=? AND message_id=? AND status='succeeded' AND id<>?").get(code, messageId, id)) {
      throw new BridgeError("Message id already belongs to another command");
    }
    // 无正文指令不产生任何客户消息：只落指令状态和失败原因，不进消息/投递/会话表。
    // 走 applyReceipt 会去查 message_deliveries、bridge_outbound 和会话预览，
    // 对一个无正文指令全是无意义查询，还多一条误改风险。
    if (noMessageKind) {
      this.db.prepare("UPDATE bridge_commands SET status=?,error=?,receipt_at=COALESCE(receipt_at,?) WHERE id=? AND status='claimed'")
        .run(status, String(error || "").slice(0, 500), this.now(), id);
      return;
    }
    // A recontact part can reference a media filename; the desktop observation
    // stores a media label, so do not compare the two as if both were text.
    if (command.kind === "recontact") {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.prepare("UPDATE bridge_commands SET status=?,message_id=?,simulated=?,error=?,receipt_at=? WHERE id=? AND status IN ('claimed','unknown')")
          .run(status,messageId,Number(simulated),String(error || "").slice(0,500),this.now(),id);
        reconcileRecontact(this.db,code,this.now());
        this.refreshConversationPreview(code,command.customer_id);
        this.db.exec("COMMIT");
      } catch (error) { this.db.exec("ROLLBACK"); throw error; }
      return;
    }
    // A real database message can arrive before its HTTP receipt. Reconcile by
    // the exact device message id, never by text alone.
    const observed = status === "succeeded" && !simulated ? this.db.prepare(`SELECT o.source_event_id,o.contact_id,m.content
      FROM bridge_outbound o JOIN agent_messages m ON m.source_event_id=o.source_event_id
      WHERE o.device_code=? AND o.event_id=?`).get(code, messageId) as { source_event_id: string; contact_id: string; content: string } | undefined : undefined;
    if (observed && (observed.contact_id !== command.contact_id || (!isManualMedia(command) && normalizedText(observed.content) !== normalizedText(command.content)))) throw new BridgeError("Receipt conflicts with observed message");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.applyReceipt(command, status, messageId, simulated, observed?.source_event_id);
      if (status === "succeeded" && !simulated && command.contact_id.startsWith("R:")
          && command.idempotency_key.startsWith("group-notify:")) {
        this.db.prepare("UPDATE agent_archive SET group_notified=1 WHERE session_key=?")
          .run(command.idempotency_key.slice("group-notify:".length));
      }
      if (status === "failed" && command.idempotency_key.startsWith("group-notify:")) {
        this.db.prepare("UPDATE bridge_commands SET error=? WHERE id=?").run(error.slice(0, 500), id);
      }
      if (command.kind === "appointment_notice" || isAttachment(command)) {
        this.db.prepare("UPDATE bridge_commands SET error=? WHERE id=?").run(error.slice(0,500), id);
      }
      if (command.kind === "appointment_notice" && status === "succeeded" && !simulated) {
        this.db.prepare("UPDATE bridge_commands SET retry_at=? WHERE after_command_id=? AND kind='appointment_location' AND status='queued'")
          .run(this.now() + 3000, id);
      }
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  private applyReceipt(command: BridgeCommand, status: "succeeded" | "failed" | "unknown", messageId: string, simulated: boolean, observedSource?: string): void {
    const code = command.device_code, id = command.id;
    this.db.prepare("UPDATE bridge_commands SET status=?,message_id=?,simulated=?,receipt_at=COALESCE(receipt_at,?) WHERE id=?").run(status, messageId, simulated ? 1 : 0, this.now(), id);
    // A reply command's idempotency key is the outbound event id; the local
    // message row is `<event id>:outbound`.
    const sourceEvent = commandSource(command);
    if (status !== "succeeded") {
      this.applyUnconfirmed(command, status);
      return;
    }
    if (status === "succeeded") {
      // Reconcile late receipts even after the original HTTP request timed out.
      const delivery = this.db.prepare("SELECT id FROM message_deliveries WHERE event_id=?").get(command.idempotency_key) as { id: number } | undefined;
      if (delivery) {
        this.db.prepare("UPDATE message_deliveries SET status='succeeded',provider_message_id=?,last_error=NULL,next_retry_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(messageId, delivery.id);
      } else if (command.kind !== "appointment_notice" && command.kind !== "appointment_location") return;
      const observedTime = observedSource ? this.db.prepare("SELECT created_at FROM agent_messages WHERE source_event_id=?").get(observedSource) as { created_at: string } | undefined : undefined;
      const queuedTime = this.db.prepare("SELECT created_at FROM agent_messages WHERE source_event_id=?").get(sourceEvent) as { created_at: string } | undefined;
      // A delayed HTTP receipt gives no send time. Keep the queued timestamp
      // until observation supplies it, so the receipt cannot promote old text.
      const stamp = observedTime?.created_at ?? (isAttachment(command) ? undefined : queuedTime?.created_at) ?? new Date(this.now()).toISOString();
      const tenant = this.db.prepare("SELECT tenant_id FROM agent_conversations WHERE device_code=? AND customer_id=?")
        .get(code,command.customer_id)?.tenant_id ?? 1;
      this.db.prepare("INSERT OR IGNORE INTO agent_messages(device_code,customer_id,direction,content,status,created_at,source_event_id,tenant_id) VALUES (?,?,'outbound',?,?,?,?,?)")
        .run(code, command.customer_id, command.content, simulated ? "simulated" : "sent", stamp, sourceEvent, tenant);
      this.db.prepare("UPDATE agent_messages SET status=?,created_at=? WHERE source_event_id=?").run(simulated ? "simulated" : "sent", stamp, sourceEvent);
      if (observedSource && observedSource !== sourceEvent) {
        // Preserve the larger id: agent_messages uses INTEGER PRIMARY KEY
        // without AUTOINCREMENT, and clients use after_id as their cursor.
        const canonical = this.db.prepare("SELECT id FROM agent_messages WHERE source_event_id=?").get(sourceEvent) as { id: number };
        const observed = this.db.prepare("SELECT id FROM agent_messages WHERE source_event_id=?").get(observedSource) as { id: number };
        if (observed.id > canonical.id) {
          this.db.prepare("DELETE FROM agent_messages WHERE id=?").run(canonical.id);
          this.db.prepare("UPDATE agent_messages SET source_event_id=? WHERE id=?").run(sourceEvent, observed.id);
          if (isManualMedia(command)) this.db.prepare("UPDATE agent_messages SET content=? WHERE id=?").run(command.content, observed.id);
        } else {
          this.db.prepare("DELETE FROM agent_messages WHERE id=?").run(observed.id);
        }
        this.db.prepare("UPDATE bridge_outbound SET source_event_id=? WHERE device_code=? AND event_id=?").run(sourceEvent, code, messageId);
      }
      this.refreshConversationPreview(code, command.customer_id);
      const activation = /^activation-send:(\d+):(\d+)$/.exec(command.idempotency_key);
      if (activation) this.db.prepare("UPDATE activation_records SET status='sent',tier=?,script=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND tier=? AND status IN ('pending_send','pending_review')")
        .run(Number(activation[2]), command.content, Number(activation[1]), Number(activation[2])-1);
    }
  }
}

export class DeviceBridgeChannelProvider implements MessageChannelProvider {
  constructor(private readonly store: DeviceBridgeStore, private readonly timeoutMs = 30_000) {}
  async sendMessage(input: OutboundMessageInput): Promise<OutboundMessageResult> {
    let command: BridgeCommand;
    try { command = this.store.enqueue(input); }
    catch (error) { return { success: false, error: error instanceof BridgeError ? error.message : "Bridge enqueue failed" }; }
    const deadline = Date.now() + this.timeoutMs;
    do {
      const current = this.store.command(command.id)!;
      if (current.status === "succeeded") return { success: true, message_id: current.message_id, ...(current.simulated ? { simulated: true } : {}) };
      if (["failed", "unknown"].includes(current.status)) return { success: false, error: `Device delivery ${current.status}; inspect command ${command.id}` };
      await new Promise(resolve => setTimeout(resolve, 25));
    } while (Date.now() < deadline);
    const final = this.store.command(command.id)!;
    if (final.status === "succeeded") return { success: true, message_id: final.message_id, ...(final.simulated ? { simulated: true } : {}) };
    return { success: false, error: `Device receipt pending; retry with the same idempotency key (${command.id})` };
  }
}
