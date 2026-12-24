import type { DatabaseSync } from "node:sqlite";
import { parseDeviceData } from "../../shared/device-factories.js";
import { deviceInviteGroupBinding, resolveDeviceInviteGroup } from "../../shared/invite-group.js";
import { monthDayOf } from "./archive-notify.js";
import { APPLICANT_GROUP_PREFIX } from "./multi-applicant-registration.js";
import { groupStatus, deliveryState } from "./registration-delivery.js";

export type TalentRow = {
  source_key: string; kind: string | null; source_row: number | null; device_code: string;
  name: string; phone: string; factory: string; collected_at: string | null;
  valid_name: number; valid_phone: number; valid_factory: number;
  tenant_id: number; chat_id: number | null; customer_id: number; session: string; account_id: string;
  position_id: number; interview_date: string; interview_time: string;
  confirmed: number; outcome: string; command_id: string | null;
};

const labels: Record<string,string> = {
  agent_archive: "面试档案", agent_multi_applicant_drafts: "多人报名资料",
  agent_multi_applicants: "同行人报名", dify_recruitment_state: "接待草稿",
  agent_conversations: "会话档案", candidate_events: "候选人记录",
};

function sourceLabel(row: TalentRow) {
  if (!row.kind) return "历史收录";
  if (row.source_key.startsWith("archive:manual:")) return "人工登记";
  return labels[row.kind];
}

// Show the first matching received message as a reference, never the entire
// conversation (a single form may include another applicant's details).
function incomingReferences(db: DatabaseSync, row: TalentRow) {
  if (!row.chat_id) return;
  const messages = db.prepare(`SELECT id,content,datetime(created_at) at_time FROM agent_messages
    WHERE tenant_id=? AND device_code=? AND customer_id=? AND direction='inbound' AND status='received'
      AND EXISTS (SELECT 1 FROM bridge_inbound b WHERE b.device_code=agent_messages.device_code
        AND b.event_id=?||':'||agent_messages.wecom_inbound_id)
    ORDER BY id`);
  type Reference = { id: number; at: string };
  let name: Reference | undefined;
  let phone: Reference | undefined;
  for (const message of messages.iterate(row.tenant_id,row.device_code,row.customer_id,row.session)) {
    const text = String(message.content);
    const ref = {id:Number(message.id), at:String(message.at_time || "")};
    if (!name && row.valid_name && (text.trim() === row.name ||
        (row.name.length > 1 && text.includes(row.name)))) name = ref;
    if (!phone && row.valid_phone && text.replace(/(?<=\d)[\s-]+(?=\d)/g,"").match(/\d+/g)
        ?.some(number => number === row.phone || number === "86" + row.phone)) phone = ref;
    if (name && phone) break;
  }
  return { name, phone };
}

type Command = Record<string, unknown>;
type Receipt = { status: string; at?: number; message_id?: string };

function privateReceipt(command: Command, row: TalentRow): Receipt {
  if (command.simulated || command.contact_id !== row.session || command.customer_id !== row.customer_id)
    return {status:"unknown"};
  if (command.status !== "succeeded") return {status:deliveryState(command,Date.now())};
  const id = String(command.message_id);
  if (!command.receipt_at || !id.startsWith(row.session + ":") || !id.slice(row.session.length + 1).trim())
    return {status:"unknown"};
  return {status:"sent", at:Number(command.receipt_at), message_id:id};
}

function dispatchFor(db: DatabaseSync, row: TalentRow, key: string) {
  const dispatch = db.prepare(`SELECT source_json,notice_command_id,group_id,notice
    FROM appointment_dispatch WHERE device_code=? AND account_id=? AND archive_key=?
    AND conversation_id=? AND verified_at IS NOT NULL`).get(row.device_code,row.account_id,key,row.session);
  if (!dispatch) return;
  const source = parseDeviceData(dispatch.source_json);
  if (source.name !== row.name || source.phone !== row.phone || source.position !== row.position_id ||
      source.date !== row.interview_date || source.time !== row.interview_time ||
      source.conversation !== row.session || !source.confirmed) return;
  const notice = db.prepare(`SELECT * FROM bridge_commands WHERE device_code=? AND id=?
    AND kind='appointment_notice' AND content=?`).get(row.device_code,String(dispatch.notice_command_id),String(dispatch.notice));
  return { group:String(dispatch.group_id), notice:notice && privateReceipt(notice,row) };
}

// Agent delivery may point to the final location card. Require the actual
// outgoing notice in this chat and the same inbound turn before crediting text.
function tracedNotice(db: DatabaseSync, row: TalentRow): Receipt | undefined {
  const traces = db.prepare(`SELECT t.delivery_status,t.delivery_message_id,
      json_extract(t.reply_json,'$.appointment_delivery.text') AS notice,
      json_extract(t.reply_json,'$.appointment_delivery.turn_id') AS turn,
      json_extract(t.reply_json,'$.capture.phone') AS phone
    FROM agent_execution_trace t
    WHERE t.device_code=? AND t.session_key=? AND t.position_id=? AND t.engine='agent'
      AND t.status='succeeded' AND t.customer_id IN (0,?) AND json_valid(t.reply_json)
      AND json_extract(t.reply_json,'$.appointment_delivery.account_id')=?
      AND json_extract(t.reply_json,'$.appointment_delivery.date')=?
      AND json_extract(t.reply_json,'$.appointment_delivery.time')=?
    ORDER BY t.created_at DESC`).all(row.device_code,row.session,row.position_id,row.customer_id,
      row.account_id,row.interview_date,row.interview_time);
  let pending: Receipt | undefined;
  for (const trace of traces) {
    if (!String(trace.notice || "").includes(row.name) || (trace.phone && trace.phone !== row.phone)) continue;
    if (trace.delivery_status !== "sent") {
      pending ??= {status:trace.delivery_status === "failed" ? "failed" : "unknown"};
      continue;
    }
    const text = db.prepare(`SELECT o.event_id,unixepoch(m.created_at)*1000 AS stamp
      FROM agent_messages m JOIN bridge_outbound o ON o.device_code=m.device_code AND o.source_event_id=m.source_event_id
      JOIN agent_messages i ON i.device_code=m.device_code AND i.customer_id=m.customer_id AND i.id<m.id
        AND i.direction='inbound' AND i.status='received' AND i.wecom_inbound_id=?
      JOIN bridge_inbound b ON b.device_code=i.device_code AND b.event_id=o.contact_id||':'||i.wecom_inbound_id
      JOIN bridge_outbound last ON last.device_code=o.device_code AND last.contact_id=o.contact_id AND last.event_id=?
      JOIN agent_messages e ON e.device_code=m.device_code AND e.customer_id=m.customer_id AND e.source_event_id=last.source_event_id
        AND e.status='sent' AND e.direction='outbound'
      WHERE m.device_code=? AND m.customer_id=? AND o.contact_id=? AND m.direction='outbound' AND m.status='sent'
        AND m.content=? AND (m.id=e.id OR (e.content='[位置]' AND m.id<e.id))
        AND NOT EXISTS (SELECT 1 FROM agent_messages mid WHERE mid.device_code=m.device_code
          AND mid.customer_id=m.customer_id AND mid.id>i.id AND mid.id<e.id AND mid.id<>m.id)
      LIMIT 1`).get(String(trace.turn),String(trace.delivery_message_id),row.device_code,row.customer_id,row.session,String(trace.notice));
    if (text && String(text.event_id).startsWith(row.session + ":") && String(trace.delivery_message_id).startsWith(row.session + ":"))
      return {status:"sent", at:Number(text.stamp), message_id:String(text.event_id)};
    pending ??= {status:"unknown"};
  }
  return pending;
}

function recoveredNotice(db: DatabaseSync, row: TalentRow, command: Command): Receipt | undefined {
  const proof = parseDeviceData(command.attachment_json);
  if (proof.kind !== "recovered_group_notice" || proof.account_id !== row.account_id ||
      proof.customer_id !== row.customer_id || proof.position_id !== row.position_id ||
      proof.date !== row.interview_date || proof.time !== row.interview_time) return;
  const text = db.prepare(`SELECT t.* FROM bridge_commands t
    JOIN bridge_commands card ON card.device_code=t.device_code AND card.after_command_id=t.id
      AND card.contact_id=t.contact_id AND card.customer_id=t.customer_id AND card.status='succeeded'
      AND card.receipt_at IS NOT NULL AND card.simulated=0
    JOIN bridge_outbound o ON o.device_code=t.device_code AND o.contact_id=t.contact_id AND o.event_id=t.message_id
    JOIN agent_messages m ON m.device_code=t.device_code AND m.source_event_id=o.source_event_id
      AND m.customer_id=t.customer_id AND m.direction='outbound' AND m.status='sent' AND m.content=t.content
    WHERE t.device_code=? AND t.kind='manual_attachment' AND t.id=? AND card.id=?`)
    .get(row.device_code,String(proof.text_id),String(proof.card_id));
  if (text) return privateReceipt(text,row);
}

function deliveries(db: DatabaseSync, row: TalentRow) {
  const companion = row.kind === "agent_multi_applicants";
  if (!row.chat_id || (!companion && row.kind !== "agent_archive") || !row.valid_phone || !row.valid_name) return;
  const key = row.source_key.slice("archive:".length);
  const dispatch = companion ? undefined : dispatchFor(db,row,key);
  const binding = dispatch?.group || deviceInviteGroupBinding(db,row.device_code);
  const groupId = binding.startsWith("R:") ? binding : resolveDeviceInviteGroup(db,row.device_code,binding)?.conv_id;
  const commands = companion
    ? db.prepare("SELECT * FROM bridge_commands WHERE device_code=? AND id=? AND idempotency_key=?")
      .all(row.device_code,row.command_id,APPLICANT_GROUP_PREFIX + row.source_row)
    : db.prepare("SELECT * FROM bridge_commands WHERE device_code=? AND idempotency_key IN (?,?) ORDER BY created_at DESC")
      .all(row.device_code,"group-notify:" + key,"dify-group-notify:" + key);
  let notice = companion ? undefined : dispatch?.notice ?? tracedNotice(db,row);
  let group: Receipt | undefined;
  for (const command of commands) {
    const content = String(command.content);
    const slot = content.match(/(\d{1,2}\/\d{1,2})\s+(\d{2}:\d{2})\b/);
    if (!groupId || command.contact_id !== groupId || command.simulated ||
        !content.includes(row.name) || !content.match(/\d+/g)?.includes(row.phone) ||
        !slot || slot[1] !== monthDayOf(row.interview_date) || slot[2] !== row.interview_time.padStart(5,"0")) {
      group ??= {status:"unknown"};
      continue;
    }
    const status = groupStatus([command],row,Date.now(),groupId);
    if (status === "unknown") {
      group ??= {status};
      continue;
    }
    if (!companion && notice?.status !== "sent") notice = recoveredNotice(db,row,command) ?? notice;
    if (status === "sent") {
      group = {status,at:Number(command.receipt_at),message_id:String(command.message_id)};
      break;
    }
    group ??= {status};
  }
  return { notice, group };
}

export function talentEvidence(db: DatabaseSync, row: TalentRow) {
  const confirmed = !!(row.confirmed && row.interview_date && row.interview_time);
  const progress: string[] = [];
  if (row.kind === "agent_multi_applicants" || (row.kind === "agent_archive" && row.valid_name && row.valid_phone)
      || (row.kind === "candidate_events" && ["invited","checked_in"].includes(row.outcome))) progress.push("已报名");
  if (confirmed) progress.push("已确认面试");
  if (row.outcome === "arrived" || row.outcome === "checked_in") progress.push("已到场");
  if (row.outcome === "noshow") progress.push("未到场");
  if (row.outcome === "gave_up") progress.push("已放弃");
  return {
    source: sourceLabel(row), source_id: row.source_row,
    complete: !!(row.valid_name && row.valid_phone && row.valid_factory),
    factory: row.factory, interview_date: row.interview_date, interview_time: row.interview_time,
    collected_at: row.collected_at,
    ...(row.chat_id && { account_id:row.account_id, session:row.session, chat_id:row.chat_id }),
    references: incomingReferences(db,row),
    progress,
    ...(row.interview_date && row.interview_time && deliveries(db,row)),
  };
}
