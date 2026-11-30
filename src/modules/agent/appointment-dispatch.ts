import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ensureGroupConversation, resolveDeviceInviteGroup } from "../../shared/invite-group.js";
import { isDirectRecipient } from "../messaging/recipient-binding.js";

const DEFAULT_TEMPLATE = "{姓名}{手机号}";
const FIELDS = ["姓名", "手机号", "城市", "面试日期", "面试时间"];
const parse = (raw: unknown): Record<string, unknown> => {
  try { const obj: unknown = JSON.parse(String(raw || "{}")); return obj && typeof obj === "object" && !Array.isArray(obj) ? obj as Record<string, unknown> : {}; }
  catch { return {}; }
};
export function validRemarkTemplate(raw: unknown): raw is string {
  return typeof raw === "string" && raw.trim().length > 0 && raw.length <= 120 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(raw)
    && !raw.replace(/\{([^{}]+)\}/g, (_, key: string) => FIELDS.includes(key) ? "" : "{").match(/[{}]/)
    && raw.includes("{姓名}") && raw.includes("{手机号}");
}
export function appointmentSettings(db: DatabaseSync, code: string) {
  const row = db.prepare("SELECT data_json FROM agent_devices WHERE json_extract(data_json,'$.device_code')=? AND status='enabled'").get(code);
  const data = parse(row?.data_json);
  return { enabled: data.appointment_dispatch_enabled === true, template: String(data.appointment_remark_template ?? DEFAULT_TEMPLATE),
    group: String(data.group_chat ?? ""), since: Number(data.appointment_dispatch_since ?? 0) };
}
export function validateAppointmentSettings(db: DatabaseSync, data: Record<string, unknown>, previous: Record<string, unknown> = {}): string | undefined {
  if (data.appointment_dispatch_enabled !== undefined && typeof data.appointment_dispatch_enabled !== "boolean") return "预约备注开关无效";
  const template = data.appointment_remark_template ?? DEFAULT_TEMPLATE;
  if (!validRemarkTemplate(template)) return "备注格式须包含{姓名}和{手机号}，可选{城市}、{面试日期}、{面试时间}，且为120字内单行文字";
  data.appointment_remark_template = template.trim();
  // A caller cannot set the activation boundary; turning on is prospective.
  data.appointment_dispatch_since = previous.appointment_dispatch_since ?? 0;
  if (data.appointment_dispatch_enabled === true) {
    if (!String(data.group_chat ?? "").startsWith("R:") || !resolveDeviceInviteGroup(db, String(data.device_code ?? ""), String(data.group_chat))) return "开启预约备注前，请先选择当前账号已同步的报名通知群";
    if (previous.appointment_dispatch_enabled !== true) data.appointment_dispatch_since = Date.now();
  }
}
function source(db: DatabaseSync, key: string) {
  const row = db.prepare("SELECT name,phone,city,interview_date,interview_time,interview_confirmed,position_id,dify_device_code,dify_account_id,dify_external_session FROM agent_archive WHERE session_key=?").get(key);
  if (!row) return undefined;
  return { name: String(row.name ?? "").trim(), phone: String(row.phone ?? "").trim(), city: String(row.city ?? "").trim(),
    date: String(row.interview_date ?? ""), time: String(row.interview_time ?? ""), confirmed: Number(row.interview_confirmed) === 1,
    position: Number(row.position_id), device: String(row.dify_device_code ?? ""), account: String(row.dify_account_id ?? ""),
    conversation: String(row.dify_external_session || key) };
}
type Task = { id: string; device_code: string; account_id: string; archive_key: string; conversation_id: string; group_id: string; remark: string;
  source_json: string; config_json: string; remark_command_id: string; notice_command_id: string | null; verified_at: number | null; created_at: number };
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
  if (!src?.confirmed || !src.name || !/^1\d{10}$/.test(src.phone) || !(src.date || src.time) || !account
      || !isDirectRecipient(account, src.conversation) || (src.device && (src.device !== code || src.account !== account))) return true;
  const conversations = db.prepare("SELECT nickname FROM agent_conversations WHERE device_code=? AND external_conversation_id=?").all(code, src.conversation);
  if (conversations.length !== 1 || !resolveDeviceInviteGroup(db, code, settings.group)) return true;
  if (db.prepare("SELECT 1 FROM appointment_dispatch WHERE device_code=? AND account_id=? AND archive_key=?").get(code, account, key)) return true;
  // A notice already queued by the old path must never be followed by another notice.
  if (db.prepare("SELECT 1 FROM bridge_commands WHERE device_code=? AND idempotency_key IN (?,?)").get(code, `group-notify:${key}`, `dify-group-notify:${key}`)) return true;
  const values: Record<string, string> = { 姓名: src.name, 手机号: src.phone, 城市: src.city, 面试日期: src.date, 面试时间: src.time };
  const remark = settings.template.replace(/\{([^{}]+)\}/g, (_, field: string) => values[field] ?? "").trim();
  if (!validRemarkTemplate(settings.template) || !remark || [...remark].length > 32 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(remark)) return true;
  const id = randomUUID(), command = randomUUID(), now = Date.now();
  db.exec("SAVEPOINT appointment_create");
  try {
    db.prepare(`INSERT INTO appointment_dispatch(id,device_code,account_id,archive_key,conversation_id,group_id,remark,source_json,config_json,remark_command_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, code, account, key, src.conversation, settings.group, remark, JSON.stringify(src), JSON.stringify(settings), command, now);
    db.prepare(`INSERT INTO bridge_commands(id,device_code,customer_id,contact_id,content,idempotency_key,kind,created_at) VALUES (?,?,0,?,?,?,'appointment_remark',?)`)
      .run(command, code, src.conversation, JSON.stringify({ appointment_id: id, account_id: account, conversation_id: src.conversation, remark }), `appointment-remark:${id}`, now);
    db.exec("RELEASE appointment_create");
  } catch (error) { db.exec("ROLLBACK TO appointment_create; RELEASE appointment_create"); throw error; }
  return true;
}
function readTask(db: DatabaseSync, code: string, command: string): Task | undefined {
  return db.prepare("SELECT * FROM appointment_dispatch WHERE device_code=? AND (remark_command_id=? OR notice_command_id=?)").get(code, command, command) as Task | undefined;
}
function validTask(db: DatabaseSync, task: Task): boolean {
  const settings = appointmentSettings(db, task.device_code);
  const device = db.prepare("SELECT account_id,state FROM bridge_devices WHERE device_code=?").get(task.device_code);
  const src = source(db, task.archive_key);
  const conversations = db.prepare("SELECT takeover,recruit_status FROM agent_conversations WHERE device_code=? AND external_conversation_id=?").all(task.device_code, task.conversation_id);
  return device?.account_id === task.account_id && device.state === "online" && settings.enabled
    && conversations.length === 1 && !conversations[0].takeover && conversations[0].recruit_status !== "disqualified"
    && JSON.stringify(settings) === task.config_json && src?.confirmed === true && JSON.stringify(src) === task.source_json
    && Boolean(db.prepare("SELECT 1 FROM service_positions WHERE id=? AND status='enabled'").get(src.position))
    && Boolean(resolveDeviceInviteGroup(db, task.device_code, task.group_id));
}
export function appointmentCommandValid(db: DatabaseSync, code: string, command: string): boolean {
  const task = readTask(db, code, command);
  const duplicate = task && db.prepare("SELECT 1 FROM recipient_bindings WHERE remark=? AND NOT(device_code=? AND account_id=? AND conversation_id=?)").get(task.remark, code, task.account_id, task.conversation_id);
  return Boolean(task && !duplicate && validTask(db, task) && (task.remark_command_id === command || task.verified_at));
}
export function authorizeAppointment(db: DatabaseSync, code: string, command: string, lease: string) {
  const row = db.prepare("SELECT kind,status,lease_token,lease_until FROM bridge_commands WHERE device_code=? AND id=?").get(code, command);
  return { ok: Boolean(row && ["appointment_remark", "appointment_notice"].includes(String(row.kind)) && row.status === "claimed"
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
  const canNotify = validTask(db, task);
  // Keep the search binding aligned, or the normal reply guard would reject the new name.
  const duplicate = db.prepare("SELECT 1 FROM recipient_bindings WHERE remark=? AND NOT(device_code=? AND account_id=? AND conversation_id=?)").get(task.remark, code, task.account_id, task.conversation_id);
  if (duplicate) return false;
  db.prepare(`UPDATE recipient_bindings SET remark=?,status='verified' WHERE device_code=? AND account_id=? AND conversation_id=?`)
    .run(task.remark, code, task.account_id, task.conversation_id);
  db.prepare("UPDATE agent_conversations SET nickname=?,updated_at=CURRENT_TIMESTAMP WHERE device_code=? AND external_conversation_id=?").run(task.remark, code, task.conversation_id);
  db.prepare("UPDATE agent_archive SET remark=? WHERE session_key=?").run(task.remark, task.archive_key);
  db.prepare("UPDATE appointment_dispatch SET verified_at=? WHERE id=?").run(Date.now(), task.id);
  if (!canNotify) return true;
  const group = resolveDeviceInviteGroup(db, code, task.group_id)!;
  const customer = ensureGroupConversation(db, code, group.conv_id, group.name), notice = randomUUID();
  db.prepare(`INSERT INTO bridge_commands(id,device_code,customer_id,contact_id,content,idempotency_key,kind,created_at) VALUES (?,?,?,?,?,?,'appointment_notice',?)`)
    .run(notice, code, customer, group.conv_id, task.remark, `appointment-notice:${task.id}`, Date.now());
  db.prepare("UPDATE appointment_dispatch SET verified_at=?,notice_command_id=? WHERE id=?").run(Date.now(), notice, task.id);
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
  return { status, remark: task.remark, group_id: task.group_id, verified: Boolean(task.verified_at), detail: String(command?.error ?? "") };
}
