import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { canAccessCity, canAccessDevice, type UserScope } from "../../auth/user-scopes.js";
import { parseDeviceData, receptionFactoryIds, resolveDevicePosition } from "../../shared/device-factories.js";
import { flowLocationOptions } from "../../shared/flow-location.js";
import { normalizeInterviewPoints, normalizePositionFacts } from "../../shared/position-facts.js";
import { difyMediaName, type MediaKind } from "../../shared/media-assets.js";
import { openingLocationReply } from "../agent/shared-opening.js";
import { contactOpening } from "../agent/client-reply-queue.js";
import { outageFaqAnswer } from "../agent/faq-media.js";
import { positionKnowledge } from "../agent/position-knowledge.js";
import { replyModePending, replyModeRow } from "../dify/reply-mode-transition.js";
import { directRecipientPeer, isDirectRecipient, readRecipientBinding } from "../messaging/recipient-binding.js";
import { oldCustomerPolicy } from "../agent/old-customers.js";
import { accountPaused } from "../agent/reply-owner.js";
import { appointmentConsentSignal, appointmentTime, hasDeliveredArrivalForDraft, isAppointmentConfirmationPrompt, latestRecruitmentOutbound, recentAgentAppointment } from "../agent/appointment-consent.js";
import { interviewRegistrationDetails, interviewRegistrationReply, registrationForm, pendingRegistrationText, registrationInvitation, nextInterviewTimePlaceholder, renderNextInterviewTime, offeredRegistrationStillOpen } from "../agent/recruitment-acknowledgement.js";
import { parseInterviewSchedule, type InterviewSchedule, interviewRoundTimes } from "./interview-schedule.js";
import { interviewReminderBooking } from "./interview-reminder.js";
import { liveOpeningRecontact } from "./opening-recontact.js";

export type RecontactStage = "work_location" | "interview_invite";
export type RecontactKind = "text" | "image" | "video" | "location";
export type RecontactIntent = "low" | "do_not_contact" | "unclassified";
export type RecontactPart = { kind: RecontactKind; value: string; delay_ms: number };
export type RecontactRound = { wait_minutes: number; parts: RecontactPart[] };
type ResolvedPart = RecontactPart & { content: string; payload: string };
type Provider = "agent" | "dify";
type Position = { id: number; name: string; tenant_id: number; city_id: number; factory_id: number };
export type RecontactTarget = {
  id: number; customer_id: number; nickname: string; position_id: number; device_code: string;
  tenant_id: number; account_id: string; contact_id: string; provider: Provider; mode_generation: string;
  baseline_inbound_id: number; inbound_at: number; last_contact_at: string; reason: string;
  intent: RecontactIntent; intent_evidence: string;
};
type Job = {
  id: number; tenant_id: number; position_id: number; conversation_id: number; customer_id: number;
  device_code: string; account_id: string; contact_id: string; provider: Provider; mode_generation: string;
  source: "auto" | "batch"; stage: RecontactStage | "" | "interview_reminder" | "recruitment_opening"; baseline_inbound_id: number;
  origin_key: string;
  reminder_json: string | null;
  status: string; reason: string; stop_reason: string; due_at: number; created_at: number; revision:number;
  schedule_json: string | null; cycle_id: string | null;
};
type Step = ResolvedPart & {
  round: number;
  job_id: number; seq: number; status: string; reason: string; due_at: number | null;
  confirmed_at: number | null; command_id: string | null;
  followup_round: number | null;
};

const DAY = 86400_000;
const ZONE_OFFSET = 8 * 3600_000;
const SEND_START = 9 * 60;
const SEND_END = 21 * 60;
const ANCHOR_RECOVERY_MS = DAY;
const OPENING_RECHECK_DELAYS = [120_000, 300_000, 900_000];
const INTERVIEW_CYCLE_MS = 14 * DAY;
const OUTBOUND_PROOF_GRACE_MS = 5 * 60_000;
const WAITING_ON_REPLY = "优先处理正常回复";
const WAITING_ON_PREVIOUS_FOLLOWUP = "等待上一条复聊结果核对";
const RECHECK_DELAY_MS = 30_000;
const FOLLOWUP_EXPIRED = "跟进已过期，不补发";

export class RecontactReviewConflict extends Error {
  readonly statusCode = 409;
}
const lowIntent = /^(?:我)?(?:不考虑了|暂时不考虑|暂时不去|不去(?:了)?|不接受|接受不了|不参加面试|先不面试|不感兴趣|再考虑一下|我再想想|暂时没兴趣|等我有需要再联系)[。！!\s]*$/u;
const renewedInterest = /(?:现在可以|我想去|可以面试|还可以安排|重新安排|继续了解|我考虑好了|有时间了)/u;
const interviewInvitationQuestion = /(?:要不要|愿不愿意|想不想|能不能|方便|可以约|想约|要约).{0,14}(?:参加|来|去)?面试|(?:来|去)面试.{0,8}(?:吗|方便|可以)/u;
const noContactPhrases = ["不要再联系", "别再联系", "不用联系了", "不必再联系", "不要联系我", "别联系我", "不要再发", "别再发", "不想再收到", "请勿联系"];

function deviceAccount(db:DatabaseSync,code:string) {
  return db.prepare(`SELECT b.account_id,b.state,b.heartbeat_at,p.account_id AS enabled_account,p.enabled_at
    FROM bridge_devices b JOIN agent_devices d ON json_extract(d.data_json,'$.device_code')=b.device_code AND d.tenant_id=b.tenant_id AND d.status='enabled'
    LEFT JOIN recontact_devices p ON p.device_code=b.device_code WHERE b.device_code=?`).get(code) as
    {account_id:string;state:string;heartbeat_at:number;enabled_account:string|null;enabled_at:number|null} | undefined;
}

export function recontactDeviceStatus(db:DatabaseSync,code:string,now=Date.now()) {
  const row=deviceAccount(db,code);
  const ready=Boolean(row?.account_id && row.state==="online" && now-row.heartbeat_at<=60_000 &&
    db.prepare("SELECT 1 FROM recontact_capability WHERE device_code=? AND account_id=? AND seen_at>=?")
      .get(code,row.account_id,now-60_000) &&
    db.prepare(`SELECT 1 FROM bridge_contacts m
      JOIN agent_conversations c ON c.device_code=m.device_code AND c.customer_id=m.customer_id AND c.external_conversation_id=m.contact_id
      JOIN bridge_devices b ON b.device_code=m.device_code AND b.tenant_id=c.tenant_id
      WHERE m.device_code=? AND ((substr(m.contact_id,1,length(?))=? AND length(m.contact_id)>length(?))
        OR (substr(m.contact_id,1,2)='S:' AND substr(m.contact_id,-length(?))=? AND length(m.contact_id)>length(?)+2))
        AND m.contact_id<>? LIMIT 1`).get(code,`S:${row.account_id}_`,`S:${row.account_id}_`,`S:${row.account_id}_`,
          `_${row.account_id}`,`_${row.account_id}`,`_${row.account_id}`,`S:${row.account_id}_${row.account_id}`));
  const enabled=Boolean(row?.account_id && row.account_id===row.enabled_account);
  const interviewReady=Boolean(ready && db.prepare("SELECT 1 FROM recontact_capability WHERE device_code=? AND account_id=? AND seen_at>=? AND supports_interview_followup=1")
    .get(code,row?.account_id??"",now-60_000));
  return {enabled,ready,interviewReady};
}

export function revokeRecontactDevice(db:DatabaseSync,code:string,now=Date.now()) {
  db.prepare("DELETE FROM recontact_devices WHERE device_code=?").run(code);
  db.prepare("UPDATE recontact_anchors SET consumed=1 WHERE device_code=? AND consumed=0").run(code);
  db.prepare("UPDATE recontact_interview_cycles SET state='closed' WHERE device_code=? AND state='pending'").run(code);
  cancelInvalidRecontacts(db,{device:code},now);
}

export function noteRecontactCapability(db:DatabaseSync,code:string,account:string,now:number,supportsInterviewFollowup=false) {
  if (!account) return;
  db.prepare(`INSERT INTO recontact_capability(device_code,account_id,seen_at,supports_interview_followup) VALUES (?,?,?,?)
    ON CONFLICT(device_code) DO UPDATE SET account_id=excluded.account_id,seen_at=excluded.seen_at,
    supports_interview_followup=excluded.supports_interview_followup`).run(code,account,now,Number(supportsInterviewFollowup));
}

export function setRecontactDevice(db:DatabaseSync,code:string,enabled:boolean,now=Date.now()):boolean {
  const row=deviceAccount(db,code);
  if (!enabled) { revokeRecontactDevice(db,code,now); return true; }
  if (!row?.account_id || !recontactDeviceStatus(db,code,now).ready) return false;
  db.prepare(`INSERT INTO recontact_devices(device_code,account_id,enabled_at) VALUES (?,?,?)
    ON CONFLICT(device_code) DO UPDATE SET account_id=excluded.account_id,enabled_at=excluded.enabled_at
    WHERE recontact_devices.account_id<>excluded.account_id`).run(code,row.account_id,now);
  return true;
}

export function recontactTenant(db: DatabaseSync, scope: UserScope): number {
  return (db.prepare("SELECT tenant_id FROM users WHERE id=?").get(scope.userId) as { tenant_id: number } | undefined)?.tenant_id ?? 0;
}

function selectedPosition(db: DatabaseSync, id: number, tenant: number): Position | undefined {
  return db.prepare("SELECT id,position_name AS name,tenant_id,city_id,factory_id FROM service_positions WHERE id=? AND tenant_id=? AND status='enabled'")
    .get(id,tenant) as Position | undefined;
}

export function boundPositions(db: DatabaseSync, config: Record<string, unknown>, provider: Provider, tenant: number): number[] {
  const primary = resolveDevicePosition(db, config, provider);
  const factories = receptionFactoryIds(db,config,provider);
  if (provider === "agent" || !factories.length) return primary > 0 ? [primary] : [];
  const positions = db.prepare(`SELECT id FROM service_positions WHERE tenant_id=? AND status='enabled'
    AND factory_id IN (${factories.map(() => "?").join(",")})`).all(tenant,...factories) as Array<{id:number}>;
  return [...new Set([primary, ...positions.map(row => row.id)].filter(id => id > 0))];
}

export function recontactPositions(db: DatabaseSync, scope: UserScope) {
  const tenant = recontactTenant(db,scope);
  const positions = db.prepare("SELECT id,position_name AS name,tenant_id,city_id,factory_id FROM service_positions WHERE tenant_id=? AND status='enabled' ORDER BY position_name,id")
    .all(tenant) as Position[];
  const allowed = new Set<number>();
  if (!scope.isAdmin) {
    for (const row of db.prepare("SELECT data_json FROM agent_devices WHERE tenant_id=? AND status='enabled'").all(tenant)) {
      const cfg = parseDeviceData(row.data_json);
      if (!canAccessDevice(scope, String(cfg.device_code ?? ""))) continue;
      const provider = replyModeRow(db,String(cfg.device_code))?.effective ?? (cfg.reply_provider === "dify" ? "dify" : "agent");
      for (const id of boundPositions(db,cfg,provider,tenant)) allowed.add(id);
    }
  }
  return positions.filter(p => canAccessCity(scope,p.city_id) || allowed.has(p.id)).map(({id,name}) => ({id,name}));
}

export function parseRecontactParts(db: DatabaseSync, positionId: number, input: unknown): RecontactPart[] {
  if (!Array.isArray(input) || !input.length || input.length > 12) throw new Error("请配置 1–12 条消息");
  const parts = input.map((row): RecontactPart => {
    const kind = row?.kind as RecontactKind;
    const value = typeof row?.value === "string" ? row.value.trim() : "";
    const delay = row?.delay_ms;
    if (!["text","image","video","location"].includes(kind) || !value || value.length > 2000
      || !Number.isSafeInteger(delay) || delay < 0 || delay > 600_000) throw new Error("消息内容或间隔无效");
    return {kind,value,delay_ms:delay};
  });
  resolveRecontactParts(db,positionId,parts);
  return parts;
}

export function resolveRecontactParts(db: DatabaseSync, positionId: number, parts: RecontactPart[]): ResolvedPart[] {
  const row = db.prepare("SELECT data_json FROM service_positions WHERE id=? AND status='enabled'").get(positionId);
  const locations = flowLocationOptions(parseDeviceData(row?.data_json));
  return parts.map(part => {
    let content = part.value;
    let payload = content;
    if (part.kind === "location") {
      const point = locations.find(item => item.key === part.value);
      if (!point) throw new Error("地点需要有效的地址和坐标");
      content = openingLocationReply(point);
      payload = content;
    }
    if (part.kind === "image" || part.kind === "video") {
      const asset = db.prepare("SELECT id,kind,storage_path,sha256 FROM media_assets WHERE name=? AND status='enabled' AND kind=? AND position_id IN (0,?)")
        .get(part.value,part.kind,positionId) as {id:number;kind:MediaKind;storage_path:string;sha256:string} | undefined;
      const alias = asset && difyMediaName(asset);
      if (!alias) throw new Error("所选素材已失效或不属于该岗位");
      payload = alias;
    }
    return {...part,content,payload};
  });
}

function stamp(value: string): number {
  return Date.parse(value.includes("T") ? value : value.replace(" ","T") + "Z");
}

function latestRecontactInbound(db: DatabaseSync, device: string, customer: number, tenant: number) {
  // If a same-time legacy row lacks a remote ID, use insertion order for that tie.
  return db.prepare(`WITH latest AS (
    SELECT id,content,created_at,source_event_id,wecom_inbound_id
    FROM agent_messages WHERE device_code=? AND customer_id=? AND tenant_id=? AND direction='inbound'
    AND julianday(created_at) IS (
      SELECT julianday(created_at) FROM agent_messages
      WHERE device_code=? AND customer_id=? AND tenant_id=? AND direction='inbound'
      ORDER BY julianday(created_at) DESC LIMIT 1)
  )
    SELECT id,content,created_at,source_event_id FROM latest
    ORDER BY CASE WHEN NOT EXISTS (SELECT 1 FROM latest WHERE wecom_inbound_id IS NULL) THEN length(wecom_inbound_id) END DESC,
      CASE WHEN NOT EXISTS (SELECT 1 FROM latest WHERE wecom_inbound_id IS NULL) THEN wecom_inbound_id END DESC,id DESC LIMIT 1`)
    .get(device, customer, tenant, device, customer, tenant) as {id:number;content:string;created_at:string;source_event_id:string|null} | undefined;
}

export const LOCAL_REPLY_HELD = "该客户本轮已暂停或待核对";

// The queue can expose an older uncertain attachment after the current turn
// finishes. A confirmed booking may keep its reminder only with a newer,
// fully delivered turn in this exact private chat. Never replay the old turn.
function answeredAfterUnknown(db:DatabaseSync, device:string, customer:number, contact:string,
  position:number, inbound:number, pending:string) {
  if (!/^\d+$/.test(pending)) return false;
  return Boolean(db.prepare(`SELECT 1 FROM agent_messages i
    JOIN agent_messages old ON old.device_code=i.device_code AND old.customer_id=i.customer_id
      AND old.tenant_id=i.tenant_id AND old.direction='inbound' AND old.wecom_inbound_id=?
    JOIN agent_execution_trace t ON t.rowid=(SELECT rowid FROM agent_execution_trace
      WHERE device_code=i.device_code AND session_key=? ORDER BY created_at DESC,rowid DESC LIMIT 1)
    WHERE i.id=? AND i.device_code=? AND i.customer_id=? AND i.status='received' AND i.direction='inbound'
      AND i.wecom_inbound_id IS NOT NULL AND i.wecom_inbound_id<>old.wecom_inbound_id
      AND julianday(old.created_at)<julianday(i.created_at)
      AND t.position_id=? AND t.engine='agent' AND t.status='succeeded' AND t.delivery_status='sent'
      AND substr(t.delivery_message_id,1,length(t.session_key)+1)=t.session_key||':'
      AND length(t.delivery_message_id)>length(t.session_key)+1
      AND substr(t.delivery_message_id,length(t.session_key)+2) NOT GLOB '*[^0-9]*'
      AND i.content<>'' AND (t.request_text=i.content OR substr(t.request_text,-length(i.content)-1)=char(10)||i.content)
      AND julianday(t.created_at)>=julianday(i.created_at)
      AND EXISTS (SELECT 1 FROM agent_messages o WHERE o.device_code=i.device_code AND o.customer_id=i.customer_id
        AND o.tenant_id=i.tenant_id AND o.direction='outbound' AND o.status='sent'
        AND julianday(o.created_at) BETWEEN julianday(t.created_at) AND julianday(t.delivery_at))`)
    .get(pending,contact,inbound,device,customer,position));
}

export function recontactTarget(db: DatabaseSync, id: number, days = 0, now = Date.now(), source: Job["source"] = "auto", allowTentative=false, includeConfirmed=false): RecontactTarget | undefined {
  const row = db.prepare(`SELECT c.*, d.data_json, d.status AS device_status, b.account_id,
      m.contact_id, b.tenant_id AS device_tenant
    FROM agent_conversations c JOIN agent_devices d ON json_extract(d.data_json,'$.device_code')=c.device_code AND d.tenant_id=c.tenant_id
    JOIN bridge_devices b ON b.device_code=c.device_code AND b.tenant_id=c.tenant_id
    LEFT JOIN bridge_contacts m ON m.device_code=c.device_code AND m.customer_id=c.customer_id WHERE c.id=?`).get(id) as
    {id:number;customer_id:number;nickname:string;tenant_id:number;device_code:string;account_id:string;contact_id:string;
      data_json:string;device_status:string;external_conversation_id:string;takeover:number;recruit_status:string;state:string} | undefined;
  if (!row) return;
  const {id:conversationId,customer_id,nickname,tenant_id,device_code,account_id,contact_id} = row;
  const cfg = parseDeviceData(row.data_json);
  const mode = replyModeRow(db,device_code);
  const provider = mode?.effective ?? (cfg.reply_provider === "dify" ? "dify" : "agent");
  const mode_generation = mode?.generation ?? "";
  const allowed = boundPositions(db,cfg,provider,tenant_id);
  const identity = createHash("sha256").update(JSON.stringify([device_code,account_id,row.external_conversation_id])).digest("hex");
  const chosen = provider === "dify" ? db.prepare("SELECT position_id FROM dify_recruitment_state WHERE identity=?").get(identity) as {position_id:number|null} | undefined : undefined;
  const position_id = chosen?.position_id ?? resolveDevicePosition(db,cfg,provider);
  const latest = latestRecontactInbound(db, device_code, customer_id, tenant_id);
  const activity = db.prepare(`SELECT created_at FROM agent_messages WHERE device_code=? AND customer_id=? AND tenant_id=?
     AND (direction='inbound' OR (direction='outbound' AND status='sent')) ORDER BY julianday(created_at) DESC,id DESC LIMIT 1`)
    .get(device_code,customer_id,tenant_id) as {created_at:string} | undefined;
  const last_contact_at = activity?.created_at ?? "";
  const binding = contact_id && readRecipientBinding(db,device_code,account_id,contact_id);
  const invitation = provider==="dify" ? db.prepare("SELECT stage FROM dify_invitation_state WHERE identity=? AND position_id=?").get(identity,position_id) : undefined;
  const peer = directRecipientPeer(account_id, row.external_conversation_id ?? "");
  const optOut = peer && db.prepare(`SELECT m.content,m.device_code FROM agent_conversations c
    JOIN agent_messages m ON m.device_code=c.device_code AND m.customer_id=c.customer_id AND m.tenant_id=c.tenant_id
    WHERE c.tenant_id=? AND c.external_conversation_id IN (?,?) AND c.account_id IN ('',?)
      AND m.direction='inbound'
      AND (${noContactPhrases.map(() => "instr(m.content,?)>0").join(" OR ")}) ORDER BY m.id DESC LIMIT 1`)
    .get(tenant_id, `S:${account_id}_${peer}`, `S:${peer}_${account_id}`, account_id, ...noContactPhrases);
  const latestText = latest?.content.trim() ?? "";
  const queue=db.prepare("SELECT items_json FROM client_reply_queue WHERE device_code=? AND account_id=? AND received_at>=? AND observed_at>=?")
    .get(device_code,account_id,now-60_000,now-90_000);
  const local=queue && (JSON.parse(String(queue.items_json)) as Array<{conv_id:string;state:string;message_id:string}>)
    .find(item=>item.conv_id===contact_id);
  const localState=local?.state;
  const low = lowIntent.test(latestText);
  const tentative = appointmentConsentSignal(latestText) === "tentative";
  const intent = optOut ? "do_not_contact" : low || invitation?.stage === "declined" ? "low" : "unclassified";
  let reason = "";
  if (row.device_status !== "enabled") reason = "账号已停用";
  else if (!contact_id || contact_id !== row.external_conversation_id || !isDirectRecipient(account_id,contact_id)
    || (!nickname.trim() && !latest?.source_event_id?.startsWith("bridge-inbound:"))
    || db.prepare("SELECT COUNT(*) AS n FROM agent_conversations WHERE device_code=? AND external_conversation_id=?").get(device_code,contact_id)?.n !== 1
    || (binding && binding.status !== "verified")) reason = "当前企微账号无法核对该私聊";
  else if (replyModePending(db,device_code)) reason = "回复模式正在切换";
  else if (!allowed.includes(position_id) || !selectedPosition(db,position_id,tenant_id)) reason = "岗位已变更或停用";
  else if (row.takeover) reason = "人工已接管";
  else if (optOut) reason = "候选人要求不再联系";
  else if (row.recruit_status === "disqualified" || row.state === "abandoned") reason = "候选人已拒绝或结束";
  else if (source === "auto" && intent === "low" && !(allowTentative && tentative)) reason = "候选人意愿较低，仅可人工选择复聊";
  else if (source === "auto" && (oldCustomerPolicy(db, device_code, contact_id) === "paused"
    || (!allowTentative && oldCustomerPolicy(db, device_code, contact_id) === "allowed"))) reason = "老客户仅可人工选择复聊";
  else if (["checked_in","registered"].includes(row.recruit_status) || (!includeConfirmed && (row.recruit_status === "invited" || db.prepare(`SELECT 1 FROM agent_archive WHERE interview_confirmed=1 AND
    ((dify_device_code=? AND dify_conversation_row_id=? AND dify_account_id=?) OR (dify_device_code='' AND session_key=?)) LIMIT 1`)
    .get(device_code,id,account_id,contact_id)))) reason = "候选人已报名";
  else if (!latest || !Number.isFinite(stamp(latest.created_at))) reason = "缺少真实来信记录";
  else if (!recontactDeviceStatus(db,device_code,now).enabled) reason = "此账号的复聊未启用";
  else if (source === "auto" && accountPaused(db,device_code)) reason = "账号 AI 已暂停";
  else if (days > 0 && !(now - stamp(last_contact_at) >= days * DAY)) reason = "最近联系时间未达到筛选条件";
  else if (localState === "paused" || localState === "held") reason = LOCAL_REPLY_HELD;
  else if (local?.state === "unknown" && !(includeConfirmed && allowTentative && provider === "agent" &&
    answeredAfterUnknown(db,device_code,customer_id,contact_id,position_id,latest.id,local.message_id))) reason = LOCAL_REPLY_HELD;
  else if (localState === "sending" || localState === "waiting") reason = WAITING_ON_REPLY;
  return {id:conversationId,customer_id,nickname,position_id,device_code,tenant_id,account_id,contact_id:contact_id ?? "",
    provider,mode_generation,baseline_inbound_id:latest?.id ?? 0,inbound_at:latest ? stamp(latest.created_at) : 0,last_contact_at,reason,
    intent, intent_evidence: String(optOut ? (optOut.device_code === device_code ? optOut.content : "") : (low ? latestText : "")).slice(0, 160)};
}

function activeJob(db: DatabaseSync, target: RecontactTarget, own = 0): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM recontact_jobs WHERE tenant_id=? AND account_id=? AND contact_id=?
    AND id<>? AND status IN ('scheduled','sending','unknown','paused')`).get(target.tenant_id,target.account_id,target.contact_id,own));
}

function lastConfirmedInterviewRound(db: DatabaseSync, cycleId: string): number {
  const row = db.prepare(`SELECT MAX(s.followup_round) AS round FROM recontact_steps s
    JOIN recontact_jobs j ON j.id=s.job_id WHERE j.cycle_id=? AND s.status='sent'`).get(cycleId);
  return Number(row?.round ?? 0);
}

function legacyWait(db: DatabaseSync, target: RecontactTarget, includeCompleted = true): boolean {
  if (target.provider !== "agent") return false;
  const row = db.prepare("SELECT phase,node_key,snapshot_json,last_inbound_at,followup_round FROM agent_conversation_state WHERE device_code=? AND session_key=?")
    .get(target.device_code,target.contact_id) as {phase:string;node_key:string;snapshot_json:string;last_inbound_at:number;followup_round:number} | undefined;
  if (!row) return false;
  if (includeCompleted && row.followup_round > 0 && row.last_inbound_at >= Math.floor(target.inbound_at/1000)) return true;
  if (row.phase === "running" || row.phase === "held") return true;
  if (!["awaiting","followup_due"].includes(row.phase)) return false;
  const snapshot = parseDeviceData(row.snapshot_json);
  if (!Array.isArray(snapshot.edges)) return true;
  return snapshot.edges.some(edge => edge?.trigger === "timeout" && edge.from_key === row.node_key);
}

export function recontactFlowStage(db:DatabaseSync,positionId:number,parts:unknown[]):RecontactStage|undefined {
  const bodies=parts.flatMap(item=>item && typeof item==="object" && "body" in item && typeof item.body==="string" ? [item.body] : []);
  return classifyStage(db,positionId,bodies,"",true) ?? twoRoundLocationStage(db,positionId,bodies);
}

export function recontactTargets(db: DatabaseSync, scope: UserScope, filters: {positionId?:number;deviceCode?:string;days?:number;intent?:RecontactIntent}) {
  const tenant = recontactTenant(db,scope);
  const now = Date.now();
  const positions = new Set(recontactPositions(db,scope).map(p => p.id));
  const rows = db.prepare(`SELECT id,device_code FROM agent_conversations WHERE tenant_id=? AND (?='' OR device_code=?)
    ORDER BY julianday(last_msg_at) DESC,id DESC`).all(tenant,filters.deviceCode ?? "",filters.deviceCode ?? "") as Array<{id:number;device_code:string}>;
  const items: RecontactTarget[] = [];
  for (const row of rows) {
    if (!canAccessDevice(scope,row.device_code)) continue;
    const target = recontactTarget(db,row.id,filters.days ?? 3,now,"batch");
    if (!target || (filters.intent && filters.intent !== target.intent) || !positions.has(target.position_id) || (filters.positionId && filters.positionId !== target.position_id) ||
        !target.last_contact_at || (filters.days && now - stamp(target.last_contact_at) < filters.days * DAY)) continue;
    if (!target.reason) target.reason = recontactPendingReason(db,target);
    items.push(target);
    if (items.length >= 250) break;
  }
  return items;
}

export function recontactPendingReason(db:DatabaseSync,target:RecontactTarget) {
  return activeJob(db,target) || legacyWait(db,target,false) ? "该会话已有跟进任务" : "";
}

function enqueueJob(db: DatabaseSync, target: RecontactTarget, parts: RecontactPart[], origin: string,
  source: Job["source"], stage: Job["stage"], due: number, now: number, second?: RecontactRound,
  schedule?: InterviewSchedule, cycleId?: string, anchor?:number, windowStart=SEND_START, windowEnd=SEND_END): number | undefined {
  const steps:Array<ResolvedPart & {round:number;followup_round:number|null;due_at:number|null}> = schedule
    ? remainingInterviewRounds(db, schedule, cycleId!, anchor!, windowStart, windowEnd).map(item => ({ kind:"text" as const, value:item.text, content:item.text, payload:item.text,
      delay_ms:Math.max(0,item.due_at-due), round:1, followup_round:item.round, due_at:item.due_at }))
    : resolveRecontactParts(db,target.position_id,parts).map(part => ({...part, round: 1, followup_round:null, due_at:null}));
  if (second) {
    steps.push(...resolveRecontactParts(db,target.position_id,second.parts).map((part,index) => ({
      ...part, round: 2, followup_round:null, due_at:null, delay_ms: index === 0 ? second.wait_minutes * 60_000 : part.delay_ms,
    })));
  }
  if (!steps.length || activeJob(db,target)) return;
  db.exec("SAVEPOINT recontact_job");
  try {
    const result = db.prepare(`INSERT OR IGNORE INTO recontact_jobs
     (tenant_id,position_id,conversation_id,customer_id,device_code,account_id,contact_id,provider,mode_generation,
      source,stage,origin_key,baseline_inbound_id,due_at,created_at,schedule_json,cycle_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(target.tenant_id,target.position_id,target.id,target.customer_id,target.device_code,target.account_id,target.contact_id,
        target.provider,target.mode_generation,source,stage,origin,target.baseline_inbound_id,due,now,
        schedule?JSON.stringify({...schedule,window_start:windowStart,window_end:windowEnd}):null,cycleId??null);
    const id = Number(result.lastInsertRowid);
    if (result.changes) {
      const insert = db.prepare("INSERT INTO recontact_steps(job_id,seq,kind,content,value,payload,delay_ms,due_at,round,followup_round) VALUES (?,?,?,?,?,?,?,?,?,?)");
      for (const [i,step] of steps.entries()) {
        insert.run(id,i+1,step.kind,step.content,step.value,step.payload,step.delay_ms,step.due_at ?? (i === 0 ? due : null),step.round,step.followup_round ?? null);
      }
    }
    db.exec("RELEASE recontact_job");
    return result.changes ? id : undefined;
  } catch (error) {
    db.exec("ROLLBACK TO recontact_job; RELEASE recontact_job");
    throw error;
  }
}

function remainingInterviewRounds(db: DatabaseSync, schedule: InterviewSchedule, cycleId: string, anchor: number, start: number, end: number) {
  const lastRound = lastConfirmedInterviewRound(db, cycleId);
  return interviewRoundTimes(schedule, anchor, start, end).filter(item => item.round > lastRound);
}

export function queueRecontactBatch(db: DatabaseSync, target: RecontactTarget, parts: RecontactPart[], requestKey: string,
  expectedInboundId: number, now = Date.now()): number | undefined {
  const fresh = recontactTarget(db,target.id,0,now,"batch");
  if (!fresh || fresh.reason || fresh.baseline_inbound_id !== expectedInboundId || fresh.last_contact_at !== target.last_contact_at
    || fresh.account_id !== target.account_id || fresh.contact_id !== target.contact_id || fresh.tenant_id !== target.tenant_id
    || fresh.position_id !== target.position_id || fresh.provider !== target.provider || fresh.mode_generation !== target.mode_generation
    || legacyWait(db,fresh,false)) return;
  return enqueueJob(db,fresh,parts,"batch:"+requestKey,"batch","",now,now);
}

function jobSteps(db: DatabaseSync,id:number): Step[] {
  return db.prepare("SELECT * FROM recontact_steps WHERE job_id=? ORDER BY seq").all(id) as unknown as Step[];
}

function getJob(db: DatabaseSync,id:number): Job | undefined {
  return db.prepare("SELECT * FROM recontact_jobs WHERE id=?").get(id) as Job | undefined;
}

type Rule = {enabled:number; enabled_at:number; wait_minutes:number; start_minute:number; end_minute:number; parts_json:string; second_round_json:string|null; schedule_json:string|null};
const ruleOf = (db: DatabaseSync,pid:number,stage:string) =>
  db.prepare("SELECT enabled,enabled_at,wait_minutes,start_minute,end_minute,parts_json,second_round_json,schedule_json FROM recontact_rules WHERE position_id=? AND stage=?").get(pid,stage) as Rule | undefined;

function automaticRule(db: DatabaseSync, position: number, stage: string, device: string): Rule | undefined {
  if (stage !== "recruitment_opening") return ruleOf(db,position,stage);
  const rule = liveOpeningRecontact(db,position,device);
  return rule && { enabled:1, enabled_at:rule.enabled_at, wait_minutes:rule.wait_minutes,
    start_minute:SEND_START, end_minute:SEND_END, second_round_json:null, schedule_json:null,
    parts_json: JSON.stringify([{kind:"text",value:rule.message,delay_ms:0}]) };
}

const comparable = (text: string) => text.normalize("NFKC").replace(/[\s，,。；;：:]/gu, "");

function recruitmentDetails(db: DatabaseSync, positionId: number) {
  const row = db.prepare("SELECT position_name,data_json FROM service_positions WHERE id=? AND status='enabled'").get(positionId);
  const position = normalizePositionFacts(parseDeviceData(row?.data_json));
  const values = (entries: unknown[], minimum: number) => entries.flatMap(value =>
    typeof value === "string" && comparable(value).length >= minimum ? [comparable(value)] : []);
  const addresses = values([position.work_address, position.place, position.interview_address,
    ...normalizeInterviewPoints(position.interview_points).map(point => point.address)], 3);
  const titles = values([row?.position_name,position.job_title],2);
  const jobFacts = [...titles,...values([position.wage_text,position.hours_text,
    position.job_description, position.job_content], 3)];
  return { addresses, jobFacts };
}

function includesRecruitmentFact(body: string, facts: string[]): boolean {
  const value = comparable(body);
  return facts.some(fact => value.includes(fact));
}

/** Only recorded, sent messages for this account's conversation can start a two-round sequence. */
function recruitmentDeliveredAt(db: DatabaseSync, target: RecontactTarget, receipt: number, now: number): number | undefined {
  const {addresses,jobFacts} = recruitmentDetails(db,target.position_id);
  if (!addresses.length || !jobFacts.length) return;
  const rows = db.prepare(`SELECT content,created_at FROM agent_messages
    WHERE tenant_id=? AND device_code=? AND customer_id=? AND direction='outbound' AND status='sent'
      AND julianday(created_at) BETWEEN julianday(?) AND julianday(?)
    ORDER BY julianday(created_at) DESC,id DESC LIMIT 100`)
    .all(target.tenant_id,target.device_code,target.customer_id,new Date(target.inbound_at-DAY).toISOString(),
      new Date(Math.min(now,receipt+OUTBOUND_PROOF_GRACE_MS)).toISOString());
  const address = rows.find(row => stamp(String(row.created_at)) >= target.inbound_at
    && includesRecruitmentFact(String(row.content),addresses));
  const job = rows.find(row => {
    let body = comparable(String(row.content));
    for (const address of addresses) body = body.replaceAll(address,"");
    return jobFacts.some(fact => body.includes(fact));
  });
  if (!address || !job) return;
  const latest = Math.max(stamp(String(address.created_at)),stamp(String(job.created_at)));
  if (latest < target.inbound_at || latest < receipt - ANCHOR_RECOVERY_MS) return;
  return Math.max(latest,receipt);
}

export function twoRoundLocationStage(db: DatabaseSync, positionId: number, bodies: string[]): RecontactStage | undefined {
  const rule = ruleOf(db,positionId,"work_location");
  if (!rule?.enabled || !rule.second_round_json) return;
  const {addresses} = recruitmentDetails(db,positionId);
  if (bodies.some(body => includesRecruitmentFact(body,addresses))) return "work_location";
}

/** Use the selected work address or an ordered location card as proof, regardless of the model label. */
export function singleRoundWorkLocationStage(db: DatabaseSync, positionId: number,
  address: string, bodies: string[], orderedCard: boolean): RecontactStage | undefined {
  const rule = ruleOf(db,positionId,"work_location");
  if (!rule?.enabled || rule.second_round_json) return;
  const fact = comparable(address);
  if (orderedCard || (fact.length >= 2 && bodies.some(body => includesRecruitmentFact(body,[fact])))) return "work_location";
}

function classifyStage(db:DatabaseSync,positionId:number,bodies:string[],question:string,canvas=false):RecontactStage|undefined {
  const position = db.prepare("SELECT data_json FROM service_positions WHERE id=? AND status='enabled'").get(positionId);
  const work = String(parseDeviceData(position?.data_json).work_address ?? "").trim();
  const format = (value:string) => value.normalize("NFKC").replace(/[\s，,。；;：:]/gu,"").trim();
  const asksWork = /在哪(?:里|儿)?上班|上班(?:地点|地址|在哪)|工作(?:地点|地址|在哪)|在哪(?:里|儿)?工作|哪个站上班/u;
  const invite = interviewInvitationQuestion;
  if (work.length>=2 && (canvas || asksWork.test(question)) && bodies.some(msg=>format(msg).includes(format(work)))
    && ruleOf(db,positionId,"work_location")?.enabled) return "work_location";
  if (bodies.some(msg=>invite.test(msg) && !/不方便|不想|不愿意|不用面试|无需面试|不能面试|已登记|面试已确认/u.test(msg))
    && ruleOf(db,positionId,"interview_invite")?.enabled) return "interview_invite";
}

type RecontactAnchorContext = {
  traceId: string;
  deviceCode: string;
  sessionKey: string;
  positionId: number;
  turnId?: string;
  question?: string;
};

// A timing objection ends this invitation only. It must not mark the candidate as declined.
function objectsToInterviewTime(text: string): boolean {
  const normalized = text.normalize("NFKC").replace(/\s+/gu, "");
  return /(?:周[一二三四五六日天]|星期[一二三四五六日天]|今天|明天|后天|这(?:个)?时间|面试时间|\d{1,2}[号日])(?:去|来|面试|去面试|来面试)?(?:也|就|要等)?(?:太久|太晚|太迟|不行|来不了|没空|没时间|不方便|等不了)/u.test(normalized)
    || /(?:等不了|等不到|等不及)(?:那么久|这么久|周[一二三四五六日天]|星期[一二三四五六日天]|明天|后天|下周|了|[。!?,]|$)/u.test(normalized)
    || /^(?:这也|时间|要等)?太久了?[。!?,]*$/u.test(normalized);
}

function interviewDecided(text:string):boolean {
  const normalized=text.normalize("NFKC").trim();
  if (objectsToInterviewTime(text)) return true;
  // The shared consent classifier treats any mention of “考虑” as tentative.
  // An explicit refusal in that sentence must still stop this optional timer.
  if (lowIntent.test(normalized) && !/^(?:我)?(?:再考虑一下|再想想)[。!\s]*$/u.test(normalized)) return true;
  if (/不考虑了|暂时不考虑|不感兴趣|没兴趣|不接受|接受不了|不想(?:去|来|参加|面试)|(?:不去|不来|去不了|来不了|不面试|不参加面试)了/u.test(normalized)) return true;
  if (/不去面试|不来面试|不参加面试|拒绝面试|取消面试/u.test(normalized)) return true;
  if (!/[?？]|是否|能否|可以吗/u.test(normalized) && /(?:接受|同意|答应)(?:了)?(?:这次|这个|本次)?面试(?:邀请|邀约|安排)?/u.test(normalized)) return true;
  const signal=appointmentConsentSignal(text);
  return signal==="accept" || signal==="decline" || noContactPhrases.some(p=>text.includes(p))
    || (lowIntent.test(text) && signal!=="tentative");
}

function interviewResolved(db:DatabaseSync,device:string,contact:string,text:string,inboundAt?:string):boolean {
  if (interviewDecided(text)) return true;
  if (appointmentConsentSignal(text)!=="ack") return false;
  const last=db.prepare(`SELECT m.content FROM agent_messages m JOIN bridge_contacts c
    ON c.device_code=m.device_code AND c.customer_id=m.customer_id AND c.tenant_id=m.tenant_id
    WHERE c.device_code=? AND c.contact_id=? AND m.direction='outbound' AND m.status='sent'
    AND (? IS NULL OR julianday(m.created_at)<=julianday(?))
    ORDER BY julianday(m.created_at) DESC, m.id DESC LIMIT 1`).get(device,contact,inboundAt??null,inboundAt??null);
  const prompt=String(last?.content??"");
  return interviewInvitationQuestion.test(prompt) || isAppointmentConfirmationPrompt(prompt);
}

type InterviewCycle = {id:string;state:string;created_at:number;max_sends:number;attempts:number;last_sent_at:number|null;first_inbound_source:string;device_code:string;provider:Provider;mode_generation:string};
function latestCycle(db:DatabaseSync,device:string,contact:string,position:number):InterviewCycle|undefined {
  return db.prepare(`SELECT c.* FROM recontact_interview_cycles c JOIN bridge_devices b
    ON b.account_id=c.account_id AND b.tenant_id=c.tenant_id WHERE b.device_code=? AND c.contact_id=? AND c.position_id=?
    ORDER BY c.created_at DESC,c.rowid DESC LIMIT 1`).get(device,contact,position) as InterviewCycle|undefined;
}

function cycleCanContinueAfterReceipt(db: DatabaseSync, cycle: InterviewCycle): boolean {
  if (cycle.attempts < cycle.max_sends) return true;
  // A reserved attempt may be returned by a definite pre-send veto.
  return Boolean(db.prepare(`SELECT 1 FROM recontact_jobs j
    JOIN recontact_steps s ON s.job_id=j.id
    JOIN bridge_commands b ON b.id=s.command_id
    WHERE j.cycle_id=? AND j.status IN ('sending','unknown')
      AND s.status IN ('queued','unknown') AND b.status IN ('queued','claimed','unknown')
    LIMIT 1`).get(cycle.id));
}

/** Only continue an already delivered invitation; an ordinary answer cannot create a new cycle. */
export function pendingInterviewStage(db:DatabaseSync,device:string,contact:string,position:number,question:string):RecontactStage|undefined {
  const rule=ruleOf(db,position,"interview_invite"), cycle=latestCycle(db,device,contact,position);
  if (!rule?.enabled || !rule.schedule_json || !cycle || cycle.state!=="pending"
    || cycle.created_at<rule.enabled_at || Date.now()-cycle.created_at>INTERVIEW_CYCLE_MS || interviewResolved(db,device,contact,question)
    || !cycleCanContinueAfterReceipt(db,cycle)) return;
  return db.prepare("SELECT 1 FROM recontact_anchors WHERE cycle_id=? AND delivered_at IS NOT NULL LIMIT 1").get(cycle.id)
    ? "interview_invite" : undefined;
}

export function newInterviewStage(db:DatabaseSync,position:number,bodies:string[],question:string):RecontactStage|undefined {
  const rule=ruleOf(db,position,"interview_invite");
  if (!rule?.enabled || !rule.schedule_json || interviewDecided(question)) return;
  return classifyStage(db,position,bodies,"")==="interview_invite"?"interview_invite":undefined;
}

export function noteInterviewInbound(db:DatabaseSync,device:string,contact:string,question:string,inboundSource?:string) {
  let inboundAt: string | undefined;
  if (inboundSource) {
    const target = db.prepare("SELECT customer_id,tenant_id FROM bridge_contacts WHERE device_code=? AND contact_id=?").get(device,contact);
    if (!target) return;
    const newest = latestRecontactInbound(db,device,Number(target.customer_id),Number(target.tenant_id));
    if (newest?.source_event_id !== inboundSource) return;
    inboundAt = newest.created_at;
  }
  if (!interviewResolved(db,device,contact,question,inboundAt)) return;
  db.prepare(`UPDATE recontact_interview_cycles SET state='closed' WHERE state='pending' AND contact_id=?
    AND (tenant_id,account_id) IN (SELECT tenant_id,account_id FROM bridge_devices WHERE device_code=?)`).run(contact,device);
}

export function pauseAutomaticRecontacts(db:DatabaseSync,device:string) {
  db.prepare("UPDATE recontact_anchors SET consumed=1 WHERE device_code=?").run(device);
  db.prepare("UPDATE recontact_interview_cycles SET state='closed' WHERE device_code=? AND state='pending'").run(device);
  cancelInvalidRecontacts(db,{device});
}

export type RecontactReplyBinding = { accountId: string; modeGeneration: string };

type RecontactAnchorInput = RecontactAnchorContext & (
  | { provider: "agent"; stage: RecontactStage; binding: RecontactReplyBinding }
  | { provider: "dify"; stage: RecontactStage }
);

export function markDifyRecontactAnchor(db: DatabaseSync, input: RecontactAnchorContext & {
  question: string; messages: unknown[];
}): boolean {
  const messages = input.messages.flatMap(item => {
    if (typeof item === "string") return [item];
    if (item && typeof item === "object" && "type" in item && item.type === "text" &&
        "content" in item && typeof item.content === "string") return [item.content];
    return [];
  });
  const stage = pendingInterviewStage(db,input.deviceCode,input.sessionKey,input.positionId,input.question)
    ?? newInterviewStage(db,input.positionId,messages,input.question)
    ?? classifyStage(db,input.positionId,messages,input.question) ?? twoRoundLocationStage(db,input.positionId,messages);
  return stage ? markRecontactAnchor(db, { ...input, provider: "dify", stage }) : false;
}

export function markRecontactAnchor(db: DatabaseSync, input: RecontactAnchorInput): boolean {
  if (!input.traceId || !input.deviceCode || !input.sessionKey || !input.turnId || !/^\d{1,24}$/.test(input.turnId)) return false;
  if (!ruleOf(db,input.positionId,input.stage)?.enabled) return false;
  if (accountPaused(db,input.deviceCode)) return false;
  if (db.prepare("SELECT 1 FROM recontact_anchors WHERE trace_id=?").get(input.traceId)) return true;
  const device=db.prepare("SELECT account_id FROM bridge_devices WHERE device_code=?").get(input.deviceCode) as {account_id:string} | undefined;
  if (!device || !isDirectRecipient(device.account_id,input.sessionKey) || !recontactDeviceStatus(db,input.deviceCode).enabled) return false;
  const generation=replyModeRow(db,input.deviceCode)?.generation ?? "";
  if (input.provider === "agent" && (input.binding.accountId !== device.account_id
    || input.binding.modeGeneration !== generation)) return false;
  const inboundSource=inboundEventSource(input.deviceCode,input.sessionKey,input.turnId);
  const rule=ruleOf(db,input.positionId,input.stage);
  let cycleId:string|undefined;
  if (input.stage === "interview_invite" && rule?.schedule_json) {
    const contact=db.prepare("SELECT customer_id,tenant_id FROM bridge_contacts WHERE device_code=? AND contact_id=?")
      .get(input.deviceCode,input.sessionKey) as {customer_id:number;tenant_id:number}|undefined;
    if (contact) {
      const synced=latestRecontactInbound(db,input.deviceCode,contact.customer_id,contact.tenant_id);
      if (synced?.source_event_id !== inboundSource
        && db.prepare("SELECT 1 FROM agent_messages WHERE source_event_id=? AND direction='inbound'").get(inboundSource)) return false;
      const turn=synced?.source_event_id === inboundSource ? synced : undefined;
      const question=input.question ?? turn?.content ?? "";
      if (interviewResolved(db,input.deviceCode,input.sessionKey,question,turn?.created_at)) {
        noteInterviewInbound(db,input.deviceCode,input.sessionKey,question,inboundSource);
        return false;
      }
      const prior=latestCycle(db,input.deviceCode,input.sessionKey,input.positionId);
      let active=prior?.state==="pending" && prior.created_at>=rule.enabled_at && Date.now()-prior.created_at<=INTERVIEW_CYCLE_MS
        && prior.device_code===input.deviceCode && prior.provider===input.provider && prior.mode_generation===generation ? prior:undefined;
      if (active && !cycleCanContinueAfterReceipt(db,active)) {
        if (!renewedInterest.test(question) || active.first_inbound_source===inboundSource) return false;
        db.prepare("UPDATE recontact_interview_cycles SET state='closed' WHERE id=?").run(active.id);
        active=undefined;
      }
      if (prior && !active && (!renewedInterest.test(question) || prior.first_inbound_source===inboundSource)) return false;
      cycleId=active?.id ?? randomUUID();
      if (!active) {
        const schedule=parseInterviewSchedule(JSON.parse(rule.schedule_json));
        db.prepare(`INSERT INTO recontact_interview_cycles(id,tenant_id,account_id,contact_id,position_id,device_code,provider,mode_generation,state,created_at,max_sends,first_inbound_source) VALUES (?,?,?,?,?,?,?,?,'pending',?,?,?)`)
          .run(cycleId,contact.tenant_id,device.account_id,input.sessionKey,input.positionId,input.deviceCode,input.provider,generation,Date.now(),schedule.rounds.filter(r=>r.enabled).length,inboundSource);
      }
    }
  }
  db.prepare(`INSERT OR IGNORE INTO recontact_anchors(trace_id,device_code,contact_id,account_id,position_id,mode_generation,provider,inbound_source,stage,created_at,cycle_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(input.traceId,input.deviceCode,input.sessionKey,device.account_id,input.positionId,generation,input.provider,inboundSource,input.stage,Date.now(),cycleId??null);
  return true;
}

const inboundEventSource = (device:string,contact:string,messageId:string) =>
  "bridge-inbound:"+createHash("sha256").update(JSON.stringify([device,contact+":"+messageId])).digest("hex");

export function noteOpeningRecontact(db: DatabaseSync, device: string, position: number, account: string,
  generation: string, version: string, evidence: Record<string, unknown>[], now=Date.now()) {
  const rule = liveOpeningRecontact(db,position,device);
  const current = replyModeRow(db,device);
  if (!rule || rule.account_id!==account || rule.opening_version!==version || (current?.generation ?? "")!==generation
    || replyModePending(db,device)) return;
  const enabledAt = Math.max(rule.enabled_at, Number(deviceAccount(db,device)?.enabled_at ?? now), now-ANCHOR_RECOVERY_MS);
  for (const row of evidence) {
    const {session_key: contact, inbound_id: turn, started_at: started, delivered_at: delivered, card_id: card} = row;
    if (typeof contact!=="string" || contact.length>120 || !isDirectRecipient(account,contact)
      || typeof turn!=="string" || !/^\d{1,24}$/.test(turn) || typeof started!=="number"
      || !Number.isSafeInteger(started) || started<enabledAt || started>now+5000
      || row.card_seq!==rule.cardSeq) continue;
    if (delivered!==null && (typeof delivered!=="number" || !Number.isSafeInteger(delivered)
      || delivered<started || delivered>now+5000 || typeof card!=="string" || !/^\d{1,24}$/.test(card))) continue;
    const inboundSource = inboundEventSource(device,contact,turn);
    const traceId = "opening:"+createHash("sha256").update(JSON.stringify([device,contact,turn,version,rule.enabled_at])).digest("hex");
    db.prepare(`INSERT INTO recontact_anchors(trace_id,device_code,contact_id,account_id,position_id,
      mode_generation,provider,inbound_source,stage,created_at,delivered_at)
      VALUES (?,?,?,?,?,?,'agent',?,'recruitment_opening',?,?)
      ON CONFLICT(trace_id) DO UPDATE SET delivered_at=excluded.delivered_at,consumed=0
      WHERE (recontact_anchors.delivered_at IS NULL AND recontact_anchors.consumed=0)
      OR (recontact_anchors.consumed=1 AND recontact_anchors.delivered_at=excluded.delivered_at
        AND recontact_anchors.mode_generation=excluded.mode_generation
        AND recontact_anchors.account_id=excluded.account_id
        AND recontact_anchors.position_id=excluded.position_id
        AND NOT EXISTS (SELECT 1 FROM recontact_jobs j
          JOIN agent_messages m ON m.id=j.baseline_inbound_id
          WHERE j.device_code=excluded.device_code AND j.contact_id=excluded.contact_id
            AND m.source_event_id=excluded.inbound_source)
        AND NOT EXISTS (SELECT 1 FROM recontact_anchors other
          WHERE other.device_code=excluded.device_code AND other.inbound_source=excluded.inbound_source
            AND other.trace_id<>excluded.trace_id))`)
      .run(traceId,device,contact,account,position,generation,inboundSource,Math.min(started,now),
        typeof delivered==="number" ? Math.min(delivered,now) : null);
  }
}

function saveCanvasAnchors(db:DatabaseSync,device:string,now:number) {
  const bound=deviceAccount(db,device);
  if (!bound?.account_id || bound.account_id!==bound.enabled_account || bound.enabled_at===null) return;
  const account=bound.account_id;
  const generation=replyModeRow(db,device)?.generation ?? "";
  const rows=db.prepare(`SELECT s.session_key,s.position_id,s.await_since,s.snapshot_json,s.node_key,s.recontact_inbound_id,s.step_index,
      ('canvas:'||json_array(s.device_code,s.session_key,s.recontact_inbound_id,s.node_key)) AS trace_id
    FROM agent_conversation_state s WHERE s.device_code=? AND s.phase IN ('awaiting','followup_due') AND s.followup_round=0
      AND s.recontact_inbound_id<>'' AND s.await_since IS NOT NULL AND julianday(s.await_since)>=julianday(?)
      AND EXISTS (SELECT 1 FROM json_each(s.snapshot_json,'$.nodes') n
        WHERE n.type='object' AND json_extract(n.value,'$.node_key')=s.node_key
        AND json_extract(n.value,'$.recontact_stage') IN ('work_location','interview_invite'))
      AND NOT EXISTS (SELECT 1 FROM recontact_anchors a
       WHERE a.trace_id=('canvas:'||json_array(s.device_code,s.session_key,s.recontact_inbound_id,s.node_key)))
      AND EXISTS (SELECT 1 FROM recontact_rules WHERE position_id=s.position_id AND enabled=1)
    ORDER BY s.await_since LIMIT 60`).all(device,new Date(Math.max(now-ANCHOR_RECOVERY_MS,bound.enabled_at)).toISOString()) as
    Array<{session_key:string;position_id:number;await_since:string;snapshot_json:string;node_key:string;recontact_inbound_id:string;step_index:number;trace_id:string}>;
  const insert=db.prepare(`INSERT OR IGNORE INTO recontact_anchors
    (trace_id,device_code,contact_id,account_id,position_id,mode_generation,provider,inbound_source,stage,created_at,delivered_at)
    VALUES (?,?,?,?,?,?,'agent',?,?,?,?)`);
  for (const row of rows) {
    const snapshot=parseDeviceData(row.snapshot_json);
    if (!Array.isArray(snapshot.nodes) || (snapshot.reply_mode_id ?? "")!==generation || !isDirectRecipient(account,row.session_key)) continue;
    const node=snapshot.nodes.find(n => n?.node_key===row.node_key);
    const stage=node?.recontact_stage;
    if ((stage!=="work_location" && stage!=="interview_invite") || !node.await_reply || !Array.isArray(node.parts)
      || !node.parts.length || row.step_index!==node.parts.length) continue;
    const delivered=stamp(row.await_since);
    if (!Number.isFinite(delivered) || delivered>now+5000) continue;
    const rule=ruleOf(db,row.position_id,stage);
    if (!rule?.enabled || delivered<rule.enabled_at) continue;
    if (rule.schedule_json && stage==="interview_invite") {
      if (markRecontactAnchor(db,{traceId:row.trace_id,deviceCode:device,sessionKey:row.session_key,positionId:row.position_id,
        provider:"agent",stage,turnId:row.recontact_inbound_id,binding:{accountId:account,modeGeneration:generation}}))
        db.prepare("UPDATE recontact_anchors SET delivered_at=?,created_at=? WHERE trace_id=?").run(delivered,delivered,row.trace_id);
      continue;
    }
    insert.run(row.trace_id,device,row.session_key,account,row.position_id,generation,
      inboundEventSource(device,row.session_key,row.recontact_inbound_id),stage,Math.min(delivered,now),Math.min(delivered,now));
  }
}

export function finishRecontactAnchor(db:DatabaseSync,traceId:string,deviceCode:string,sessionKey:string,now=Date.now()) {
  db.prepare(`UPDATE recontact_anchors SET delivered_at=? WHERE trace_id=? AND device_code=? AND contact_id=?
    AND delivered_at IS NULL AND created_at>=?`).run(now,traceId,deviceCode,sessionKey,now-ANCHOR_RECOVERY_MS);
  prepareRecontactAnchors(db,deviceCode,now);
}

function prepareRecontactAnchors(db:DatabaseSync,device:string,now:number) {
  const anchors=db.prepare(`SELECT a.*,m.id AS inbound_id,m.wecom_inbound_id,m.content AS question,m.created_at AS inbound_at,c.id AS conversation_id FROM recontact_anchors a
    JOIN agent_messages m ON m.source_event_id=a.inbound_source AND m.direction='inbound' AND m.device_code=a.device_code
    JOIN agent_conversations c ON c.device_code=m.device_code AND c.customer_id=m.customer_id AND c.external_conversation_id=a.contact_id
    WHERE a.device_code=? AND a.consumed=0 AND a.delivered_at>=? AND a.retry_at<=?
    ORDER BY (a.stage='recruitment_opening'),a.retry_at,a.delivered_at,a.trace_id LIMIT 30`)
    .all(device,now-ANCHOR_RECOVERY_MS,now) as Array<{trace_id:string;conversation_id:number;account_id:string;position_id:number;mode_generation:string;
    provider:Provider;inbound_id:number;inbound_source:string;contact_id:string;wecom_inbound_id:string|null;question:string;inbound_at:string;
    stage:RecontactStage|"recruitment_opening";created_at:number;delivered_at:number;cycle_id:string|null}>;
  const defer = db.prepare("UPDATE recontact_anchors SET retry_at=? WHERE trace_id=? AND consumed=0");
  for (const a of anchors) {
    const target=recontactTarget(db,a.conversation_id,0,now,"auto",Boolean(a.cycle_id));
    const sameContext = target && target.account_id===a.account_id && target.provider===a.provider
      && target.position_id===a.position_id && target.mode_generation===a.mode_generation && target.baseline_inbound_id===a.inbound_id;
    if (sameContext && (target.reason === WAITING_ON_REPLY || (!target.reason && legacyWait(db,target)))) {
      defer.run(now + 20_000,a.trace_id);
      continue;
    }
    const valid = sameContext && !target.reason
      && (a.stage!=="recruitment_opening" || stamp(a.inbound_at)<=a.created_at+999);
    if (valid && a.stage==="recruitment_opening" && db.prepare(`SELECT 1 FROM recontact_anchors
      WHERE device_code=? AND inbound_source=? AND position_id=? AND account_id=? AND mode_generation=?
      AND stage='interview_invite' AND consumed=0 AND created_at>=?`).get(device,a.inbound_source,a.position_id,a.account_id,a.mode_generation,now-ANCHOR_RECOVERY_MS)) {
      defer.run(now+RECHECK_DELAY_MS,a.trace_id);
      continue;
    }
    const rule = valid ? automaticRule(db,target.position_id,a.stage,device) : undefined;
    if (valid && a.stage==="recruitment_opening" && rule && a.created_at>=rule.enabled_at) {
      const opening = liveOpeningRecontact(db,target.position_id,device);
      if (opening && classifyStage(db,target.position_id,[opening.openingText],"")==="interview_invite") {
        // Resolve priority after the exact inbound is synced. A second anchor keeps the interview plan's normal lifecycle.
        const inviteTrace = a.trace_id+":interview";
        const turnId = a.wecom_inbound_id;
        if (!interviewDecided(a.question) && turnId && markRecontactAnchor(db,{traceId:inviteTrace,deviceCode:device,
          sessionKey:a.contact_id,positionId:a.position_id,provider:"agent",stage:"interview_invite",
          turnId,question:a.question,binding:{accountId:a.account_id,modeGeneration:a.mode_generation}}))
          db.prepare("UPDATE recontact_anchors SET delivered_at=COALESCE(delivered_at,?) WHERE trace_id=?").run(a.delivered_at,inviteTrace);
        db.prepare("UPDATE recontact_anchors SET consumed=1 WHERE trace_id=?").run(a.trace_id);
        continue;
      }
    }
    const second = rule?.second_round_json ? JSON.parse(rule.second_round_json) as RecontactRound : undefined;
    const schedule = valid && rule?.schedule_json ? parseInterviewSchedule(JSON.parse(rule.schedule_json)) : undefined;
    if (schedule && target) {
      const last=db.prepare("SELECT content,created_at,source_event_id FROM agent_messages WHERE id=?").get(target.baseline_inbound_id);
      if (interviewResolved(db,device,target.contact_id,String(last?.content??""),String(last?.created_at??""))) {
        noteInterviewInbound(db,device,target.contact_id,String(last?.content??""),String(last?.source_event_id??"") || undefined);
        db.prepare("UPDATE recontact_anchors SET consumed=1 WHERE trace_id=?").run(a.trace_id);
        continue;
      }
      if (activeJob(db,target)) {
        defer.run(now + RECHECK_DELAY_MS,a.trace_id);
        continue;
      }
    }
    const delivered = valid && rule?.enabled && second ? recruitmentDeliveredAt(db,target,a.delivered_at,now) : a.delivered_at;
    // The client receipt and the transcript arrive independently. Wait for the confirmed address and job details.
    if (delivered === undefined) {
      defer.run(now + 20_000,a.trace_id);
      continue;
    }
    db.exec("SAVEPOINT recontact_anchor");
    try {
      const claimed=db.prepare("UPDATE recontact_anchors SET consumed=1 WHERE trace_id=? AND consumed=0").run(a.trace_id);
      if (claimed.changes && valid) {
        if (rule?.enabled && a.created_at>=rule.enabled_at) {
          let parts:RecontactPart[]=[];
          try {
            parts=parseRecontactParts(db,target.position_id,JSON.parse(rule.parts_json));
            if (second) second.parts = parseRecontactParts(db,target.position_id,second.parts);
          } catch { parts=[]; }
          if (schedule) {
            if (a.cycle_id) {
              const cycle = db.prepare(`SELECT 1 FROM recontact_interview_cycles
                WHERE id=? AND state='pending' AND attempts<max_sends AND created_at>=?`)
                .get(a.cycle_id,now-INTERVIEW_CYCLE_MS);
              if (cycle) {
                const times=remainingInterviewRounds(db,schedule,a.cycle_id,delivered,rule.start_minute,rule.end_minute);
                if (times.length) enqueueJob(db,target,[],"auto:"+a.trace_id,"auto",a.stage,times[0].due_at,now,undefined,schedule,a.cycle_id,delivered,rule.start_minute,rule.end_minute);
              }
            }
          } else if (parts.length) {
            const due=nextWindow(delivered+rule.wait_minutes*60_000,rule.start_minute,rule.end_minute);
            enqueueJob(db,target,parts,"auto:"+a.trace_id,"auto",a.stage,due,now,second);
          }
        }
      }
      db.exec("RELEASE recontact_anchor");
    } catch(error) {
      db.exec("ROLLBACK TO recontact_anchor; RELEASE recontact_anchor");
      throw error;
    }
  }
}

function timing(db:DatabaseSync, job:Job) {
  const rule = job.source === "auto" ? automaticRule(db,job.position_id,job.stage,job.device_code) : undefined;
  const saved=job.schedule_json?JSON.parse(job.schedule_json):undefined;
  return { enabled:job.source === "batch" || rule?.enabled === 1, secondEnabled:Boolean(rule?.second_round_json),
    start:saved?.window_start ?? rule?.start_minute ?? SEND_START, end:saved?.window_end ?? rule?.end_minute ?? SEND_END };
}

function nextWindow(now:number,start:number,end:number):number {
  const midnight = Math.floor((now + ZONE_OFFSET)/DAY)*DAY - ZONE_OFFSET;
  if (now < midnight + start*60_000) return midnight + start*60_000;
  if (now >= midnight + end*60_000) return midnight + DAY + start*60_000;
  return now;
}

function currentReason(db:DatabaseSync,job:Job,now:number): string {
  if (job.stop_reason) return job.stop_reason;
  const reminder=job.stage==='interview_reminder';
  const target = recontactTarget(db,job.conversation_id,0,now,reminder?'auto':job.source,reminder||Boolean(job.schedule_json),reminder);
  if(reminder) {
    const booking=interviewReminderBooking(db,job.device_code,job.account_id,job.contact_id,job.position_id,now);
    const saved=job.reminder_json && JSON.parse(job.reminder_json);
    if(!booking || booking.key!==saved?.key || booking.text!==saved?.text || booking.due!==saved?.due) return '面试预约或提醒设置已变更';
    if(now>=booking.expiry) return '已错过面试前一天提醒时段';
  }
  const schedule = timing(db,job);
  if (!schedule.enabled) return "复聊规则已停用";
  const liveRule=job.source==="auto"?automaticRule(db,job.position_id,job.stage,job.device_code):undefined;
  if (liveRule && liveRule.enabled_at>job.created_at) return "复聊规则已重新启用或切换";
  if (liveRule?.schedule_json && !job.schedule_json) return "面试跟进规则已切换";
  if (job.schedule_json) {
    const rule=ruleOf(db,job.position_id,job.stage);
    const cycle=db.prepare("SELECT state,created_at FROM recontact_interview_cycles WHERE id=?").get(job.cycle_id??"");
    if (!cycle || cycle.state!=="pending" || now-Number(cycle.created_at)>INTERVIEW_CYCLE_MS) return "本次面试跟进已结束";
    if (!rule?.schedule_json || rule.enabled_at>job.created_at) return "面试跟进规则已切换";
    const last=db.prepare("SELECT content,created_at FROM agent_messages WHERE id=?").get(target?.baseline_inbound_id??0);
    if (objectsToInterviewTime(String(last?.content ?? ""))) return "候选人对面试时间有异议";
    if (interviewResolved(db,job.device_code,job.contact_id,String(last?.content??""),String(last?.created_at??""))) return "候选人已明确决定";
  }
  if (job.source==="auto" && !schedule.secondEnabled) {
    const step = db.prepare("SELECT round FROM recontact_steps WHERE job_id=? AND status IN ('pending','queued','unknown','failed') ORDER BY seq LIMIT 1").get(job.id);
    if (step?.round === 2) return "第二轮复聊已停用";
  }
  if (!target || target.account_id !== job.account_id || target.contact_id !== job.contact_id || target.tenant_id !== job.tenant_id
    || target.provider !== job.provider || target.mode_generation !== job.mode_generation || target.position_id !== job.position_id)
    return "账号、岗位或回复模式已切换";
  if (target.reason && target.reason !== WAITING_ON_REPLY) return target.reason;
  if (!reminder && target.baseline_inbound_id !== job.baseline_inbound_id) return "候选人已回复";
  if (target.reason) return target.reason;
  if (job.stage === "recruitment_opening") {
    const anchor = db.prepare(`SELECT delivered_at FROM recontact_anchors
      WHERE trace_id=? AND device_code=? AND account_id=? AND contact_id=? AND stage=?
        AND position_id=? AND mode_generation=?`)
      .get(job.origin_key.slice("auto:".length),job.device_code,job.account_id,job.contact_id,
        job.stage,job.position_id,job.mode_generation);
    if (!anchor?.delivered_at) return "无法核对开场定位卡回执";
    if (stamp(target.last_contact_at) > Number(anchor.delivered_at)) return "开场定位卡后已有新消息";
  }
  if (job.origin_key.startsWith("registration-slot:")) {
    const prompt = pendingRegistrationPrompt(db, target, now);
    if (!prompt || prompt !== jobSteps(db, job.id)[0]?.content) return "报名场次或原会话已变化";
  }
  if (!reminder && legacyWait(db,target,job.source==="auto")) return "原画布仍在跟进该会话";
  return "";
}

function cancelJob(db:DatabaseSync,job:Job,reason:string) {
  closeStoppedCycle(db,job,reason);
  db.prepare("UPDATE recontact_jobs SET status='cancelled',reason=? WHERE id=?").run(reason,job.id);
  const unclaimed = db.prepare("UPDATE bridge_commands SET status='failed',error=? WHERE status='queued' AND id IN (SELECT command_id FROM recontact_steps WHERE job_id=?)")
    .run(reason,job.id);
  if (job.cycle_id && reason==="候选人已回复" && unclaimed.changes)
    db.prepare("UPDATE recontact_interview_cycles SET attempts=MAX(0,attempts-?) WHERE id=?").run(unclaimed.changes,job.cycle_id);
  db.prepare("UPDATE recontact_steps SET status='cancelled',reason=? WHERE job_id=? AND status IN ('pending','queued')").run(reason,job.id);
}

function closeStoppedCycle(db:DatabaseSync,job:Job,reason:string) {
  if (job.cycle_id && reason!=="候选人已回复")
    db.prepare("UPDATE recontact_interview_cycles SET state='closed' WHERE id=?").run(job.cycle_id);
}

export function cancelInvalidRecontacts(db:DatabaseSync,filters:{device?:string;customerId?:number;positionId?:number;stage?:Job['stage']},now=Date.now()) {
  const rows=db.prepare(`SELECT j.* FROM recontact_jobs j WHERE
    j.status IN ('scheduled','sending','unknown','paused')
    AND (?='' OR j.device_code=?) AND (?=0 OR j.customer_id=?)
    AND (?=0 OR j.position_id=?) AND (?='' OR j.stage=?)`)
    .all(filters.device??"",filters.device??"",filters.customerId??0,filters.customerId??0,
      filters.positionId??0,filters.positionId??0,filters.stage??"",filters.stage??"") as unknown as Job[];
  for (const row of rows) {
    let reason:string;
    try { reason=currentReason(db,row,now); }
    catch { reason="复聊数据异常，任务已停止"; }
    if (!reason || reason === WAITING_ON_REPLY) continue;
    closeStoppedCycle(db,row,reason);
    const inFlight=db.prepare(`SELECT 1 FROM recontact_steps s JOIN bridge_commands b ON b.id=s.command_id
      WHERE s.job_id=? AND s.status IN ('queued','unknown') AND b.status IN ('claimed','unknown','succeeded')`).get(row.id);
    if (inFlight) {
      db.prepare("UPDATE recontact_jobs SET stop_reason=?,reason=? WHERE id=?").run(reason,reason,row.id);
      db.prepare("UPDATE recontact_steps SET status='cancelled',reason=? WHERE job_id=? AND status='pending'").run(reason,row.id);
    } else cancelJob(db,row,reason);
  }
}

export function stopPendingSecondRounds(db: DatabaseSync, positionId: number, stage: RecontactStage) {
  // While round one still has work, drop only the later steps. A later re-enable
  // applies to new sequences and cannot revive the cancelled drafts.
  db.prepare(`UPDATE recontact_steps SET status='cancelled',reason='第二轮复聊已停用'
    WHERE round=2 AND status='pending' AND job_id IN (
      SELECT j.id FROM recontact_jobs j WHERE j.position_id=? AND j.stage=? AND j.source='auto'
        AND j.status IN ('scheduled','sending','unknown','failed')
        AND EXISTS (SELECT 1 FROM recontact_steps s WHERE s.job_id=j.id AND s.round=1
          AND s.status IN ('pending','queued','unknown','failed')))`).run(positionId, stage);
  cancelInvalidRecontacts(db,{positionId,stage});
}

function advance(db:DatabaseSync,job:Job,seq:number,now:number) {
  if (job.stop_reason) { cancelJob(db,job,job.stop_reason); return; }
  const next = jobSteps(db,job.id).find(s => s.seq > seq && s.status === "pending");
  if (!next) {
    db.prepare("UPDATE recontact_jobs SET status='sent',reason='' WHERE id=?").run(job.id);
    return;
  }
  let due = job.schedule_json ? next.due_at! : now + next.delay_ms;
  if (next.round === 2) {
    const {start,end} = timing(db,job);
    due = nextWindow(due,start,end);
  }
  db.prepare("UPDATE recontact_steps SET due_at=? WHERE job_id=? AND seq=?").run(due,job.id,next.seq);
  db.prepare("UPDATE recontact_jobs SET status='scheduled',due_at=?,next_check_at=0,reason='' WHERE id=?").run(due,job.id);
}

export function reconcileRecontact(db:DatabaseSync,device?:string,now=Date.now()): void {
  db.prepare("UPDATE bridge_commands SET status='unknown' WHERE kind='recontact' AND status='claimed' AND lease_until<=? AND (?='' OR device_code=?)")
    .run(now,device??"",device??"");
  const rows = db.prepare(`SELECT j.id,s.seq,s.recipient_retries,b.status,b.simulated,b.message_id,b.error,b.receipt_at,j.contact_id
    FROM recontact_jobs j JOIN recontact_steps s ON s.job_id=j.id AND s.status IN ('queued','unknown')
    JOIN bridge_commands b ON b.id=s.command_id
    WHERE (?='' OR j.device_code=?) AND
      ((j.status IN ('sending','unknown') AND b.status IN ('succeeded','failed','unknown'))
        OR (j.status='cancelled' AND s.status='unknown' AND b.status IN ('succeeded','failed')))`)
    .all(device ?? "",device ?? "") as Array<{id:number;seq:number;recipient_retries:number;status:string;simulated:number;message_id:string;error:string;receipt_at:number|null;contact_id:string}>;
  for (const row of rows) {
    const job=getJob(db,row.id)!;
    const recipientVeto = row.error === "recontact-deferred:recipient_unverified";
    const delay = job.stage === "recruitment_opening"
      ? OPENING_RECHECK_DELAYS[row.recipient_retries]
      : row.recipient_retries === 0 ? 120_000 : undefined;
    const retryRecipient = recipientVeto && delay !== undefined && job.status === "sending";
    const reminderVeto = job.stage === 'interview_reminder' && [
      '候选人已回复，复聊停止', '候选人最近一条来信已变化，复聊停止', '面试预约或提醒设置已变更',
    ].includes(row.error);
    if (job.status !== "cancelled" && row.status === "failed" && !row.message_id && !row.simulated
      && (retryRecipient || reminderVeto || ["recontact-deferred:normal_reply","recontact-deferred:source_unavailable"].includes(row.error))) {
      // An authenticated client reported a definite pre-send veto. Retire this
      // command, retain the original deadline/wording, and refund its reservation.
      if (job.cycle_id) db.prepare("UPDATE recontact_interview_cycles SET attempts=MAX(0,attempts-1) WHERE id=?").run(job.cycle_id);
      db.prepare(`UPDATE recontact_steps SET status='pending',command_id=NULL,reason='',
        recipient_retries=recipient_retries+? WHERE job_id=? AND seq=?`).run(Number(retryRecipient),job.id,row.seq);
      if (reminderVeto) {
        const booking = interviewReminderBooking(db,job.device_code,job.account_id,job.contact_id,job.position_id,now);
        const saved = job.reminder_json && JSON.parse(job.reminder_json);
        if (booking && booking.key === saved?.key && (!job.stop_reason || job.stop_reason === '面试预约或提醒设置已变更')) {
          job.stop_reason = '';
          job.reminder_json = JSON.stringify(booking);
          db.prepare("UPDATE recontact_jobs SET stop_reason='',reminder_json=? WHERE id=?").run(job.reminder_json,job.id);
          db.prepare('UPDATE recontact_steps SET content=?,value=?,payload=? WHERE job_id=? AND seq=?')
            .run(booking.text,booking.text,booking.text,job.id,row.seq);
        }
      }
      const invalid=currentReason(db,job,now);
      if (invalid && invalid !== WAITING_ON_REPLY) cancelJob(db,job,invalid);
      else {
        const reason = retryRecipient ? "原私聊核验未通过，等待再次复核"
          : row.error.endsWith("normal_reply") ? "正常回复优先，等待发送" : "等待客户端读取最新来信";
        db.prepare("UPDATE recontact_jobs SET status='scheduled',next_check_at=?,reason=? WHERE id=?")
          .run(now + (retryRecipient ? delay! : RECHECK_DELAY_MS),reason,job.id);
      }
      continue;
    }
    const sent = row.status === "succeeded" && !row.simulated && row.message_id.startsWith(row.contact_id+":") && row.message_id.length>row.contact_id.length+1;
    const status = sent ? "sent" : row.status === "failed" ? "failed" : "unknown";
    const error = recipientVeto && status === "failed" ? "原私聊核验失败，已停止自动重试" : row.error;
    const reason = sent ? "" : error || (status === "failed" ? "客户端报告发送失败" : "发送结果待核对");
    const confirmedAt = row.receipt_at ?? now;
    db.prepare("UPDATE recontact_steps SET status=?,reason=?,confirmed_at=? WHERE job_id=? AND seq=?")
      .run(status,reason,sent ? confirmedAt : null,row.id,row.seq);
    if (sent) {
      if (job.cycle_id) db.prepare("UPDATE recontact_interview_cycles SET last_sent_at=? WHERE id=?").run(confirmedAt,job.cycle_id);
      const step = jobSteps(db,job.id).find(item => item.seq === row.seq)!;
      const command = db.prepare("SELECT id FROM bridge_commands WHERE id=?").get(step.command_id);
      if (command && !db.prepare("SELECT 1 FROM bridge_outbound WHERE device_code=? AND event_id=?").get(job.device_code,row.message_id)) {
        const label = step.kind === "image" ? "[图片]" : step.kind === "video" ? "[视频]" : step.content;
        const event = "bridge-outbound:"+createHash("sha256").update(JSON.stringify([job.device_code,row.message_id])).digest("hex");
        db.prepare(`INSERT OR IGNORE INTO agent_messages (device_code,customer_id,direction,content,status,created_at,source_event_id,tenant_id)
          VALUES (?,?,'outbound',?,'sent',?,?,?)`).run(job.device_code,job.customer_id,label,new Date(confirmedAt).toISOString(),event,job.tenant_id);
      }
      if (job.status !== "cancelled") advance(db,job,row.seq,confirmedAt);
    } else if (job.status !== "cancelled") {
      const invalidated = status === "failed" ? currentReason(db,job,now) : "";
      if (invalidated && invalidated !== WAITING_ON_REPLY) cancelJob(db,job,invalidated);
      else db.prepare("UPDATE recontact_jobs SET status=?,reason=? WHERE id=?").run(status,reason,row.id);
    }
  }
}

export function mainReplyBusy(db:DatabaseSync,device:string,now:number) {
  const queue=db.prepare("SELECT q.executable,q.received_at,q.observed_at,q.items_json,q.total FROM client_reply_queue q JOIN bridge_devices b ON b.device_code=q.device_code AND b.account_id=q.account_id WHERE q.device_code=?").get(device);
  if (queue && now-Number(queue.received_at)<=60_000 && now-Number(queue.observed_at)<=90_000) {
    if (!Number(queue.executable)) return false;
    const items = JSON.parse(String(queue.items_json));
    if (items.length < Number(queue.total)) return true;
    const background = items.filter((item: {state:string;priority:number;conv_id:string;message_id:string}) =>
      !item.priority && ["pending","failed"].includes(item.state) && contactOpening(item));
    return background.length < Number(queue.executable);
  }
  return Boolean(db.prepare("SELECT 1 FROM device_pending_snapshot WHERE device_code=? AND captured_at>=? LIMIT 1").get(device,now-60_000));
}

function prepareInterviewReminders(db:DatabaseSync,device:string,now:number) {
  // Refresh only wholly unclaimed plans. A changed booking releases its old slot immediately.
  const pending=db.prepare(`SELECT * FROM recontact_jobs WHERE device_code=? AND stage='interview_reminder' AND status='scheduled'`)
    .all(device) as unknown as Job[];
  for(const job of pending) {
    const booking=interviewReminderBooking(db,device,job.account_id,job.contact_id,job.position_id,now);
    const saved=job.reminder_json && JSON.parse(job.reminder_json);
    if (!booking || booking.key !== saved?.key
      || (booking.text === saved?.text && booking.due === saved?.due)
      || db.prepare("SELECT 1 FROM recontact_steps WHERE job_id=? AND (status<>'pending' OR command_id IS NOT NULL)").get(job.id)) continue;
    db.prepare("UPDATE recontact_jobs SET reminder_json=?,due_at=?,next_check_at=0,reason='' WHERE id=?")
      .run(JSON.stringify(booking),booking.due,job.id);
    db.prepare('UPDATE recontact_steps SET content=?,value=?,payload=?,due_at=? WHERE job_id=?')
      .run(booking.text,booking.text,booking.text,booking.due,job.id);
  }
  cancelInvalidRecontacts(db,{device,stage:'interview_reminder'},now);
  const conversations=db.prepare(`SELECT c.id FROM agent_conversations c JOIN bridge_devices b ON b.device_code=c.device_code
    WHERE c.device_code=? AND c.tenant_id=b.tenant_id AND c.external_conversation_id<>''
      AND EXISTS (SELECT 1 FROM agent_archive a JOIN interview_reminder_rules r ON r.position_id=a.position_id
        WHERE r.enabled=1 AND a.interview_confirmed=1 AND a.arrival_status=''
          AND a.interview_date>=date(?/1000,'unixepoch','+8 hours')
          AND ((a.dify_device_code=c.device_code AND a.dify_account_id=b.account_id AND a.dify_external_session=c.external_conversation_id)
            OR (a.dify_device_code='' AND a.session_key=c.external_conversation_id)))`).all(device,now);
  for(const row of conversations) {
    const target=recontactTarget(db,Number(row.id),0,now,'auto',true,true);
    if(!target || (target.reason && target.reason!==WAITING_ON_REPLY)) continue;
    const booking=interviewReminderBooking(db,device,target.account_id,target.contact_id,target.position_id,now);
    if(!booking || now>=booking.expiry) continue;
    const origin='reminder:'+booking.key;
    const existing=db.prepare(`SELECT id,status,reason,device_code,conversation_id FROM recontact_jobs WHERE tenant_id=? AND account_id=? AND contact_id=? AND origin_key=?`)
      .get(target.tenant_id,target.account_id,target.contact_id,origin);
    if(existing) {
      if(existing.status==='cancelled' && (existing.reason==='面试预约或提醒设置已变更' || existing.reason===LOCAL_REPLY_HELD)
        && existing.device_code === device && existing.conversation_id === target.id
        && !db.prepare('SELECT 1 FROM recontact_steps WHERE job_id=? AND command_id IS NOT NULL').get(existing.id!)) {
        db.prepare(`UPDATE recontact_jobs SET status='scheduled',reason='',stop_reason='',reminder_json=?,due_at=?,next_check_at=0,
          baseline_inbound_id=?,provider=?,mode_generation=? WHERE id=?`)
          .run(JSON.stringify(booking),booking.due,target.baseline_inbound_id,target.provider,target.mode_generation,existing.id!);
        db.prepare("UPDATE recontact_steps SET status='pending',reason='',content=?,value=?,payload=?,due_at=? WHERE job_id=?")
          .run(booking.text,booking.text,booking.text,booking.due,existing.id!);
      }
      continue;
    }
    const id=enqueueJob(db,target,[{kind:'text',value:booking.text,delay_ms:0}],origin,'batch','interview_reminder',booking.due,now);
    if(id) db.prepare('UPDATE recontact_jobs SET reminder_json=? WHERE id=?').run(JSON.stringify(booking),id);
  }
}

function expiredFollowup(job: Job, step: Step, now: number) {
  if (job.source !== "auto" || step.due_at === null) return false;
  const expiry = job.schedule_json ? parseInterviewSchedule(JSON.parse(job.schedule_json)).expiry_minutes * 60_000 : DAY;
  return now - step.due_at > expiry;
}

export function foregroundMessageWaiting(db: DatabaseSync, device: string, now: number) {
  return Boolean(db.prepare(`SELECT 1 FROM bridge_commands c WHERE c.device_code=? AND c.status='queued'
    AND (c.retry_at IS NULL OR c.retry_at<=?)
    AND c.kind='message' AND c.contact_id LIKE 'S:%' AND c.idempotency_key NOT LIKE 'followup:%:dify' LIMIT 1`)
    .get(device,now));
}

// Older replies sometimes asked for a date again after an affirmative short answer.
// Recover the actual invitation only for a fresh question, never to book on the customer's behalf.
function visitBeforeDetails(db: DatabaseSync, target: RecontactTarget,
    draft: { name: string; phone: string; date: string; time: string }, hours: string) {
  const rows = db.prepare(`SELECT m.direction,m.content,m.wecom_inbound_id,m.source_event_id,o.event_id
    FROM agent_messages m LEFT JOIN bridge_outbound o ON o.device_code=m.device_code
      AND o.source_event_id=m.source_event_id AND o.contact_id=?
    WHERE m.device_code=? AND m.customer_id=? AND m.id<=? ORDER BY julianday(m.created_at) DESC,m.id DESC LIMIT 7`)
    .all(target.contact_id, target.device_code, target.customer_id, target.baseline_inbound_id);
  const [phone, name, request, clarification, answer, card, invite] = rows;
  if (!invite || phone.content !== draft.phone || name.content !== draft.name
      || request.content !== interviewRegistrationReply("", false)
      || clarification.content !== "我再确认一下面试场次，方便的话请告诉我你能到厂的日期和时间。"
      || !/^(?:行|好|可以|好的|没问题)[。！!]?$/u.test(String(answer.content)) || card.content !== "[位置]") return false;
  if (![phone, name, answer].every(m => m.direction === "inbound" && /^\d+$/.test(String(m.wecom_inbound_id))
      && m.source_event_id === inboundEventSource(target.device_code, target.contact_id, String(m.wecom_inbound_id)))
      || ![request, clarification, card, invite].every(m => m.direction === "outbound" && m.event_id)) return false;
  const slot = recentAgentAppointment(db, target.device_code, target.contact_id, String(answer.wecom_inbound_id),
    [String(invite.content)], hours, draft);
  return slot?.immediate && slot.date === draft.date && slot.time === draft.time;
}

function pendingRegistrationPrompt(db: DatabaseSync, target: RecontactTarget, now: number) {
  if (target.provider !== "agent" || now - target.inbound_at >= DAY || accountPaused(db, target.device_code)) return;
  const row = db.prepare(`SELECT a.name,a.phone,a.interview_date AS date,a.interview_time AS time,
      p.data_json,i.wecom_inbound_id AS turn,i.content AS details
    FROM agent_archive a JOIN service_positions p ON a.position_id=p.id
    JOIN agent_messages i ON i.device_code=? AND i.customer_id=? AND i.id=?
    JOIN agent_messages m ON m.device_code=i.device_code AND m.customer_id=i.customer_id
    JOIN bridge_outbound o ON o.device_code=m.device_code AND o.source_event_id=m.source_event_id AND o.contact_id=a.session_key
    WHERE a.session_key=? AND a.position_id=? AND a.interview_confirmed=0 AND a.group_notified=0 AND json_valid(p.data_json)
      AND i.direction='inbound' AND i.status='received' AND m.direction='outbound' AND m.status='sent'
      AND m.content=? AND julianday(m.created_at)>=julianday(i.created_at)
      AND NOT EXISTS (SELECT 1 FROM agent_messages next WHERE next.device_code=i.device_code
        AND next.customer_id=i.customer_id AND next.id NOT IN (i.id,m.id)
        AND (julianday(next.created_at),next.id)>(julianday(i.created_at),i.id))`)
    .get(target.device_code, target.customer_id, target.baseline_inbound_id, target.contact_id, target.position_id, pendingRegistrationText) as
      {name:string;phone:string;date:string;time:string;data_json:string;turn:string;details:string} | undefined;
  if (!row?.name || !/^1\d{10}$/.test(row.phone) || !/^\d+$/.test(row.turn)) return;
  const offer = latestRecruitmentOutbound(db, target.device_code, target.contact_id, row.turn)?.text;
  if (!offer || !interviewRegistrationDetails(row.details, offer, row.name, row.phone)) return;
  const facts = normalizePositionFacts(JSON.parse(row.data_json));
  if (!row.date && !row.time) return registrationInvitation(db, target.position_id, facts, now);
  if (!(appointmentTime(row.date, row.time) > now)) return;
  // A complete, bookable registration belongs to the booking flow. Do not
  // schedule another attendance question on a historical "待安排" reply.
  if (offeredRegistrationStillOpen(db, target.position_id, facts, { ...row, deliveredText: offer })) return;
  const hours = String(facts.interview_time || facts.interview_time_text || "");
  if (!hasDeliveredArrivalForDraft(db, target.device_code, target.contact_id, row.turn, row, hours, offer, target.position_id)
      && !visitBeforeDetails(db, target, row, hours)) return;
  return `面试安排是${row.date} ${row.time}，你确定能来吗？`;
}

const STUCK_PRIVATE_SEARCH = "企微搜索未进入原私聊，等待新的来信或会话信息";
const PRIVATE_CHAT_VETO = "发送前无法核对企微当前会话，已保留待回复记录";

// A confirmed appointment can still lack contact details. Only replay the
// original question when both the trace and local journal prove it never started.
function heldRegistrationPrompt(db: DatabaseSync, target: RecontactTarget, now: number) {
  if (target.provider !== "agent" || target.reason !== LOCAL_REPLY_HELD
      || now - target.inbound_at >= DAY || target.inbound_at > now) return;
  const row = db.prepare(`SELECT a.name,a.phone,a.interview_date,a.interview_time,i.wecom_inbound_id,i.source_event_id,
      t.delivery_at,json_extract(item.value,'$.reply_preview') AS preview,json_extract(t.reply_json,'$.messages[0].content') AS prompt
    FROM client_reply_queue q JOIN json_each(q.items_json) item
    JOIN windows_runtime_health h ON h.device_code=q.device_code
    JOIN agent_archive a ON a.session_key=json_extract(item.value,'$.conv_id')
    JOIN agent_messages i ON i.device_code=q.device_code AND i.customer_id=? AND i.id=?
    JOIN agent_execution_trace t ON t.rowid=(SELECT rowid FROM agent_execution_trace
      WHERE device_code=q.device_code AND session_key=a.session_key ORDER BY created_at DESC,rowid DESC LIMIT 1)
    WHERE q.device_code=? AND q.account_id=? AND a.session_key=? AND a.position_id=?
      AND h.sync_state='current' AND h.backlog=0 AND h.reply_ready=1 AND h.observed_at>=?
      AND q.received_at>=? AND q.observed_at>=?
      AND a.dify_device_code='' AND a.interview_confirmed=1 AND a.group_notified=0 AND a.arrival_status=''
      AND (a.name='' OR a.phone='') AND json_extract(item.value,'$.state')='held'
      AND json_extract(item.value,'$.error')=? AND json_extract(item.value,'$.message_id')=i.wecom_inbound_id
      AND i.status='received' AND i.content=json_extract(item.value,'$.preview')
      AND t.engine='agent' AND t.position_id=a.position_id AND t.status='succeeded' AND t.request_text=i.content
      AND t.delivery_status='failed' AND t.delivery_message_id=''
      AND t.delivery_detail=?
      AND julianday(t.created_at)>=julianday(i.created_at) AND julianday(t.delivery_at)>=julianday(t.created_at)
      AND json_valid(t.reply_json) AND json_extract(t.reply_json,'$.interview.confirmed')=1
      AND NOT coalesce(json_extract(t.reply_json,'$.handoff'),0) AND NOT coalesce(json_extract(t.reply_json,'$.skip'),0)
      AND json_extract(t.reply_json,'$.interview.date')=a.interview_date
      AND json_extract(t.reply_json,'$.interview.time')=a.interview_time
      AND json_array_length(t.reply_json,'$.messages')=1 AND json_extract(t.reply_json,'$.messages[0].type')='text'
      AND NOT EXISTS (SELECT 1 FROM agent_messages m WHERE m.device_code=i.device_code AND m.customer_id=i.customer_id
        AND m.direction='outbound' AND julianday(m.created_at)>=julianday(i.created_at))`)
    .get(target.customer_id, target.baseline_inbound_id, target.device_code, target.account_id, target.contact_id,
      target.position_id, now - 60_000, now - 15_000, now - 15_000, STUCK_PRIVATE_SEARCH, PRIVATE_CHAT_VETO);
  if (!row || !/^\d+$/u.test(String(row.wecom_inbound_id))
      || row.source_event_id !== inboundEventSource(target.device_code, target.contact_id, String(row.wecom_inbound_id))
      || !(stamp(String(row.delivery_at)) <= now - 120_000)
      || !(appointmentTime(String(row.interview_date), String(row.interview_time)) > now)) return;
  const prompt = interviewRegistrationReply(String(row.name), Boolean(row.phone));
  if (row.preview === prompt && row.prompt === prompt) return prompt;
  if (!row.name && !row.phone && row.preview && row.preview === row.prompt) {
    const position = db.prepare("SELECT data_json FROM service_positions WHERE id=?").get(target.position_id);
    const form = registrationForm(position?.data_json);
    if (form && form === row.prompt) return form;
  }
}

function delayedJobAnswer(db: DatabaseSync, target: RecontactTarget, input: string, hours: string) {
  const question = input.normalize("NFKC").replace(/[\s,。?!]/gu, "");
  if (/^(?:是|还是)?(?:做六休一|上六休一|双休|单休)(?:还是双休)?(?:吗|嘛|呢)?$/u.test(question)) {
    const lines = hours.split(/\r?\n/u).filter(line => /[上做]六休一|[单双]休/u.test(line));
    if (lines.length === 1 && !/双休.*单休|单休.*双休|[做上]六休一.*双休|双休.*[做上]六休一|[?？]|面试|报名|工资|\d{7}/u.test(lines[0])) {
      return lines[0].trim();
    }
    return;
  }
  // The shared FAQ reader currently serves the original tenant only.
  if (target.tenant_id !== 1) return;
  const shortTerm = /^(?:可以只?做短期吗|(?:我)?[做干]到(?:[一二三四五六七八九十]{1,2}|1[0-2]|[1-9])月底(?:行不行|可以吗|行吗))$/u.test(question);
  const shift = /^(?:不能|可以|能不能)只上(?:早班|白班)(?:吗|嘛|么)?$/u.test(question);
  if (!shortTerm && !shift) return;
  if (shift && (!/两班倒/u.test(hours) || /自由选择|长白班|自选/u.test(hours))) return;
  const canonical = shortTerm ? "可以只做短期吗" : "长白班还是两班倒";
  const answer = outageFaqAnswer(db, target.position_id, canonical, positionKnowledge(db, target.position_id, {}))?.answer;
  if (!answer || /今天|明天|后天|面试|报名|\d{7}/u.test(answer)) return;
  if (shortTerm && /(?:最少|至少|最低).{0,5}\d+天/u.test(answer)) return answer;
  if (shift && /两班倒/u.test(answer) && !/长白班|自由选择/u.test(answer)) return answer;
}

/** Re-authorize only a pre-send veto. A missing receipt or a failed retry is terminal. */
export function recoveryNavigation(db: DatabaseSync, target: RecontactTarget, key: string, now: number,
    supportsAnchor: boolean, notice?: { id: number; event_id: string }) {
  const { device_code, account_id, contact_id, customer_id, tenant_id, baseline_inbound_id } = target;
  const retryKey = key + ":history";
  const prior = db.prepare(`SELECT status,error,simulated,message_id,receipt_at,lease_until,created_at,idempotency_key,
      json_extract(attachment_json,'$.account_id') account FROM bridge_commands
    WHERE device_code=? AND tenant_id=? AND contact_id=? AND customer_id=? AND kind='manual_attachment'
      AND idempotency_key IN (?,?)`).all(device_code, tenant_id, contact_id, customer_id, key, retryKey);
  if (!prior.length) return { key };
  const first = prior[0];
  if (!supportsAnchor || prior.length !== 1 || first.idempotency_key !== key
      || first.status !== "failed" || first.simulated || first.message_id
      || first.error !== PRIVATE_CHAT_VETO || first.account !== account_id || !first.receipt_at
      || Number(first.receipt_at) < Number(first.created_at) || Number(first.receipt_at) > Number(first.lease_until)
      || Number(first.lease_until) + 60_000 > now) return;
  const latest = db.prepare(`SELECT m.wecom_inbound_id, m.id FROM agent_messages m WHERE m.device_code=?
    AND m.tenant_id=? AND m.customer_id=? ORDER BY julianday(m.created_at) DESC,m.id DESC LIMIT 1`)
    .get(device_code, tenant_id, customer_id);
  if (!latest || latest.id !== baseline_inbound_id || !/^\d+$/u.test(String(latest.wecom_inbound_id))) return;
  const source = db.prepare(`SELECT content,unixepoch(created_at) stamp,direction FROM agent_messages
    WHERE id=? AND device_code=? AND tenant_id=? AND customer_id=?`)
    .get(notice?.id ?? baseline_inbound_id, device_code, tenant_id, customer_id);
  if (!source || source.direction !== (notice ? "outbound" : "inbound")) return;
  const last = String(latest.wecom_inbound_id);
  const event = notice ? notice.event_id.slice(contact_id.length + 1) : last;
  const recovery_anchor = { event, last, direction: source.direction, stamp: source.stamp,
    digest: createHash("sha256").update(String(source.content).trim()).digest("hex") };
  return { key: retryKey, recovery_anchor };
}

/** The desktop owns the first 24 hours. Beyond that use only a freshly reported, unsent question. */
export function nextDelayedJobAnswer(db: DatabaseSync, device: string, now: number, supportsAnchor = false) {
  if (nextWindow(now, SEND_START, SEND_END) !== now || replyModePending(db, device)) return;
  const candidates = db.prepare(`SELECT c.id, m.id inbound, m.content, m.source_event_id, m.wecom_inbound_id,
      coalesce(s.position_id,(SELECT position_id FROM recontact_jobs j WHERE j.conversation_id=c.id
        AND j.account_id=q.account_id AND j.device_code=q.device_code AND j.created_at<=unixepoch(m.created_at)*1000
        ORDER BY j.id DESC LIMIT 1)) position_id
    FROM client_reply_queue q JOIN bridge_devices b USING(device_code,account_id)
    JOIN json_each(q.items_json) item
    JOIN agent_conversations c ON c.device_code=q.device_code AND c.account_id=q.account_id AND c.tenant_id=b.tenant_id
      AND c.external_conversation_id=json_extract(item.value,'$.conv_id') AND c.state='active'
    JOIN agent_messages m ON m.device_code=c.device_code AND m.customer_id=c.customer_id AND m.tenant_id=c.tenant_id
      AND m.wecom_inbound_id=json_extract(item.value,'$.message_id') AND m.direction='inbound' AND m.status='received'
    JOIN bridge_inbound i ON i.device_code=q.device_code AND i.event_id=c.external_conversation_id||':'||m.wecom_inbound_id
    LEFT JOIN agent_session s ON s.session_key=c.external_conversation_id
    WHERE q.device_code=? AND q.received_at>=? AND q.observed_at>=? AND q.executable=0
      AND json_extract(item.value,'$.state')='held' AND json_extract(item.value,'$.error') IN (?,?)
      AND m.content=json_extract(item.value,'$.preview') AND unixepoch(m.created_at)*1000 BETWEEN ? AND ?
      AND NOT EXISTS (SELECT 1 FROM agent_messages later WHERE later.device_code=m.device_code AND later.customer_id=m.customer_id
        AND later.direction='outbound' AND julianday(later.created_at)>=julianday(m.created_at))
      AND NOT EXISTS (SELECT 1 FROM bridge_commands k WHERE k.device_code=q.device_code AND k.contact_id=c.external_conversation_id
        AND (k.status IN ('queued','claimed','unknown') OR k.idempotency_key='held-question:'||m.source_event_id||':history'))
    ORDER BY m.id LIMIT 30`).all(device, now-60_000, now-90_000, PRIVATE_CHAT_VETO,
      "消息已超过自动恢复时限，请人工核对", now-3*DAY, now-DAY-60_000);
  for (const row of candidates) {
    const target = recontactTarget(db, Number(row.id), 0, now, "auto", false, true);
    if (!target || target.reason !== LOCAL_REPLY_HELD || target.provider !== "agent" || target.position_id !== row.position_id
        || target.baseline_inbound_id !== row.inbound || activeJob(db, target) || legacyWait(db, target)
        || row.source_event_id !== inboundEventSource(device, target.contact_id, String(row.wecom_inbound_id))) continue;
    const position = db.prepare("SELECT data_json FROM service_positions WHERE id=? AND tenant_id=? AND status='enabled'")
      .get(target.position_id, target.tenant_id);
    if (!position) continue;
    const facts = normalizePositionFacts(parseDeviceData(String(position.data_json)));
    const navigation = recoveryNavigation(db, target, "held-question:" + row.source_event_id, now, supportsAnchor);
    if (!navigation) continue;
    const prompt = delayedJobAnswer(db, target, String(row.content), String(facts.hours_text || ""));
    if (prompt) return { target, prompt, key: navigation.key, recovery_anchor: navigation.recovery_anchor };
  }
}

export function nextRegistrationRecovery(db: DatabaseSync, device: string, now: number) {
  if (nextWindow(now, SEND_START, SEND_END) !== now) return;
  const held = db.prepare(`SELECT c.id,json_extract(item.value,'$.message_id') AS mid,previous.id AS previous_id
    FROM client_reply_queue q JOIN json_each(q.items_json) item
    JOIN agent_conversations c ON c.device_code=q.device_code AND c.account_id=q.account_id
      AND c.external_conversation_id=json_extract(item.value,'$.conv_id')
    LEFT JOIN bridge_commands previous ON previous.device_code=q.device_code
      AND previous.idempotency_key='registration-details:' || c.external_conversation_id || ':' || json_extract(item.value,'$.message_id')
    WHERE q.device_code=? AND json_extract(item.value,'$.state')='held' AND json_extract(item.value,'$.error')=?
      AND (previous.id IS NULL OR (
        previous.status='failed' AND previous.error=? AND previous.message_id='' AND previous.simulated=0
        AND previous.kind='manual_attachment' AND previous.contact_id=c.external_conversation_id
        AND previous.customer_id=c.customer_id AND json_extract(previous.attachment_json,'$.account_id')=q.account_id
        AND previous.content=json_extract(item.value,'$.reply_preview')
        AND previous.lease_until>previous.created_at AND previous.receipt_at BETWEEN previous.lease_until AND ?
        AND q.observed_at>previous.receipt_at))
      AND NOT EXISTS (SELECT 1 FROM bridge_commands b WHERE b.device_code=q.device_code AND b.contact_id=c.external_conversation_id
        AND (b.status IN ('queued','claimed','unknown') OR b.idempotency_key=previous.idempotency_key || ':retry'))
      AND NOT EXISTS (SELECT 1 FROM recontact_jobs j WHERE j.conversation_id=c.id
        AND j.origin_key='registration-details:' || json_extract(item.value,'$.message_id')
        AND NOT (j.status='failed' AND j.reason=?))`).all(device, STUCK_PRIVATE_SEARCH, PRIVATE_CHAT_VETO, now - 120_000, LOCAL_REPLY_HELD);
  for (const candidate of held) {
    const target = recontactTarget(db, Number(candidate.id), 0, now, "auto", false, true);
    if (!target || activeJob(db, target) || legacyWait(db, target)) continue;
    const prompt = heldRegistrationPrompt(db, target, now);
    // Only a definite pre-send veto reported after the lease can get one
    // further attempt. Keep both receipts and reserve the retry across restarts.
    const suffix = candidate.previous_id ? ":retry" : "";
    if (prompt) return { target, prompt, key: `registration-details:${target.contact_id}:${candidate.mid}${suffix}` };
  }
}

function prepareRegistrationQuestions(db: DatabaseSync, device: string, now: number) {
  const candidates = db.prepare(`SELECT c.id FROM agent_conversations c
    JOIN bridge_devices b ON b.device_code=c.device_code AND b.account_id=c.account_id
    JOIN agent_archive a ON a.session_key=c.external_conversation_id
    JOIN agent_messages m ON m.device_code=c.device_code AND m.customer_id=c.customer_id
    WHERE c.device_code=? AND a.interview_confirmed=0 AND a.group_notified=0
      AND m.direction='outbound' AND m.status='sent'
      AND m.content=? AND julianday(m.created_at)>=julianday(?)
      AND NOT EXISTS (SELECT 1 FROM recontact_jobs j WHERE j.conversation_id=c.id
        AND j.origin_key LIKE 'registration-slot:%' AND j.created_at>=?)
    ORDER BY m.id DESC LIMIT 20`).all(device, pendingRegistrationText, new Date(now - DAY).toISOString(), now - DAY);
  for (const candidate of candidates) {
    const target = recontactTarget(db, Number(candidate.id), 0, now);
    if (!target || target.reason || legacyWait(db, target, false)) continue;
    const value = pendingRegistrationPrompt(db, target, now);
    if (!value) continue;
    db.exec("SAVEPOINT registration_question");
    try {
      // Only replace untouched automatic reminders for the exact same inbound.
      const reminder = db.prepare(`SELECT * FROM recontact_jobs WHERE conversation_id=? AND device_code=?
        AND account_id=? AND position_id=? AND baseline_inbound_id=? AND revision=1 AND status='scheduled'
        AND source='auto' AND stage='interview_invite' AND origin_key LIKE 'auto:%'
        AND NOT EXISTS (SELECT 1 FROM recontact_steps s WHERE s.job_id=recontact_jobs.id AND s.status<>'pending')`)
        .get(target.id, device, target.account_id, target.position_id, target.baseline_inbound_id) as Job | undefined;
      if (reminder) cancelJob(db, reminder, "资料已齐，改为确认原面试场次");
      const created = enqueueJob(db, target, [{kind:"text", value, delay_ms:0}], "registration-slot:" + target.baseline_inbound_id,
        "batch", "", now, now);
      if (!created) db.exec("ROLLBACK TO registration_question");
      db.exec("RELEASE registration_question");
    } catch (error) {
      db.exec("ROLLBACK TO registration_question; RELEASE registration_question");
      throw error;
    }
  }
}

function usesNextInterviewTime(job: Job, step: Step): boolean {
  return job.source === "auto" && (job.stage === "recruitment_opening" || job.stage === "work_location")
    && step.kind === "text" && step.value.includes(nextInterviewTimePlaceholder);
}

function deliveryPayload(db: DatabaseSync, job: Job, step: Step, now: number) {
  if (!usesNextInterviewTime(job, step)) return resolveRecontactParts(db,job.position_id,[step])[0].payload;
  // Keep the template in value so a queued retry can render it from the current calendar.
  const row = db.prepare("SELECT data_json FROM service_positions WHERE id=? AND status='enabled'").get(job.position_id);
  return renderNextInterviewTime(db, job.position_id, normalizePositionFacts(parseDeviceData(row?.data_json)), now, step.value);
}

export function queueDueRecontact(db:DatabaseSync,device:string,now:number,supportsInterviewFollowup=false,deferDispatch=false) {
  saveCanvasAnchors(db,device,now);
  reconcileRecontact(db,device,now);
  prepareRecontactAnchors(db,device,now);
  prepareInterviewReminders(db,device,now);
  prepareRegistrationQuestions(db, device, now);
  // A stale, unclaimed automatic command must release its queue position before new work is selected.
  const queued = db.prepare(`SELECT j.* FROM recontact_jobs j
    JOIN recontact_steps s ON s.job_id=j.id AND s.status='queued'
    JOIN bridge_commands b ON b.id=s.command_id AND b.status='queued'
    WHERE j.device_code=? AND j.source='auto' AND j.status='sending'`).all(device) as unknown as Job[];
  for (const job of queued) {
    const step = jobSteps(db,job.id).find(item => item.status==="queued");
    if (step && expiredFollowup(job,step,now)) cancelJob(db,job,FOLLOWUP_EXPIRED);
  }
  if (deferDispatch || mainReplyBusy(db,device,now)) return;
  if (db.prepare("SELECT 1 FROM bridge_commands WHERE device_code=? AND status IN ('claimed','queued') AND kind='recontact' LIMIT 1").get(device)) return;
  const jobs=db.prepare(`SELECT * FROM recontact_jobs WHERE device_code=? AND status='scheduled'
    AND due_at<=? AND next_check_at<=? AND (?=1 OR schedule_json IS NULL)
    ORDER BY max(due_at,next_check_at),id LIMIT 25`)
    .all(device,now,now,Number(supportsInterviewFollowup)) as unknown as Job[];
  for (const job of jobs) {
    const reason = currentReason(db,job,now);
    if (reason === WAITING_ON_REPLY) {
      db.prepare("UPDATE recontact_jobs SET next_check_at=?,reason=? WHERE id=?").run(now+RECHECK_DELAY_MS,WAITING_ON_REPLY,job.id);
      continue;
    }
    if (reason) { cancelJob(db,job,reason); continue; }
    if(job.stage==='interview_reminder') {
      const target=recontactTarget(db,job.conversation_id,0,now,'auto',true,true);
      if(!target) continue;
      db.prepare('UPDATE recontact_jobs SET baseline_inbound_id=? WHERE id=?').run(target.baseline_inbound_id,job.id);
    }
    const {start,end}=timing(db,job);
    let step = jobSteps(db,job.id).find(s => s.status === "pending");
    if (!step) continue;
    if (job.schedule_json) {
      const schedule=parseInterviewSchedule(JSON.parse(job.schedule_json));
      const cycle=db.prepare("SELECT attempts,max_sends,last_sent_at FROM recontact_interview_cycles WHERE id=?").get(job.cycle_id!);
      if (!cycle || Number(cycle.attempts)>=Number(cycle.max_sends)) { cancelJob(db,job,"已达到本次邀约发送上限"); continue; }
      const lastRound=lastConfirmedInterviewRound(db,job.cycle_id!);
      const duplicateSteps=jobSteps(db,job.id).filter(s=>s.status==="pending" && (s.followup_round ?? 0)<=lastRound);
      for (const duplicate of duplicateSteps)
        db.prepare("UPDATE recontact_steps SET status='cancelled',reason='该轮已发出' WHERE job_id=? AND seq=?").run(job.id,duplicate.seq);
      const pending=jobSteps(db,job.id).filter(s=>s.status==="pending");
      if (!pending.length) { cancelJob(db,job,"该轮已发出"); continue; }
      const latest=pending.filter(s=>s.due_at!<=now).at(-1);
      if (!latest) {
        db.prepare("UPDATE recontact_jobs SET due_at=? WHERE id=?").run(pending[0].due_at,job.id);
        continue;
      }
      for (const old of pending.filter(s=>s.seq<latest.seq))
        db.prepare("UPDATE recontact_steps SET status='cancelled',reason='已错过该轮，保留最新一轮' WHERE job_id=? AND seq=?").run(job.id,old.seq);
      step=latest;
      if (expiredFollowup(job,step,now)) { cancelJob(db,job,FOLLOWUP_EXPIRED); continue; }
      if (cycle.last_sent_at && now-Number(cycle.last_sent_at)<schedule.min_gap_minutes*60_000) {
        db.prepare("UPDATE recontact_jobs SET due_at=? WHERE id=?").run(Number(cycle.last_sent_at)+schedule.min_gap_minutes*60_000,job.id);
        continue;
      }
    }
    if (!job.schedule_json && expiredFollowup(job,step,now)) { cancelJob(db,job,FOLLOWUP_EXPIRED); continue; }
    const next = nextWindow(now,start,end);
    if (next !== now) {
      db.prepare("UPDATE recontact_jobs SET due_at=? WHERE id=?").run(next,job.id);
      if (job.source === "batch" && job.stage !== "interview_reminder")
        db.prepare("UPDATE recontact_steps SET due_at=? WHERE job_id=? AND seq=?").run(next,job.id,step.seq);
      continue;
    }
    let payload = "";
    try { payload = deliveryPayload(db,job,step,now); } catch { /* configuration changed */ }
    const dynamicTime = usesNextInterviewTime(job,step);
    if (!payload || (payload !== step.payload && !dynamicTime)) { cancelJob(db,job,"地点或素材已变更，请重新确认"); continue; }
    const id = randomUUID();
    db.exec("SAVEPOINT recontact_command");
    try {
      db.prepare(`INSERT INTO bridge_commands(id,device_code,customer_id,contact_id,content,idempotency_key,created_at,kind,tenant_id)
        VALUES (?,?,?,?,?,?,?,'recontact',?)`).run(id,device,job.customer_id,job.contact_id,payload,"recontact:"+id,now,job.tenant_id);
      db.prepare("UPDATE recontact_steps SET status='queued',command_id=?,payload=?,content=? WHERE job_id=? AND seq=?")
        .run(id,payload,dynamicTime ? payload : step.content,job.id,step.seq);
      db.prepare("UPDATE recontact_jobs SET status='sending',next_check_at=0,reason='' WHERE id=?").run(job.id);
      if (job.cycle_id) db.prepare("UPDATE recontact_interview_cycles SET attempts=attempts+1 WHERE id=?").run(job.cycle_id);
      db.exec("RELEASE recontact_command");
      return;
    } catch(error) {
      db.exec("ROLLBACK TO recontact_command; RELEASE recontact_command");
      throw error;
    }
  }
}

export function recontactCommandInfo(db:DatabaseSync,id:string) {
  const row = db.prepare(`SELECT s.kind,s.recipient_retries,j.account_id,j.baseline_inbound_id,j.stage,a.delivered_at
    FROM recontact_steps s JOIN recontact_jobs j ON j.id=s.job_id
    LEFT JOIN recontact_anchors a ON a.trace_id=substr(j.origin_key,6) AND a.device_code=j.device_code
      AND a.contact_id=j.contact_id AND a.account_id=j.account_id AND a.stage=j.stage
    WHERE s.command_id=?`).get(id) as {kind:RecontactKind;account_id:string;baseline_inbound_id:number;
      stage:string;recipient_retries:number;delivered_at:number|null} | undefined;
  if (!row) return;
  const message = db.prepare("SELECT created_at,source_event_id FROM agent_messages WHERE id=?").get(row.baseline_inbound_id) as
    {created_at:string;source_event_id:string|null} | undefined;
  const source = message?.source_event_id;
  return {recontact_kind:row.kind,recontact_account_id:row.account_id,recontact_inbound_before_ms:message ? stamp(message.created_at) : 0,
    ...(row.stage==="recruitment_opening" ? {recontact_opening_at:row.delivered_at ?? 0,recontact_attempt:row.recipient_retries} : {}),
    ...(source?.startsWith("bridge-inbound:") ? {recontact_inbound_source:source} : {})};
}

export function authorizeRecontactCommand(db:DatabaseSync,device:string,id:string,lease:string,now=Date.now()) {
  const command = db.prepare(`SELECT s.job_id,s.seq,b.status,b.lease_token,b.lease_until,b.content FROM recontact_steps s
    JOIN bridge_commands b ON b.id=s.command_id WHERE b.id=? AND b.device_code=? AND b.kind='recontact'`).get(id,device) as
    {job_id:number;seq:number;status:string;lease_token:string;lease_until:number;content:string} | undefined;
  if (!command || command.status !== "claimed" || !lease || lease !== command.lease_token || command.lease_until <= now)
    return {ok:false,reason:"发送任务已失效"};
  const job=getJob(db,command.job_id);
  if (!job || job.status !== "sending") return {ok:false,reason:"任务已停止"};
  const reason=currentReason(db,job,now);
  if (reason) return {ok:false,reason};
  if (mainReplyBusy(db,device,now) || foregroundMessageWaiting(db,device,now)) return {ok:false,reason:WAITING_ON_REPLY};
  const window=timing(db,job);
  if (nextWindow(now,window.start,window.end) !== now) return {ok:false,reason:"已超过可发送时段"};
  const step=jobSteps(db,job.id).find(item => item.seq===command.seq)!;
  if (expiredFollowup(job,step,now)) return {ok:false,reason:FOLLOWUP_EXPIRED};
  if (job.schedule_json) {
    if ((step.followup_round ?? 0)<=lastConfirmedInterviewRound(db,job.cycle_id!)) return {ok:false,reason:"该轮已发出"};
    if (jobSteps(db,job.id).some(s=>s.status==="pending" && s.seq>step.seq && s.due_at!<=now)) return {ok:false,reason:"已有更新一轮到期，停止旧轮"};
  }
  try {
    if (deliveryPayload(db,job,step,now) !== command.content)
      return {ok:false,reason:usesNextInterviewTime(job,step) ? "最近可预约的面试场次已变化" : "地点或素材已变更"};
  } catch { return {ok:false,reason:"地点或素材已失效"}; }
  return {ok:true};
}

export function recontactJobs(db:DatabaseSync,scope:UserScope,filters:{positionId?:number;deviceCode?:string;status?:string;q?:string}) {
  reconcileRecontact(db,filters.deviceCode);
  const tenant = recontactTenant(db,scope);
  const now=Date.now(), waits=new Map<string,string>();
  const waitingReason=(job:Job) => {
    if(job.status!=="scheduled" || job.due_at>now) return job.reason;
    const key = JSON.stringify([job.device_code, Boolean(job.schedule_json)]);
    if (!waits.has(key)) {
      const device = recontactDeviceStatus(db,job.device_code,now);
      waits.set(key, !device.ready ? "等待客户端就绪"
        : job.schedule_json && !device.interviewReady ? "等待客户端支持定时面试跟进"
        : mainReplyBusy(db,job.device_code,now) || foregroundMessageWaiting(db,job.device_code,now) ? "正常回复优先，等待发送" : "");
    }
    return waits.get(key) || job.reason;
  };
  const q = filters.q ?? "";
  const positions = scope.isAdmin ? undefined : new Set(recontactPositions(db,scope).map(p=>p.id));
  return (db.prepare(`SELECT j.*,COALESCE(c.nickname,'') AS nickname FROM recontact_jobs j
    LEFT JOIN agent_conversations c ON c.id=j.conversation_id AND c.tenant_id=j.tenant_id
    WHERE j.tenant_id=? AND (?=0 OR j.position_id=?) AND (?='' OR j.device_code=?) AND (?='' OR j.status=?)
      AND (?='' OR instr(lower(COALESCE(c.nickname,'')),lower(?))>0 OR CAST(j.customer_id AS TEXT)=?)
    ORDER BY j.id DESC`).all(tenant,filters.positionId??0,filters.positionId??0,filters.deviceCode??"",filters.deviceCode??"",filters.status??"",filters.status??"",q,q,q) as unknown as Array<Job & { nickname:string }>)
    .filter(row => canAccessDevice(scope,row.device_code) && (!positions || positions.has(row.position_id))).slice(0,250)
    .map(row => {
      const steps=jobSteps(db,row.id);
      const next=steps.find(step=>["pending","queued","unknown","failed"].includes(step.status));
      return {id:row.id,position_id:row.position_id,conversation_id:row.conversation_id,customer_id:row.customer_id,nickname:row.nickname,
      device_code:row.device_code,status:row.status,due_at:row.due_at,reason:waitingReason(row),source:row.source,stage:row.stage,created_at:row.created_at,
      next_round:next ? next.followup_round??next.round : null,
      overdue_since:row.status==="scheduled" && next?.due_at != null && next.due_at<now ? next.due_at : null,
      revision:row.revision,editable:Boolean(row.schedule_json) && ["scheduled","paused"].includes(row.status),
      steps:steps.map(({kind,content,status,reason,due_at,confirmed_at,seq,round,followup_round}) => ({kind,content,status,reason,due_at,confirmed_at,seq,round:followup_round??round}))};
    });
}

export function conversationRecontactStatus(db: DatabaseSync, deviceCode: string, customerId: number) {
  const now = Date.now();
  const conversation = db.prepare(`SELECT c.id FROM agent_conversations c
    JOIN bridge_devices b ON b.device_code=c.device_code AND b.tenant_id=c.tenant_id
    WHERE c.device_code=? AND c.customer_id=?`).get(deviceCode,customerId);
  if (!conversation) return;
  const target = recontactTarget(db,Number(conversation.id),0,now,"auto",true);
  if (!target || (!db.prepare("SELECT 1 FROM recontact_rules WHERE position_id=?").get(target.position_id)
    && !liveOpeningRecontact(db,target.position_id,deviceCode))) return;
  const inbound = db.prepare("SELECT source_event_id FROM agent_messages WHERE id=?").get(target.baseline_inbound_id);
  const anchor = inbound?.source_event_id && db.prepare(`SELECT a.delivered_at,a.consumed,a.cycle_id,a.stage,t.delivery_status
    FROM recontact_anchors a LEFT JOIN agent_execution_trace t ON t.trace_id=a.trace_id
    WHERE a.device_code=? AND a.account_id=? AND a.contact_id=? AND a.position_id=? AND a.inbound_source=?
      AND a.provider=? AND a.mode_generation=?
    ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1`)
    .get(deviceCode,target.account_id,target.contact_id,target.position_id,inbound.source_event_id,target.provider,target.mode_generation);
  const job = db.prepare(`SELECT * FROM recontact_jobs WHERE conversation_id=? AND device_code=? AND account_id=?
    AND position_id=? AND provider=? AND mode_generation=? AND baseline_inbound_id=? AND source='auto' AND stage<>'interview_reminder'
    ORDER BY id DESC LIMIT 1`).get(target.id,deviceCode,target.account_id,target.position_id,target.provider,target.mode_generation,
      target.baseline_inbound_id) as unknown as Job | undefined;
  if (job) {
    const next = jobSteps(db,job.id).find(step=>["pending","queued","unknown","failed"].includes(step.status));
    const active = job.status==="scheduled" || job.status==="sending";
    return { status:job.status, reason:job.stop_reason || job.reason, due_at:active ? job.due_at : null,
      round:next ? next.followup_round??next.round : null };
  }
  if (anchor && !anchor.consumed && anchor.delivered_at && Number(anchor.delivered_at)<now-ANCHOR_RECOVERY_MS)
    return {status:"expired",reason:FOLLOWUP_EXPIRED,due_at:null,round:null};
  let reason = target.reason;
  if (!reason && anchor && anchor.stage==="recruitment_opening" && !liveOpeningRecontact(db,target.position_id,deviceCode))
    reason = "开场复聊规则已停用或开场已变更";
  if (!reason && anchor && !anchor.consumed && anchor.delivered_at && anchor.cycle_id && activeJob(db,target))
    reason = WAITING_ON_PREVIOUS_FOLLOWUP;
  if (!reason && anchor && !anchor.delivered_at)
    reason = anchor.stage==="recruitment_opening" ? "开场定位卡待核对"
      : anchor.delivery_status==="failed" ? "原回复发送失败" : "原回复尚未确认发出";
  if (!reason && anchor) reason = anchor.consumed ? "本轮已核对，未形成复聊排期" : "等待复聊排期";
  return {status:"unplanned",reason:reason || "本轮未记录到地址答复或面试邀约的复聊触发",due_at:null,round:null};
}

export function reviewRecontactJob(db:DatabaseSync,id:number,scope:UserScope,resolution:"sent"|"not_sent"|"cancel"):boolean {
  db.exec("SAVEPOINT recontact_review");
  try {
    const result=applyReview(db,id,scope,resolution);
    db.exec("RELEASE recontact_review");
    return result;
  } catch(error) {
    db.exec("ROLLBACK TO recontact_review; RELEASE recontact_review");
    throw error;
  }
}

export type RecontactTaskEdit = { action:"edit"|"pause"|"resume"; revision:number;
  steps?:Array<{seq:number;due_at:number;text:string}> };

/** Only idle tasks can be edited. SAVEPOINT also protects against claim/edit races. */
export function manageRecontactJob(db:DatabaseSync,id:number,scope:UserScope,input:RecontactTaskEdit,now=Date.now()):boolean {
  db.exec("SAVEPOINT recontact_edit");
  try {
    const job=getJob(db,id);
    if (!job || job.tenant_id!==recontactTenant(db,scope) || !canAccessDevice(scope,job.device_code)
      || !recontactPositions(db,scope).some(p=>p.id===job.position_id) || job.revision!==input.revision
      || !["scheduled","paused"].includes(job.status)) {
      db.exec("RELEASE recontact_edit"); return false;
    }
    const steps=jobSteps(db,id), before=JSON.stringify({job,steps});
    if (input.action==="pause") {
      if(job.status!=="scheduled") {db.exec("RELEASE recontact_edit");return false;}
      db.prepare("UPDATE recontact_jobs SET status='paused',reason='运营暂停',revision=revision+1 WHERE id=?").run(id);
    } else {
      const reason=currentReason(db,job,now);
      if (reason) {db.exec("RELEASE recontact_edit");return false;}
      if (input.action==="resume") {
        if(job.status!=="paused") {db.exec("RELEASE recontact_edit");return false;}
        db.prepare("UPDATE recontact_jobs SET status='scheduled',next_check_at=0,reason='',revision=revision+1 WHERE id=?").run(id);
      } else {
        if(!job.schedule_json || !input.steps?.length || input.steps.length>3) throw new Error("只能调整未发送的定时文字任务");
        const pending=steps.filter(s=>s.status==="pending");
        if(input.steps.length!==pending.length || new Set(input.steps.map(s=>s.seq)).size!==pending.length)
          throw new Error("待发送轮次已变化，请刷新");
        const ordered=[...input.steps].sort((a,b)=>a.seq-b.seq);
        for (const [index,edit] of ordered.entries()) {
          const step=pending.find(s=>s.seq===edit.seq);
          if(!step || step.kind!=="text" || !Number.isSafeInteger(edit.due_at) || edit.due_at<now
            || edit.due_at>now+7*DAY || typeof edit.text!=="string" || !edit.text.trim() || edit.text.length>2000
            || /【(?:图片|视频|文件)[:：]/.test(edit.text) || (index>0 && edit.due_at<=ordered[index-1].due_at))
            throw new Error("请填写未来7天内递增的发送时间和有效文字");
          const window=timing(db,job);
          if(nextWindow(edit.due_at,window.start,window.end)!==edit.due_at) throw new Error("发送时间须在该任务允许时段内");
          db.prepare("UPDATE recontact_steps SET content=?,value=?,payload=?,due_at=? WHERE job_id=? AND seq=? AND status='pending'")
            .run(edit.text.trim(),edit.text.trim(),edit.text.trim(),edit.due_at,id,edit.seq);
        }
        db.prepare("UPDATE recontact_jobs SET due_at=?,next_check_at=0,reason='',revision=revision+1 WHERE id=?").run(ordered[0].due_at,id);
      }
    }
    db.prepare("INSERT INTO recontact_task_changes(job_id,operator_id,action,before_json,after_json,created_at) VALUES (?,?,?,?,?,?)")
      .run(id,scope.userId,input.action,before,JSON.stringify({job:getJob(db,id),steps:jobSteps(db,id)}),now);
    db.exec("RELEASE recontact_edit");return true;
  } catch(error) {db.exec("ROLLBACK TO recontact_edit; RELEASE recontact_edit");throw error;}
}

function applyReview(db:DatabaseSync,id:number,scope:UserScope,resolution:"sent"|"not_sent"|"cancel"):boolean {
  const job=getJob(db,id);
  if (!job || job.tenant_id!==recontactTenant(db,scope) || !canAccessDevice(scope,job.device_code)) return false;
  if (!scope.isAdmin && !recontactPositions(db,scope).some(position=>position.id===job.position_id)) return false;
  const now=Date.now();
  if (resolution==="cancel" && ["scheduled","paused","failed","unknown"].includes(job.status)) { cancelJob(db,job,"人工取消"); return true; }
  if (!["unknown","failed"].includes(job.status) || resolution==="cancel") return false;
  const step=jobSteps(db,id).find(s=>s.status==="unknown"||s.status==="failed");
  if (!step || (resolution==="sent" && step.status!=="unknown")) return false;
  const target=recontactTarget(db,job.conversation_id,0,now,job.source,Boolean(job.schedule_json));
  if (target && activeJob(db,target,job.id)) return false;
  const current=currentReason(db,job,now);
  const reason=current === WAITING_ON_REPLY ? "" : current;
  if (resolution==="sent") {
    if (job.cycle_id) db.prepare("UPDATE recontact_interview_cycles SET last_sent_at=? WHERE id=?").run(now,job.cycle_id);
    db.prepare("UPDATE recontact_steps SET status='sent',reason='人工核对已发送',confirmed_at=? WHERE job_id=? AND seq=?").run(now,id,step.seq);
    if (reason && jobSteps(db,job.id).some(s=>s.status==="pending")) cancelJob(db,job,reason);
    else advance(db,job,step.seq,now);
  } else {
    if (reason) throw new RecontactReviewConflict(reason);
    if (expiredFollowup(job,step,now)) throw new RecontactReviewConflict(FOLLOWUP_EXPIRED);
    if (job.cycle_id && !db.prepare("SELECT 1 FROM recontact_interview_cycles WHERE id=? AND attempts<max_sends").get(job.cycle_id))
      throw new RecontactReviewConflict("本次邀约已达到发送尝试上限，无法重新排队");
    if (step.status === "unknown" && step.command_id
      && !db.prepare("SELECT 1 FROM bridge_commands WHERE id=? AND receipt_at IS NOT NULL").get(step.command_id))
      throw new RecontactReviewConflict("尚未收到客户端本次执行回执，暂不能重新排队");
    db.prepare("UPDATE recontact_steps SET status='pending',reason='',command_id=NULL WHERE job_id=? AND seq=?").run(id,step.seq);
    db.prepare("UPDATE recontact_jobs SET status='scheduled',reason='',due_at=?,next_check_at=0 WHERE id=?").run(now,id);
  }
  return true;
}
