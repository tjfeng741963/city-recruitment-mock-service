import type { DatabaseSync } from "node:sqlite";
import { pointToMinutes } from "./interview-time-guard.js";

export interface ArchiveNoticeInput {
  name: string;
  phone: string;
  positionId?: number;
  interviewDate: string;
  interviewTime: string;
  /** agent_archive.interview_address；有值时拼进群通知，缺省整段省略。 */
  interviewAddress?: string;
}

/** "2026-11-24" → "11/24"；解析不了就原样返回。 */
export function monthDayOf(interviewDate: string): string {
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(String(interviewDate ?? "").trim());
  return match ? `${Number(match[2])}/${Number(match[3])}` : String(interviewDate ?? "").trim();
}

export function archiveNoticeCompany(db: DatabaseSync, positionId = 0): string {
  if (!Number.isFinite(positionId) || positionId <= 0) return "";
  const row = db.prepare(`SELECT f.factory_name
    FROM service_positions sp JOIN factories f ON f.id=sp.factory_id WHERE sp.id=?`).get(positionId);
  return String(row?.factory_name ?? "").trim();
}

/** 岗位名直接读 service_positions，和公司名同一份岗位配置，不另造映射表。 */
export function archiveNoticePosition(db: DatabaseSync, positionId = 0): string {
  if (!Number.isFinite(positionId) || positionId <= 0) return "";
  const row = db.prepare("SELECT position_name FROM service_positions WHERE id=?").get(positionId);
  return String(row?.position_name ?? "").trim();
}

/**
 * 默认群通知改成带分隔符的可读一行。
 *
 * 线上截图里 `张三13800138000松下万宝11/24 09:00` 全粘在一起，录名单的人
 * 分不清哪段是手机号、哪段是公司。字段之间用「 · 」隔开，但缺失字段整段
 * 省略，不能留下连续分隔符或空占位。
 */
export const DEFAULT_GROUP_TEMPLATE = "【已约面试】{姓名} {手机号} · {公司} · {岗位} · {面试日期} {面试时间} · {面试地址}";
const LEGACY_GROUP_TEMPLATE = "【已约面试】{姓名} {面试日期} {面试时间} {面试地址}";
// 上一版权限默认值：设备保存过这个字符串，升级后同样按新版默认格式渲染。
const PREVIOUS_GROUP_TEMPLATE = "{姓名}{手机号}{公司}{面试日期} {面试时间}";

export function currentGroupTemplate(template: string): string {
  return template === LEGACY_GROUP_TEMPLATE || template === PREVIOUS_GROUP_TEMPLATE ? DEFAULT_GROUP_TEMPLATE : template;
}

// Keep registration data on one line and prevent the sender from reading it as a media marker.
export function cleanGroupNoticeText(value: string): string {
  return value.replace(/\s+/g, " ").replace(/【(图片|视频):/g, "〔$1:").trim();
}

/** 默认群通知的字段值。renderTemplate 的 {日期}/{定位卡} 走另一套规则，不在这里。 */
export interface GroupNoticeValues {
  姓名?: string; 手机号?: string; 公司?: string; 岗位?: string;
  面试日期?: string; 面试时间?: string; 面试地址?: string;
}

function normalizeNoticeTime(rawTime: string): string {
  const minutes = pointToMinutes(rawTime);
  if (minutes === null || minutes >= 1440) return rawTime;
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

/**
 * 组装默认群通知正文（不含前缀）。姓名和手机号是一个整体，只用一个空格；
 * 其余字段用「 · 」连接，空字段整段跳过。
 */
export function defaultGroupNoticeBody(values: GroupNoticeValues): string {
  const name = String(values.姓名 ?? "").trim() || "（待补）";
  const phone = String(values.手机号 ?? "").trim();
  const head = phone ? `${name} ${phone}` : name;
  const dateTime = [monthDayOf(values.面试日期 ?? ""), normalizeNoticeTime(String(values.面试时间 ?? "").trim())]
    .filter(Boolean).join(" ");
  const company = values.公司?.trim();
  const position = values.岗位?.trim();
  const includesCompany = company && position?.startsWith(company + " · ");
  return [head, includesCompany ? "" : company, position, dateTime, values.面试地址]
    .map(value => String(value ?? "").trim()).filter(Boolean).join(" · ");
}

export function defaultGroupNoticeText(values: GroupNoticeValues): string {
  return cleanGroupNoticeText(`【已约面试】${defaultGroupNoticeBody(values)}`);
}

export function buildArchiveNoticeLine(db: DatabaseSync, input: ArchiveNoticeInput): string {
  return defaultGroupNoticeText({
    姓名: input.name,
    手机号: input.phone,
    公司: archiveNoticeCompany(db, input.positionId),
    岗位: archiveNoticePosition(db, input.positionId),
    面试日期: input.interviewDate,
    面试时间: input.interviewTime,
    面试地址: input.interviewAddress,
  });
}

/**
 * 群通知按「设备 + 会话 + 面试日期」记账，同一天同一会话只发一次。
 *
 * 为什么不直接改 bridge_commands 的幂等键：device-bridge 和登记页都靠
 * `group-notify:<session>` 前缀反解会话，改键会把群回执写错行。这里复用
 * invite_group_sends 当账本，再跨 group-notify / dify-group-notify 两套
 * 旧前缀互查，两条入队路径不会各发一条。
 */
export function groupNoticeLedgerKey(deviceCode: string, sessionKey: string, interviewDate: string): string {
  return `group-notice:${deviceCode}:${sessionKey}:${String(interviewDate ?? "").trim()}`;
}

export function groupNoticeAlreadyQueued(db: DatabaseSync, deviceCode: string, sessionKey: string, interviewDate: string): boolean {
  const ledger = db.prepare("SELECT 1 FROM invite_group_sends WHERE idempotency_key=? AND status IN ('sent','pending_send')")
    .get(groupNoticeLedgerKey(deviceCode, sessionKey, interviewDate));
  if (ledger) return true;
  // 升级前入队的指令没有按天账本，仍然算「已发」，避免同一会话重复刷群。
  // 只回溯一天：客户改期后要能补发新日期的通知，老命令不该永久挡着。
  return Boolean(db.prepare("SELECT 1 FROM bridge_commands WHERE device_code=? AND created_at>=? AND idempotency_key IN (?,?)")
    .get(deviceCode, Date.now() - 86_400_000, `group-notify:${sessionKey}`, `dify-group-notify:${sessionKey}`));
}

export function markGroupNoticeQueued(db: DatabaseSync, deviceCode: string, sessionKey: string, interviewDate: string, content: string): void {
  db.prepare(`INSERT INTO invite_group_sends(device_code,customer_id,candidate_event_id,group_name,content,idempotency_key,status)
    VALUES (?, '', 0, '', ?, ?, 'sent')
    ON CONFLICT(idempotency_key) DO UPDATE SET content=excluded.content,status='sent',updated_at=CURRENT_TIMESTAMP`)
    .run(deviceCode, cleanGroupNoticeText(content), groupNoticeLedgerKey(deviceCode, sessionKey, interviewDate));
}

export function reformatQueuedRegistrationNotices(db: DatabaseSync): void {
  const rows = db.prepare(`SELECT c.id, a.name, a.phone, a.position_id, a.interview_date, a.interview_time, a.interview_address,
      (SELECT json_extract(t.config_json,'$.groupTemplate') FROM appointment_dispatch t
        WHERE c.kind='group-notify' AND t.device_code=c.device_code AND t.archive_key=a.session_key
          AND t.notice_command_id IS NOT NULL ORDER BY t.created_at DESC LIMIT 1) AS template
    FROM bridge_commands c JOIN agent_archive a ON a.session_key=substr(c.idempotency_key,instr(c.idempotency_key,':')+1)
    WHERE c.status='queued' AND c.lease_token='' AND c.receipt_at IS NULL AND c.contact_id LIKE 'R:%' AND a.phone<>''
      AND (c.idempotency_key LIKE 'group-notify:%' OR
        (c.idempotency_key LIKE 'dify-group-notify:%' AND a.dify_device_code=c.device_code))`).all() as Array<{
    id: string; name: string; phone: string; position_id: number; interview_date: string; interview_time: string;
    interview_address: string; template: string | null;
  }>;
  const update = db.prepare("UPDATE bridge_commands SET content=? WHERE id=?");
  for (const row of rows) {
    if (row.template && currentGroupTemplate(row.template) !== DEFAULT_GROUP_TEMPLATE) continue;
    update.run(buildArchiveNoticeLine(db, {
      name: row.name, phone: row.phone, positionId: row.position_id,
      interviewDate: row.interview_date, interviewTime: row.interview_time, interviewAddress: row.interview_address,
    }), row.id);
  }
}
