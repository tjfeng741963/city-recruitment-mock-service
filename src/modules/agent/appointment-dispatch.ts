import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ensureGroupConversation, resolveDeviceInviteGroup } from "../../shared/invite-group.js";
import { isDirectRecipient } from "../messaging/recipient-binding.js";
import { interviewLocation } from "../../shared/interview-location.js";
import { accountPaused } from "./reply-owner.js";
import { appointmentTime } from "./appointment-consent.js";
import { archiveNoticeCompany, archiveNoticePosition, buildArchiveNoticeLine, cleanGroupNoticeText, currentGroupTemplate, DEFAULT_GROUP_TEMPLATE, defaultGroupNoticeBody, groupNoticeAlreadyQueued, markGroupNoticeQueued } from "./archive-notify.js";

const DEFAULT_TEMPLATE = "{姓名}{手机号}";
// 面试通知和报名群是两条通道：私聊要带完整时间地点，群里只要一眼认出是谁。
// 默认值写在这里，运营不改配置也能用；备注模板仍保持 32 字上限。
const DEFAULT_NOTICE_TEMPLATE = "{姓名}你好，面试安排：{面试日期} {面试时间}，地点：{面试地址}。到了请出示身份证，找不到请联系招聘老师。";
const NOTICE_LIMIT = 500;
const GROUP_LIMIT = 200;
const FIELDS = ["姓名", "手机号", "城市", "面试日期", "面试时间", "面试地址"];
// 「日期」按面试日期折算成今天/明天/周几；「定位卡」本身不占文字，只标记发送后附卡。
const NOTICE_FIELDS = [...FIELDS, "日期", "定位卡"];
// 报名群额外可用公司/岗位，方便一眼看出这个人去哪个厂哪个岗。
// 报名群只发文字，不发定位卡，所以群模板的字段集合里刻意不含「定位卡」：
// 让客户在群里插一个什么都不会发生的占位符，比不给这个按钮更糟。
const GROUP_FIELDS = [...FIELDS, "日期", "公司", "岗位"];
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const invalidTextControl = (text: string) => CONTROL.test(text.replace(/\r?\n/g, ""));
const parse = (raw: unknown): Record<string, unknown> => {
  try { const obj: unknown = JSON.parse(String(raw || "{}")); return obj && typeof obj === "object" && !Array.isArray(obj) ? obj as Record<string, unknown> : {}; }
  catch { return {}; }
};
function validTextTemplate(raw: unknown, limit: number, fields = FIELDS): raw is string {
  return typeof raw === "string" && raw.trim().length > 0 && [...raw].length <= limit && !invalidTextControl(raw)
    && !raw.replace(/\{([^{}]+)\}/g, (_, key: string) => fields.includes(key) ? "" : "{").match(/[{}]/);
}
export function validRemarkTemplate(raw: unknown): raw is string {
  return validTextTemplate(raw, 120) && !CONTROL.test(raw) && raw.includes("{姓名}") && raw.includes("{手机号}");
}
export function validNoticeTemplate(raw: unknown): raw is string {
  return validTextTemplate(raw, NOTICE_LIMIT, NOTICE_FIELDS) && raw.includes("{姓名}");
}
export function validGroupTemplate(raw: unknown): raw is string {
  return validTextTemplate(raw, GROUP_LIMIT, GROUP_FIELDS) && raw.includes("{姓名}");
}
export function appointmentSettings(db: DatabaseSync, code: string) {
  const row = db.prepare("SELECT data_json FROM agent_devices WHERE json_extract(data_json,'$.device_code')=? AND status='enabled'").get(code);
  const data = parse(row?.data_json);
  return { enabled: data.appointment_dispatch_enabled === true, template: String(data.appointment_remark_template ?? DEFAULT_TEMPLATE),
    noticeTemplate: String(data.appointment_notice_template ?? DEFAULT_NOTICE_TEMPLATE),
    groupTemplate: currentGroupTemplate(String(data.appointment_group_template ?? DEFAULT_GROUP_TEMPLATE)),
    group: String(data.group_chat ?? ""), since: Number(data.appointment_dispatch_since ?? 0) };
}
export function validateAppointmentSettings(db: DatabaseSync, data: Record<string, unknown>, previous: Record<string, unknown> = {}): string | undefined {
  if (data.appointment_dispatch_enabled !== undefined && typeof data.appointment_dispatch_enabled !== "boolean") return "预约备注开关无效";
  const template = data.appointment_remark_template ?? DEFAULT_TEMPLATE;
  if (!validRemarkTemplate(template)) return "备注格式须包含{姓名}和{手机号}，可选{城市}、{面试日期}、{面试时间}，且为120字内单行文字";
  data.appointment_remark_template = template.trim();
  // 通知模板和群模板各自独立校验：缺 {姓名} 时运营一眼能看出是哪个模板错了。
  const noticeTemplate = data.appointment_notice_template ?? DEFAULT_NOTICE_TEMPLATE;
  if (typeof noticeTemplate !== "string" || !noticeTemplate.includes("{姓名}")) return "面试通知模板必须包含 {姓名}";
  if (!validNoticeTemplate(noticeTemplate)) return "面试通知模板包含无效字段、控制字符或超过500字";
  data.appointment_notice_template = noticeTemplate.trim();
  const groupTemplate = data.appointment_group_template ?? DEFAULT_GROUP_TEMPLATE;
  if (typeof groupTemplate !== "string" || !groupTemplate.includes("{姓名}")) return "报名群模板必须包含 {姓名}";
  if (!validGroupTemplate(groupTemplate)) return "报名群模板包含无效字段、控制字符或超过200字";
  data.appointment_group_template = groupTemplate.trim();
  // A caller cannot set the activation boundary; turning on is prospective.
  data.appointment_dispatch_since = previous.appointment_dispatch_since ?? 0;
  if (data.appointment_dispatch_enabled === true) {
    if (!String(data.group_chat ?? "").startsWith("R:") || !resolveDeviceInviteGroup(db, String(data.device_code ?? ""), String(data.group_chat))) return "开启预约备注前，请先选择当前账号已同步的报名通知群";
    if (previous.appointment_dispatch_enabled !== true) data.appointment_dispatch_since = Date.now();
  }
}
/**
 * 「日期」占位符：按北京时间把绝对面试日期折算成口语。
 * 0/1/2 天用今天/明天/后天，3-6 天用本周X/下周X，7 天以上保留 YYYY-MM-DD。
 * 空或非法日期返回空串——宁可这句少一段，也不输出 Invalid Date。
 */
export function relativeInterviewDate(date: string, now = Date.now()): string {
  const text = String(date ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return "";
  const day = Date.parse(text + "T00:00:00Z");
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== text) return "";
  const todayText = new Date(now).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
  const today = Date.parse(todayText + "T00:00:00Z");
  const diff = Math.round((day - today) / 86_400_000);
  if (diff < 0) return text; // 过去日期原样输出，避免出现「昨天」这种新口径
  if (diff === 0) return "今天";
  if (diff === 1) return "明天";
  if (diff === 2) return "后天";
  if (diff <= 6) {
    const weekday = "日一二三四五六"[new Date(day).getUTCDay()];
    const todayDow = (new Date(today).getUTCDay() + 6) % 7; // 0=周一
    return `${diff <= 6 - todayDow ? "本周" : "下周"}${weekday}`;
  }
  return text;
}

/** 模板里出现 {定位卡} 就表示「文字发完后要附定位卡」。 */
export function templateRequestsLocationCard(template: string): boolean {
  return template.includes("{定位卡}");
}

export function renderTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/\{([^{}]+)\}/g, (token, field: string) => {
    // 定位卡不占文字位，正文里直接消失，由调用方另外追加位置卡指令。
    if (field === "定位卡") return "";
    if (field === "日期") return relativeInterviewDate(values["面试日期"] ?? "");
    if (Object.hasOwn(values, field)) return values[field] ?? "";
    // 校验期已挡住未知字段；这里再兜底时不静默变空串，保留原文并留日志，
    // 避免再次出现「日期空白」却查不到原因的通知。
    console.warn(`[appointment] 模板字段没有对应值：{${field}}`);
    return token;
  }).trim();
}
/**
 * 群消息按状态加前缀。模板里已经写了前缀就不再重复加：
 * 默认模板固定用「【已约面试】」，自定义模板可自行提供前缀。
 */
export function groupNoticeText(template: string, values: Record<string, string>, state: "confirmed" | "pending" | "none" | "incomplete"): string {
  const effective = currentGroupTemplate(template);
  // 默认模板走分段组装，缺公司/岗位/地址时不会留下孤立分隔符。
  if (effective === DEFAULT_GROUP_TEMPLATE) {
    const body = defaultGroupNoticeBody(values);
    return cleanGroupNoticeText(state === "confirmed" ? `【已约面试】${body}` : `【报名待约】${body}`);
  }
  const rendered = cleanGroupNoticeText(renderTemplate(effective, values));
  if (rendered.startsWith("【已约面试】") || rendered.startsWith("【报名待约】")) return rendered;
  return (state === "confirmed" ? "【已约面试】" : "【报名待约】") + rendered;
}
function source(db: DatabaseSync, key: string) {
  const row = db.prepare("SELECT name,phone,city,interview_date,interview_time,interview_address,interview_confirmed,position_id,dify_device_code,dify_account_id,dify_external_session FROM agent_archive WHERE session_key=?").get(key);
  if (!row) return undefined;
  return { name: String(row.name ?? "").trim(), phone: String(row.phone ?? "").trim(), city: String(row.city ?? "").trim(),
    date: String(row.interview_date ?? ""), time: String(row.interview_time ?? ""), address: String(row.interview_address ?? "").trim(),
    confirmed: Number(row.interview_confirmed) === 1,
    position: Number(row.position_id), device: String(row.dify_device_code ?? ""), account: String(row.dify_account_id ?? ""),
    conversation: String(row.dify_external_session || key) };
}
function noticeLocation(db: DatabaseSync, key: string, position: number, address: string) {
  const archive = db.prepare("SELECT interview_point FROM agent_archive WHERE session_key=?").get(key);
  const row = db.prepare("SELECT data_json FROM service_positions WHERE id=?").get(position);
  const points = parse(row?.data_json).interview_points;
  if (!Array.isArray(points)) return null;
  const name = String(archive?.interview_point ?? "").trim().normalize("NFC");
  const matching = points.filter(point => {
    const pointName = String(typeof point === "string" ? point : point?.name ?? "").trim().normalize("NFC");
    const pointAddress = String(point?.address ?? "").trim();
    return (!name || name === pointName) && (!address || address === pointAddress);
  });
  const parsed = matching.length === 1 ? interviewLocation(matching[0]) : null;
  return parsed ? { name: parsed.name, address: parsed.address, lng: parsed.lng, lat: parsed.lat } : null;
}

/** Build the private confirmation independently of the remark and group workflow. */
export function privateAppointmentNotice(db: DatabaseSync, code: string, key: string) {
  return appointmentNotice(db, code, key, true);
}

/** Preview only. Recovery requires both private receipts before committing a skipped confirmation. */
export function pendingAppointmentNotice(db: DatabaseSync, code: string, key: string) {
  return appointmentNotice(db, code, key, false);
}

function appointmentNotice(db: DatabaseSync, code: string, key: string, confirmed: boolean) {
  const booking = source(db, key);
  if (!booking || booking.confirmed !== confirmed || !booking.name || !/^1\d{10}$/.test(booking.phone)
      || !(appointmentTime(booking.date, booking.time) > Date.now())) return;
  const { noticeTemplate } = appointmentSettings(db, code);
  if (!validNoticeTemplate(noticeTemplate)) return;
  const location = noticeLocation(db, key, booking.position, booking.address);
  // Rebuild the same joint salutation for the initial response, retries and delivery checks.
  const companions = confirmed && !noticeTemplate.includes("{手机号}") ? db.prepare(
    `SELECT p.name FROM agent_multi_applicants p JOIN bridge_devices b USING(device_code,account_id)
      JOIN agent_multi_applicant_drafts d USING(device_code,account_id,session_key,position_id)
      JOIN json_each(d.people_json) j ON j.value->>'phone'=p.phone AND j.value->>'name'=p.name
      WHERE p.device_code=? AND p.session_key=? AND p.position_id=? AND p.interview_date=? AND p.interview_time=?
        AND d.accepted_date=p.interview_date AND d.accepted_time=p.interview_time AND p.phone<>?
      ORDER BY p.id`).all(code,key,booking.position,booking.date,booking.time,booking.phone) : [];
  const names = [booking.name, ...companions.map(person => String(person.name))].join("、");
  const salutation = companions.length ? noticeTemplate.replace("{姓名}你好", "{姓名}你们好") : noticeTemplate;
  const text = renderTemplate(salutation, {
    姓名: names, 手机号: booking.phone, 城市: booking.city, 面试日期: booking.date,
    面试时间: booking.time, 面试地址: booking.address || location?.address || "待招聘老师确认",
  });
  if (!text || [...text].length > NOTICE_LIMIT || invalidTextControl(text)) return;
  return { text, location, date: booking.date, time: booking.time };
}

const appointmentLocationKey = (taskId: string) => `appointment-location:${taskId}`;
type Task = { id: string; device_code: string; account_id: string; archive_key: string; conversation_id: string; group_id: string; remark: string;
  notice: string; source_json: string; config_json: string; remark_command_id: string; notice_command_id: string | null; verified_at: number | null; created_at: number };
export function noteAppointmentConfirmation(db: DatabaseSync, code: string, key: string): void {
  const settings = appointmentSettings(db, code);
  if (settings.enabled) db.prepare(`INSERT INTO appointment_confirmations(device_code,archive_key,activated_at) VALUES (?,?,?)
    ON CONFLICT(device_code,archive_key) DO UPDATE SET activated_at=excluded.activated_at`).run(code, key, settings.since);
}
/** Returns true when this account uses the new path, even when data is not yet eligible. */
export function queueAppointmentDispatch(db: DatabaseSync, code: string, key: string): boolean {
  // Disabling later must not revive the legacy notice for the same booking.
  if (db.prepare("SELECT 1 FROM appointment_dispatch WHERE device_code=? AND archive_key=?").get(code, key)) return true;
  const settings = appointmentSettings(db, code);
  if (!settings.enabled) return false;
  if (!db.prepare("SELECT 1 FROM appointment_confirmations WHERE device_code=? AND archive_key=? AND activated_at=?").get(code, key, settings.since)) return true;
  const src = source(db, key);
  const device = db.prepare("SELECT account_id FROM bridge_devices WHERE device_code=?").get(code);
  const account = String(device?.account_id ?? "");
  // 「已约」必须同时有日期和时间，只有报名信息不能当已约发通知。
  if (!src?.confirmed || !src.name || !/^1\d{10}$/.test(src.phone) || !src.date || !src.time || !account
      || !isDirectRecipient(account, src.conversation) || (src.device && (src.device !== code || src.account !== account))) return true;
  const conversations = db.prepare("SELECT nickname FROM agent_conversations WHERE device_code=? AND external_conversation_id=?").all(code, src.conversation);
  if (conversations.length !== 1 || !resolveDeviceInviteGroup(db, code, settings.group)) return true;
  if (db.prepare("SELECT 1 FROM appointment_dispatch WHERE device_code=? AND account_id=? AND archive_key=?").get(code, account, key)) return true;
  // A notice already queued by the old path must never be followed by another notice.
  if (db.prepare("SELECT 1 FROM bridge_commands WHERE device_code=? AND idempotency_key IN (?,?)").get(code, `group-notify:${key}`, `dify-group-notify:${key}`)) return true;
  const values: Record<string, string> = { 姓名: src.name, 手机号: src.phone, 城市: src.city, 面试日期: src.date, 面试时间: src.time, 面试地址: src.address };
  const remark = renderTemplate(settings.template, values);
  if (!validRemarkTemplate(settings.template) || !remark || [...remark].length > 32 || CONTROL.test(remark)) return true;
  // 通知正文在入队时就渲染并留档：之后运营改模板，也不会改写已发生的通知内容。
  const notice = renderTemplate(settings.noticeTemplate, values);
  if (!notice || [...notice].length > NOTICE_LIMIT || invalidTextControl(notice)) return true;
  const id = randomUUID(), command = randomUUID(), now = Date.now();
  db.exec("SAVEPOINT appointment_create");
  try {
    db.prepare(`INSERT INTO appointment_dispatch(id,device_code,account_id,archive_key,conversation_id,group_id,remark,notice,source_json,config_json,remark_command_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, code, account, key, src.conversation, settings.group, remark, notice, JSON.stringify(src), JSON.stringify(settings), command, now);
    db.prepare(`INSERT INTO bridge_commands(id,device_code,customer_id,contact_id,content,idempotency_key,kind,created_at) VALUES (?,?,0,?,?,?,'appointment_remark',?)`)
      .run(command, code, src.conversation, JSON.stringify({ appointment_id: id, account_id: account, conversation_id: src.conversation, remark }), `appointment-remark:${id}`, now);
    db.exec("RELEASE appointment_create");
  } catch (error) { db.exec("ROLLBACK TO appointment_create; RELEASE appointment_create"); throw error; }
  return true;
}
function readTask(db: DatabaseSync, code: string, command: string): Task | undefined {
  return db.prepare(`SELECT a.* FROM appointment_dispatch a WHERE a.device_code=? AND (
    a.remark_command_id=? OR a.notice_command_id=? OR EXISTS (
      SELECT 1 FROM bridge_commands c WHERE c.id=? AND c.device_code=a.device_code
        AND c.kind='appointment_location' AND c.after_command_id=a.notice_command_id AND c.idempotency_key='appointment-location:'||a.id
    ))`).get(code, command, command, command) as Task | undefined;
}
function validTask(db: DatabaseSync, task: Task): boolean {
  const settings = appointmentSettings(db, task.device_code);
  const savedSettings = parse(task.config_json);
  if (typeof savedSettings.groupTemplate === "string") savedSettings.groupTemplate = currentGroupTemplate(savedSettings.groupTemplate);
  const device = db.prepare("SELECT account_id,state FROM bridge_devices WHERE device_code=?").get(task.device_code);
  const src = source(db, task.archive_key);
  const conversations = db.prepare("SELECT takeover,recruit_status FROM agent_conversations WHERE device_code=? AND external_conversation_id=?").all(task.device_code, task.conversation_id);
  return device?.account_id === task.account_id && device.state === "online" && settings.enabled
    && conversations.length === 1 && !conversations[0].takeover && conversations[0].recruit_status !== "disqualified"
    && JSON.stringify(settings) === JSON.stringify(savedSettings) && src?.confirmed === true && JSON.stringify(src) === task.source_json
    && Boolean(db.prepare("SELECT 1 FROM service_positions WHERE id=? AND status='enabled'").get(src.position))
    && Boolean(resolveDeviceInviteGroup(db, task.device_code, task.group_id));
}
export function appointmentCommandValid(db: DatabaseSync, code: string, command: string): boolean {
  const task = readTask(db, code, command);
  const duplicate = task && db.prepare("SELECT 1 FROM recipient_bindings WHERE remark=? AND NOT(device_code=? AND account_id=? AND conversation_id=?)").get(task.remark, code, task.account_id, task.conversation_id);
  if (!task || duplicate || !validTask(db, task) || !(task.remark_command_id === command || task.verified_at)
      || accountPaused(db,code)) return false;
  const src = source(db, task.archive_key)!;
  if (!(appointmentTime(src.date, src.time) > Date.now())) return false;
  if (task.remark_command_id === command) return true;
  const binding = db.prepare("SELECT remark,status FROM recipient_bindings WHERE device_code=? AND account_id=? AND conversation_id=?")
    .get(code, task.account_id, task.conversation_id);
  if (binding && (binding.remark !== task.remark || binding.status !== "verified")) return false;
  if (command !== task.notice_command_id && !db.prepare("SELECT 1 FROM bridge_commands WHERE id=? AND status='succeeded' AND simulated=0")
    .get(task.notice_command_id)) return false;
  const card = db.prepare("SELECT contact_id, attachment_json FROM bridge_commands WHERE device_code=? AND idempotency_key=?")
    .get(code, appointmentLocationKey(task.id));
  if (!card) return command === task.notice_command_id;
  const snapshot = parse(card.attachment_json);
  const current = noticeLocation(db, task.archive_key, src.position, src.address);
  return card.contact_id === task.conversation_id && snapshot.account_id === task.account_id
    && current !== null && JSON.stringify(snapshot.location) === JSON.stringify(current);
}
export function authorizeAppointment(db: DatabaseSync, code: string, command: string, lease: string) {
  const row = db.prepare("SELECT kind,status,lease_token,lease_until FROM bridge_commands WHERE device_code=? AND id=?").get(code, command);
  return { ok: Boolean(row && ["appointment_remark", "appointment_notice", "appointment_location"].includes(String(row.kind)) && row.status === "claimed"
    && row.lease_token === lease && Number(row.lease_until) > Date.now() && appointmentCommandValid(db, code, command)) };
}
/** Called only for a device-authenticated successful remark receipt, backed by target readback. */
export function completeAppointmentRemark(db: DatabaseSync, code: string, command: string, proof: string): boolean {
  const task = readTask(db, code, command), evidence = parse(proof);
  if (!task || task.remark_command_id !== command || evidence.account_id !== task.account_id || evidence.conversation_id !== task.conversation_id || evidence.remark !== task.remark) return false;
  if (task.verified_at) return true;
  // Even when configuration changed during input, preserve the verified new
  // search name. Only notification creation requires the task to remain valid.
  if (db.prepare("SELECT account_id FROM bridge_devices WHERE device_code=?").get(code)?.account_id !== task.account_id) return false;
  const src = source(db, task.archive_key);
  const canNotify = src && appointmentTime(src.date, src.time) > Date.now() && validTask(db, task);
  // Keep the search binding aligned, or the normal reply guard would reject the new name.
  const duplicate = db.prepare("SELECT 1 FROM recipient_bindings WHERE remark=? AND NOT(device_code=? AND account_id=? AND conversation_id=?)").get(task.remark, code, task.account_id, task.conversation_id);
  if (duplicate) return false;
  db.prepare(`UPDATE recipient_bindings SET remark=?,status='verified' WHERE device_code=? AND account_id=? AND conversation_id=?`)
    .run(task.remark, code, task.account_id, task.conversation_id);
  db.prepare("UPDATE agent_conversations SET nickname=?,updated_at=CURRENT_TIMESTAMP WHERE device_code=? AND external_conversation_id=?").run(task.remark, code, task.conversation_id);
  db.prepare("UPDATE agent_archive SET remark=? WHERE session_key=?").run(task.remark, task.archive_key);
  db.prepare("UPDATE appointment_dispatch SET verified_at=? WHERE id=?").run(Date.now(), task.id);
  if (!canNotify || !src) return true;
  const settings = appointmentSettings(db, code);
  const location = noticeLocation(db, task.archive_key, src.position, src.address);
  const values: Record<string, string> = { 姓名: src.name, 手机号: src.phone, 城市: src.city, 面试日期: src.date, 面试时间: src.time,
    面试地址: src.address || location?.address || "待招聘老师确认" };
  const noticeText = renderTemplate(settings.noticeTemplate, values) || task.notice || task.remark;
  if ([...noticeText].length > NOTICE_LIMIT || invalidTextControl(noticeText)) return true;
  const privateChat = db.prepare("SELECT customer_id FROM agent_conversations WHERE device_code=? AND external_conversation_id=?").get(code, task.conversation_id) as { customer_id: number } | undefined;
  if (!privateChat) return true;
  const group = resolveDeviceInviteGroup(db, code, task.group_id)!;
  const groupCustomer = ensureGroupConversation(db, code, group.conv_id, group.name);
  const notice = randomUUID(), now = Date.now();
  // 私聊两条独立指令，文字确认后才允许领取卡片。
  // 模板写了 {定位卡} 时把「要不要卡、能不能配上」记在指令的 attachment_json，
  // 地址匹配不上不阻塞发送，事后仍能从这条通知记录里看出原因。
  const cardRequired = templateRequestsLocationCard(settings.noticeTemplate);
  const noticeAttachment = cardRequired
    ? JSON.stringify({ kind: "text", location_card: location ? "attached" : "missing" })
    : null;
  db.prepare(`INSERT INTO bridge_commands(id,device_code,customer_id,contact_id,content,idempotency_key,kind,created_at,attachment_json) VALUES (?,?,?,?,?,?,'appointment_notice',?,?)`)
    .run(notice, code, Number(privateChat.customer_id), task.conversation_id, noticeText, `appointment-notice:${task.id}`, now, noticeAttachment);
  if (location) {
    db.prepare(`INSERT INTO bridge_commands(id,device_code,customer_id,contact_id,content,idempotency_key,kind,created_at,attachment_json,after_command_id)
      VALUES (?,?,?,?,?,?,'appointment_location',?,?,?)`).run(randomUUID(),code,Number(privateChat.customer_id),
      task.conversation_id,`[位置卡] ${location.name}`,appointmentLocationKey(task.id),now,
      JSON.stringify({kind:"location",account_id:task.account_id,location}),notice);
  }
  // 通道 B：报名群只报「这个人要面试」，用群模板且不带定位卡；
  // 群绑定失效时由 device-bridge 按退避重试，不在这里判死。
  // 入队前按「设备+会话+日期」查账本，Dify 旧通道发过就不再重复发。
  const groupKey = `group-notify:${task.archive_key}`;
  if (!groupNoticeAlreadyQueued(db, code, task.archive_key, src.date)) {
    const groupContent = settings.groupTemplate === DEFAULT_GROUP_TEMPLATE
      ? buildArchiveNoticeLine(db, {name: src.name, phone: src.phone, positionId: src.position, interviewDate: src.date,
        interviewTime: src.time, interviewAddress: src.address})
      : groupNoticeText(settings.groupTemplate, {...values, 面试地址: src.address, 公司: archiveNoticeCompany(db, src.position),
        岗位: archiveNoticePosition(db, src.position)}, "confirmed");
    db.prepare(`INSERT INTO bridge_commands(id,device_code,customer_id,contact_id,content,idempotency_key,kind,created_at) VALUES (?,?,?,?,?,?,'group-notify',?)`)
      .run(randomUUID(), code, groupCustomer, group.conv_id, groupContent, groupKey, now);
    markGroupNoticeQueued(db, code, task.archive_key, src.date, groupContent);
  }
  db.prepare("UPDATE appointment_dispatch SET verified_at=?,notice_command_id=?,notice=? WHERE id=?").run(now, notice, noticeText, task.id);
  return true;
}
export function appointmentDispatchState(db: DatabaseSync, code: string, key: string) {
  const task = db.prepare("SELECT * FROM appointment_dispatch WHERE device_code=? AND archive_key=? ORDER BY created_at DESC LIMIT 1").get(code, key) as Task | undefined;
  if (!task) return undefined;
  const command = db.prepare("SELECT status,error,lease_until,simulated FROM bridge_commands WHERE id=?").get(task.notice_command_id || task.remark_command_id);
  let status = String(command?.status ?? "unknown");
  if (status === "claimed" && Number(command?.lease_until) <= Date.now()) status = "unknown";
  if (status === "queued" || status === "claimed") status = task.verified_at ? "notice_pending" : "remark_pending";
  if (status === "succeeded") status = command?.simulated ? "unknown" : task.verified_at && task.notice_command_id ? "sent" : "remark_verified";
  const location = db.prepare("SELECT status,error,lease_until FROM bridge_commands WHERE device_code=? AND idempotency_key=?")
    .get(code,appointmentLocationKey(task.id));
  const state = (row: { status?: unknown; lease_until?: unknown } | undefined) =>
    row?.status === "claimed" && Number(row.lease_until) <= Date.now() ? "unknown" : String(row?.status ?? "unknown");
  const textStatus = task.notice_command_id ? state(command) : "absent";
  const locationStatus = !task.notice_command_id ? "absent" : !location ? "not_configured"
    : location.status === "queued" && textStatus !== "succeeded" ? "waiting_text" : state(location);
  if (status === "sent" && location) {
    if (locationStatus === "queued" || locationStatus === "claimed") status = "location_pending";
    else if (locationStatus !== "succeeded") status = `location_${locationStatus}`;
  }
  // 私聊通知的 status 只看 notice_command_id，群通知是另一条指令；
  // 单独回传群通知状态，登记页才看得到群消息的待重发/失败。
  const group = db.prepare("SELECT status,retry_count FROM bridge_commands WHERE device_code=? AND idempotency_key=?")
    .get(code, `group-notify:${key}`) as { status: string; retry_count: number } | undefined;
  let groupStatus = "absent";
  if (group) {
    const raw = String(group.status);
    if (raw === "succeeded") groupStatus = "sent";
    else if (raw === "failed") groupStatus = "failed";
    else if (raw === "queued") groupStatus = Number(group.retry_count ?? 0) > 0 ? "retrying" : "queued";
    else groupStatus = "queued"; // claimed/unknown 都还没确定送达，按待发送展示
  }
  return { status, remark: task.remark, notice: task.notice, group_id: task.group_id, verified: Boolean(task.verified_at),
    group_status: groupStatus, text_status: textStatus, location_status: locationStatus, detail: String(command?.error || location?.error || "") };
}
