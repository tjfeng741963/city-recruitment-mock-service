import type { DatabaseSync } from "node:sqlite";
import { appointmentSettings } from "./modules/agent/appointment-dispatch.js";
import { firstFlowSegment } from "./modules/agent/agent-flow.routes.js";
import { sharedOpeningParts } from "./modules/agent/shared-opening.js";
import { parseInterviewSchedule } from "./modules/recontact/interview-schedule.js";
import { parseDeviceData, resolveDevicePosition } from "./shared/device-factories.js";
import { readInviteGroupConfig } from "./shared/invite-group.js";
import { normalizePositionFacts } from "./shared/position-facts.js";

// Only return allowlisted text. Remove the whole clause for labelled contacts
// so that a person's name is not left next to a redacted phone number.
export function stripPrivateText(text: string) {
  return text
    .replace(/[\u200b-\u200f\ufeff]/g, "")
    .replace(/【(?:图片|视频|文件)[:：][^】\n]*】/g, "")
    .replace(/(?:https?:\/\/|www\.)[^\s，。；]+|[\w.+-]{1,64}@[\w.-]+\.[a-z]{2,}/gi, "")
    .replace(/(?:\+?86[- .]?)?1[- .]?[3-9](?:[- .]?\d){9}|\(?0\d{2,3}\)?[- ]?\d{3,4}[- ]?\d{4}|\d{7,}/g, "")
    .replace(/(?:wxid_|sk-|[RS][:：])[\w.-]+/gi, "")
    .replace(/(?:联系人|联系电话|对接人|微信号|加微|群名|设备码|设备编号|密钥|密码|api[_ -]?key|token|bearer|webhook|(?:企业微信|微信|企微|报名群|通知群|账号|电话|手机|邮箱|联系)\s*[:：=])[^，。；,;{}\n]+/gi, "")
    .replace(/(?:企业微信|微信|企微|加我|vx|wx|qq|v信|设备号|账号|群号|account_id|device_code|group_chat)[ \t]*(?:是|为|[:：=])?[ \t]*[\w.-]+/gi, "")
    .trim();
}

export function publicText(value: unknown, limit = 2000) {
  if (typeof value !== "string" || value.length > limit || /【(?:图片|视频|文件)[:：]/.test(value)) return "";
  const normalized = value.normalize("NFKC").trim();
  return stripPrivateText(normalized) === normalized ? value.trim() : "";
}

export function privateBindings(db: DatabaseSync) {
  const invite = readInviteGroupConfig(db);
  const values = new Set<string>([invite.groupName, invite.convId, invite.deviceCode]);
  for (const row of db.prepare("SELECT name FROM device_group_chats UNION SELECT account_id FROM bridge_devices").all()) {
    if (row.name) values.add(String(row.name));
  }
  for (const device of db.prepare("SELECT device_name,data_json FROM agent_devices").all()) {
    const data = parseDeviceData(device.data_json);
    for (const value of [device.device_name, data.device_code, data.account_id, data.wechat_id, data.group_chat,
      data.group_name, data.group_chat_name, data.wecom_id, data.wecom_account, data.wechat_account]) {
      if (typeof value === "string") values.add(value.trim());
    }
  }
  return values;
}

export function positionFormats(db: DatabaseSync, position: number, notes: string[]) {
  const stored = db.prepare("SELECT notice,group_format FROM template_installation WHERE position_id=?").get(position);
  const notices = new Set<string>();
  const groups = new Set<string>();
  const devices = db.prepare("SELECT data_json FROM agent_devices WHERE status='enabled'").all();
  for (const device of devices) {
    const data = parseDeviceData(device.data_json);
    if (!data.device_code || resolveDevicePosition(db, data, "agent") !== position) continue;
    const settings = appointmentSettings(db, String(data.device_code));
    notices.add(settings.noticeTemplate);
    groups.add(settings.groupTemplate);
  }
  function pick(values: Set<string>, fallback: unknown, label: string) {
    if (values.size > 1) {
      notes.push("多个账号的" + label + "不同，请手动填写。");
      return "";
    }
    return [...values][0] ?? fallback;
  }
  return {
    notice: pick(notices, stored?.notice, "面试通知"),
    group_format: pick(groups, stored?.group_format, "名单格式"),
  };
}

function followupTexts(db: DatabaseSync, position: number, notes: string[]) {
  const rule = db.prepare("SELECT parts_json,second_round_json,schedule_json FROM recontact_rules WHERE position_id=? AND stage='interview_invite'").get(position);
  if (!rule) return [];
  function textParts(parts: unknown) {
    if (!Array.isArray(parts)) return "";
    return parts.filter(part => part?.kind === "text" && typeof part.value === "string")
      .map(part => part.value).join("\n");
  }
  try {
    if (rule.schedule_json) {
      const schedule = parseInterviewSchedule(JSON.parse(String(rule.schedule_json)));
      const rounds = schedule.rounds.filter(round => round.enabled);
      if (rounds.length > 2) notes.push("模板仅保留前两轮复聊文字。");
      return rounds.map(round => round.text);
    }
    return [textParts(JSON.parse(String(rule.parts_json))),
      textParts(parseDeviceData(rule.second_round_json).parts)];
  } catch {
    notes.push("复聊配置无法读取，请核对话术。");
    return [];
  }
}

export function importPosition(db: DatabaseSync, position: number) {
  const job = db.prepare("SELECT position_name,data_json FROM service_positions WHERE id=? AND status='enabled'").get(position);
  if (!job) return;
  const raw = parseDeviceData(job.data_json);
  const nested = raw.data_json && typeof raw.data_json === "object" ? raw.data_json : {};
  const facts = normalizePositionFacts({ ...raw, ...nested });
  const notes: string[] = [];
  const privateValues = privateBindings(db);
  const formats = positionFormats(db, position, notes);
  for (const value of [facts.contact, facts.contact_phone, facts.contact_name, facts.contact_person,
    facts.wechat_id, facts.wechat, facts.group_name, facts.group_chat]) {
    if (typeof value === "string") privateValues.add(value);
  }
  const bindings = [...privateValues].filter(value => value.length >= 2).sort((a, b) => b.length - a.length);
  let redacted = false;
  function clean(value: unknown) {
    if (typeof value !== "string") return "";
    let text = value.trim().split(/(\{(?:岗位|工资|姓名|手机号|面试日期|面试时间|面试地址|日期|城市|公司|定位卡)\})/).map((piece, index) => {
      if (index % 2) return piece;
      for (const binding of bindings) piece = piece.replaceAll(binding, "");
      return piece;
    }).join("");
    text = stripPrivateText(text).replace(/[，,；;、]+(?=[。！？\n]|$)/g, "");
    if (!publicText(text, 60_000)) text = "";
    if (text !== value.trim()) redacted = true;
    return text;
  }

  const persona = db.prepare("SELECT content FROM agent_persona WHERE position_id=? AND status='enabled'").get(position);
  const faq = db.prepare("SELECT question,answer FROM kb_faq WHERE tenant_id=1 AND scope_level='position' " +
    "AND scope_position_id=? AND status='enabled' AND (question LIKE '%报名%' OR question LIKE '%登记%' " +
    "OR question LIKE '%应聘%' OR keywords LIKE '%报名%') ORDER BY priority DESC,id DESC LIMIT 2").all(position);
  if (faq.length > 1) notes.push("已选优先级最高的一组报名问答。");
  const [first, second] = followupTexts(db, position, notes);
  const shared = sharedOpeningParts(db, position);
  const parts = shared.length ? shared : firstFlowSegment(db, position).map(part => ({ ...part, body: part.content }));
  if (parts.filter(part => part.kind === "text").length > 1) notes.push("多段开场文字已合并，请核对发送顺序。");
  const name = String(job.position_name).trim();
  const wage = String(facts.wage_text ?? "").trim();
  let opening = parts.filter(part => part.kind === "text").map(part => part.body).join("\n");
  opening = opening.split(/(\{岗位\}|\{工资\})/).map((piece, index) => {
    if (index % 2) return piece;
    if (name) piece = piece.replaceAll(name, "{岗位}");
    if (wage) piece = piece.replaceAll(wage, "{工资}");
    return piece;
  }).join("");
  opening = clean(opening);
  if (opening) {
    if (!opening.includes("{岗位}")) opening = "{岗位}\n" + opening;
    if (!opening.includes("{工资}")) {
      opening += "\n薪资：{工资}";
      notes.push("已补入工资变量，请核对原文中的薪资数字。");
    }
  }
  const files = parts.filter(part => part.kind === "image" || part.kind === "video");
  const lookup = db.prepare("SELECT id,name,sha256 FROM media_assets WHERE name=? AND kind=? AND status='enabled' AND position_id=0");
  const assets = files.flatMap(part => {
    const file = lookup.get(part.media_name, part.kind);
    return file && file.name === clean(file.name) && String(file.name).length <= 170 ? [file] : [];
  });
  if (files.length !== assets.length) notes.push("已跳过岗位专属、停用或名称不宜公开的素材。");
  if (assets.length > 1) notes.push("开场包含多个通用素材，已选第一项，可在下方更换。");
  const draft = {
    persona: clean(persona?.content), opening,
    question: clean(faq[0]?.question), answer: clean(faq[0]?.answer),
    notice: clean(formats.notice), group_format: clean(formats.group_format),
    followup: clean(first), followup_second: clean(second),
  };
  const title = clean(name).slice(0, 64);
  if (redacted) notes.push("已移除疑似私密信息或不符合发布要求的内容，请逐项复核。");
  return { name: title, draft, notes, media: assets[0] ?? null };
}
