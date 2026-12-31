import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { resolveDeviceInviteGroup, deviceInviteGroupBinding, ensureGroupConversation } from "../../shared/invite-group.js";
import { interviewLocation } from "../../shared/interview-location.js";
import { normalizePositionFacts } from "../../shared/position-facts.js";
import { devicePositionId } from "../../shared/device-factories.js";
import type { DeviceBridgeStore } from "../messaging/device-bridge.js";
import { isDirectRecipient } from "../messaging/recipient-binding.js";
import { deviceReplyProvider } from "../dify/dify-reply.js";
import { replyModePending } from "../dify/reply-mode-transition.js";
import { appointmentConsentSignal, appointmentSlotFromPrompt, appointmentTime, asksBothToAttend, dateCandidates, inboundSource, isUnrelatedAppointmentQuestion, recentAgentAppointment } from "./appointment-consent.js";
import { conversationAttachments } from "./conversation-attachments.js";
import { LOCAL_REPLY_HELD, recontactTarget, recoveryNavigation, type RecontactTarget } from "../recontact/recontact.js";
import { interviewSchedule, validateInterview } from "../dify/dify-interview.js";
import { allowedPoints, pointToMinutes } from "./interview-time-guard.js";
import { attendanceReply, saveMultiApplicantRegistration, submittedPair, type MultiApplicantScope } from "./multi-applicant-registration.js";
import { appointmentSettings, pendingAppointmentNotice, privateAppointmentNotice, renderTemplate } from "./appointment-dispatch.js";
import { buildArchiveNoticeLine, groupNoticeAlreadyQueued, markGroupNoticeQueued } from "./archive-notify.js";
import { oldCustomerPolicy } from "./old-customers.js";
import { accountPaused } from "./reply-owner.js";
import { registrationFieldsOnly } from "./recruitment-acknowledgement.js";

const sameText = (value: unknown) => String(value ?? "").normalize("NFKC").replace(/\s+/gu, "");
const appointmentKey = (session: string) => "group-notify:" + session;

function groupAlreadyContainsRegistration(db: DatabaseSync, group: string, phone: string, since: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM agent_messages m JOIN bridge_contacts c USING(device_code,customer_id)
    WHERE c.contact_id=? AND m.direction='outbound' AND m.status='sent' AND julianday(m.created_at)>=julianday(?)
      AND instr(replace(replace(m.content,' ',''),'-',''),?)>0 LIMIT 1`).get(group,since,phone));
}

/** last_turn_id can advance past the submission when we ask both people to confirm. */
function submittedForm(db: DatabaseSync, scope: MultiApplicantScope, customer: number, through: number) {
  const rows = db.prepare(`SELECT id,content,direction,created_at FROM agent_messages
    WHERE device_code=? AND customer_id=? AND id<=? AND julianday(created_at)>=julianday('now','-1 day')
    ORDER BY id DESC LIMIT 30`).all(scope.code, customer, through);
  const index = rows.findIndex(row => row.direction === "inbound" && /\d{11}/u.test(String(row.content).normalize("NFKC")));
  if (index < 0) return;
  const last = rows[index], previous = rows[index + 1];
  if (previous?.direction === "inbound" && /\d{11}/u.test(String(previous.content).normalize("NFKC"))) {
    const gap = Date.parse(String(last.created_at)) - Date.parse(String(previous.created_at));
    if (!(gap >= 0 && gap <= 120_000)) return;
    return { start: previous, end: last, content: previous.content + "\n" + last.content };
  }
  return { start: last, end: last, content: String(last.content) };
}

function jobQuestion(text: string) {
  if (isUnrelatedAppointmentQuestion(text)) return true;
  if (/^(?:没收到|没发过来|没看到|(?:工作|车间|宿舍)?(?:视频|照片|图片)发一下)[。!！]?$/u.test(text)) return true;
  if (/面试|报名|预约|时间|到场|到厂|明天|后天|不能|不去|不来|不想|不过去|不参加|不行|不了|算了|别|如果|要是|再说|考虑|再看|确定|再定/u.test(text)) return false;
  return /体检|纹身|白班|夜班|两班倒|短期工|长期工|小时工|[干做]多久|[干做].{1,4}个月|搬东西|搬重物|视频|照片|吃饭|餐费/u.test(text)
    && /吗|么|呢|多久|多少|[?？]/u.test(text);
}

/** Replay only observed turns between the original two-person form and the delivered appointment. */
function jointAcceptance(db: DatabaseSync, scope: MultiApplicantScope, customer: number, start: number,
  formEnd: number, date: string, time: string, hours: string) {
  const messages = db.prepare(`SELECT m.id,m.content,m.direction,m.status,m.wecom_inbound_id,m.source_event_id,i.event_id inbound,
      date(m.created_at,'+8 hours') day, o.event_id,
      json_extract(t.reply_json,'$.messages[0].content') delivered,
      CASE WHEN json_type(t.reply_json,'$.appointment_delivery')='object'
        THEN json_extract(t.reply_json,'$.appointment_delivery') END plan
    FROM agent_messages m
    LEFT JOIN bridge_inbound i ON i.device_code=m.device_code AND i.event_id=?||':'||m.wecom_inbound_id
    LEFT JOIN bridge_outbound o ON o.device_code=m.device_code AND o.contact_id=? AND o.source_event_id=m.source_event_id
    LEFT JOIN agent_execution_trace t ON t.device_code=m.device_code AND t.session_key=o.contact_id
      AND t.position_id=? AND t.engine='agent' AND t.status='succeeded' AND t.delivery_status='sent'
      AND t.delivery_message_id=o.event_id AND json_valid(t.reply_json)
    WHERE m.device_code=? AND m.customer_id=? AND m.id>=? ORDER BY m.id LIMIT 61`)
    .all(scope.session, scope.session, scope.position, scope.code, customer, start);
  if (messages.length > 60) return;
  const weekday = "日一二三四五六"[new Date(date + "T00:00:00Z").getUTCDay()];
  let joint = false;
  let confirmedTurn = "";
  let lastId = 0n;
  let delivered = false;
  for (const [index, row] of messages.entries()) {
    const incoming = row.direction === "inbound";
    const id = String(incoming ? row.wecom_inbound_id : String(row.event_id).slice(scope.session.length + 1));
    if (!/^\d+$/u.test(id) || BigInt(id) <= lastId) return;
    lastId = BigInt(id);
    const text = String(row.content);
    const previous = messages[index - 1];
    if (!incoming) {
      if (row.status !== "sent" || !String(row.event_id).startsWith(scope.session + ":")) return;
      if (row.plan && text === "[位置]") {
        const plan = JSON.parse(String(row.plan));
        if (!confirmedTurn || plan.turn_id !== confirmedTurn || plan.account_id !== scope.account
            || plan.date !== date || plan.time !== time || plan.text !== previous?.content
            || previous.direction !== "outbound" || messages[index - 2]?.wecom_inbound_id !== confirmedTurn) return;
        delivered = true;
      }
      continue;
    }
    if (!row.inbound || row.status !== "received" || !String(row.source_event_id).startsWith("bridge-inbound:")) return;
    if (Number(row.id) <= formEnd) continue;
    if (/\d{11}|改期|改到|改成|改约|改时间|推迟|提前|换人|换到|只有|就我|只来一|一个人|一人|电话|号码/u.test(text.normalize("NFKC"))
        || ["decline", "tentative"].includes(appointmentConsentSignal(text))) return;
    const prompt = previous.direction === "outbound" && previous.content === previous.delivered ? String(previous.content) : "";
    const affirmative = attendanceReply(text, prompt) === "affirmative";
    const repeatsDay = /^(?:就|就是)?(?:周|星期)([日一二三四五六天])(?:啊|呀|吧)?[。！!]?$/u.exec(text.trim());
    if (joint && !affirmative && !jobQuestion(text) && !/^对[啊呀]$/u.test(text.trim())
        && repeatsDay?.[1].replace("天", "日") !== weekday) return;
    if (delivered) continue;
    if (!affirmative || !prompt || (!joint && !asksBothToAttend(prompt))) continue;
    const slot = appointmentSlotFromPrompt(prompt, String(previous.day), hours);
    if (!slot) continue;
    const exact = slot.date === date && slot.time === time;
    const inRange = slot.configuredRange && slot.date === date && allowedPoints(hours).includes(pointToMinutes(time) ?? -1);
    if (!exact && !inRange) return;
    joint = true;
    if (exact) confirmedTurn = id;
  }
  if (delivered) return confirmedTurn;
}

function recoverMissingCompanionNotices(db: DatabaseSync, code: string, account: string) {
  const rows = db.prepare(`SELECT a.session_key,a.position_id,a.name,a.phone,a.city,a.interview_date,a.interview_time,
      a.interview_address,p.data_json,c.customer_id,m.id,b.contact_id,b.content notice
    FROM agent_multi_applicant_drafts d
    JOIN agent_archive a USING(session_key,position_id)
    JOIN service_positions p ON p.id=a.position_id AND p.status='enabled'
    JOIN agent_conversations c ON c.external_conversation_id=d.session_key AND c.device_code=d.device_code
      AND c.account_id=d.account_id AND c.state='active' AND c.takeover=0 AND c.recruit_status<>'disqualified'
    JOIN bridge_contacts bc ON bc.device_code=d.device_code AND bc.customer_id=c.customer_id AND bc.contact_id=d.session_key
    JOIN agent_messages m ON m.device_code=d.device_code AND m.customer_id=c.customer_id AND m.direction='inbound'
      AND m.wecom_inbound_id=d.last_turn_id
    JOIN bridge_commands b ON b.device_code=d.device_code AND b.idempotency_key='group-notify:'||d.session_key
      AND b.status='succeeded' AND b.simulated=0 AND b.created_at>=d.updated_at
    JOIN bridge_outbound o ON o.device_code=b.device_code AND o.contact_id=b.contact_id AND o.event_id=b.message_id
    WHERE d.device_code=? AND d.account_id=? AND d.updated_at>=? AND d.accepted_date='' AND json_valid(d.people_json)
      AND json_valid(p.data_json) AND b.message_id LIKE b.contact_id||':%'
      AND a.interview_confirmed=1 AND a.group_notified=1 AND COALESCE(a.arrival_status,'')=''
      AND a.interview_date>=date('now','+8 hours')`).all(code, account, Date.now() - 86_400_000);
  if (!rows.length || deviceReplyProvider(db, code) !== "agent" || appointmentSettings(db, code).enabled || accountPaused(db, code)) return;
  const group = resolveDeviceInviteGroup(db, code, deviceInviteGroupBinding(db, code));
  const position = devicePositionId(db, code);
  for (const row of rows) {
    const session = String(row.session_key);
    const date = String(row.interview_date), time = String(row.interview_time);
    if (!group || group.conv_id !== row.contact_id || position !== row.position_id || !isDirectRecipient(account, session)
        || !(appointmentTime(date, time) > Date.now()) || oldCustomerPolicy(db, code, session) === "paused") continue;
    const scope = { code, account, session, position };
    const primary = { name: String(row.name), phone: String(row.phone) };
    const form = submittedForm(db, scope, Number(row.customer_id), Number(row.id));
    if (!form) continue;
    const pair = submittedPair(db, scope, form.content, primary);
    const address = String(row.interview_address || "");
    if (!pair || row.notice !== buildArchiveNoticeLine(db, { ...primary, positionId: position,
      interviewDate: date, interviewTime: time, interviewAddress: address })) continue;
    if (groupAlreadyContainsRegistration(db, group.conv_id, pair.other.phone, String(form.start.created_at))
        || db.prepare(`SELECT 1 FROM bridge_commands WHERE contact_id=? AND created_at>=?
          AND instr(replace(replace(content,' ',''),'-',''),?)>0 LIMIT 1`)
          .get(group.conv_id, Date.parse(String(form.start.created_at)), pair.other.phone)) continue;
    const facts = normalizePositionFacts(JSON.parse(String(row.data_json)));
    const turn = jointAcceptance(db, scope, Number(row.customer_id), Number(form.start.id), Number(form.end.id),
      date, time, String(facts.interview_time || ""));
    if (!turn) continue;
    saveMultiApplicantRegistration(db, scope, turn, { people: pair.people, primary, accepted: { date, time }, message: "" },
      { ...primary, city: String(row.city || ""), interview_confirmed: true, interview_date: date, interview_time: time }, address);
  }
}

/** A group can become available after the private booking has already finished. */
export function recoverMissingGroupNotices(db: DatabaseSync, code: string, account: string) {
  recoverMissingCompanionNotices(db, code, account);
  const bookings = db.prepare(`SELECT a.session_key,a.position_id,a.interview_date,a.interview_time,
      a.name,a.phone,a.interview_address,c.customer_id
    FROM agent_archive a JOIN agent_conversations c ON c.external_conversation_id=a.session_key
    JOIN service_positions p ON p.id=a.position_id AND p.status='enabled'
    WHERE c.device_code=? AND c.account_id=? AND c.state='active' AND c.takeover=0
      AND c.recruit_status<>'disqualified' AND COALESCE(a.arrival_status,'')=''
      AND a.interview_confirmed=1 AND a.group_notified=0 AND a.interview_date>=date('now','+8 hours')
      AND a.name<>'' AND length(a.phone)=11 AND a.session_key LIKE 'S:%'
      AND NOT EXISTS (SELECT 1 FROM bridge_commands b WHERE b.idempotency_key='group-notify:'||a.session_key)`).all(code,account);
  if (!bookings.length || deviceReplyProvider(db,code) !== "agent" || appointmentSettings(db,code).enabled
      || accountPaused(db,code)) return;
  const group = resolveDeviceInviteGroup(db,code,deviceInviteGroupBinding(db,code));
  if (!group) return;
  const position = devicePositionId(db,code);
  for (const row of bookings) {
    const session = String(row.session_key);
    const date = String(row.interview_date);
    if (row.position_id !== position || !isDirectRecipient(account,session) || !/^1[3-9]\d{9}$/.test(String(row.phone))
        || groupNoticeAlreadyQueued(db,code,session,date) || oldCustomerPolicy(db,code,session) === "paused") continue;
    const notice = privateAppointmentNotice(db,code,session);
    if (!notice?.location) continue;
    const trace = db.prepare(`SELECT t.delivery_message_id, json_extract(t.reply_json,'$.appointment_delivery') plan,
        i.id inbound_id,i.created_at offer_at,ot.event_id text_id
      FROM agent_execution_trace t
      JOIN agent_messages i ON i.device_code=t.device_code AND i.customer_id=? AND i.direction='inbound'
        AND i.wecom_inbound_id=json_extract(t.reply_json,'$.appointment_delivery.turn_id')
      JOIN bridge_outbound oc ON oc.device_code=t.device_code AND oc.contact_id=t.session_key AND oc.event_id=t.delivery_message_id
      JOIN agent_messages card ON card.device_code=i.device_code AND card.customer_id=i.customer_id AND card.source_event_id=oc.source_event_id
      JOIN agent_messages m ON m.device_code=i.device_code AND m.customer_id=i.customer_id AND m.content=?
      JOIN bridge_outbound ot ON ot.device_code=t.device_code AND ot.contact_id=t.session_key AND ot.source_event_id=m.source_event_id
      WHERE t.device_code=? AND t.session_key=? AND t.position_id=? AND t.engine='agent' AND t.status='succeeded'
        AND t.delivery_status='sent' AND json_valid(t.reply_json) AND i.status='received' AND i.source_event_id LIKE 'bridge-inbound:%'
        AND m.direction='outbound' AND m.status='sent' AND card.direction='outbound' AND card.status='sent' AND card.content='[位置]'
        AND i.id<m.id AND m.id<card.id
        AND NOT EXISTS (SELECT 1 FROM agent_messages later WHERE later.device_code=i.device_code
          AND later.customer_id=i.customer_id AND later.id>i.id AND later.direction='inbound')
      LIMIT 2`).all(row.customer_id,notice.text,code,session,position);
    if (trace.length !== 1) continue;
    const evidence = trace[0];
    const plan = JSON.parse(String(evidence.plan || "{}"));
    if (plan.account_id !== account || plan.date !== date || plan.time !== row.interview_time || plan.text !== notice.text
        || JSON.stringify(plan.location) !== JSON.stringify(notice.location)
        || groupAlreadyContainsRegistration(db,group.conv_id,String(row.phone),String(evidence.offer_at))) continue;
    const content = buildArchiveNoticeLine(db,{name:String(row.name),phone:String(row.phone),positionId:position,
      interviewDate:date,interviewTime:notice.time,interviewAddress:String(row.interview_address || "")});
    const proof = JSON.stringify({kind:"recovered_group_notice", account_id:account, text_id:evidence.text_id,
      card_id:evidence.delivery_message_id,inbound_id:evidence.inbound_id,customer_id:row.customer_id,
      position_id:position,date,time:notice.time,offer_at:evidence.offer_at});
    const customer = ensureGroupConversation(db,code,group.conv_id,group.name);
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!groupNoticeAlreadyQueued(db,code,session,date)) {
        db.prepare(`INSERT INTO bridge_commands(id,device_code,customer_id,contact_id,content,idempotency_key,created_at,attachment_json)
          VALUES (?,?,?,?,?,?,?,?)`).run(randomUUID(),code,customer,group.conv_id,content,appointmentKey(session),Date.now(),proof);
        markGroupNoticeQueued(db,code,session,date,content);
      }
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
}

type WitnessedTurn = {
  id: number; content: string; inbound: number; day: string; created_at: string; stamp: number;
  source_event_id: string; event_id: string; verified_answer: number;
};

/** Only a delivered, single-time arrival instruction can replace an empty calendar entry. */
function witnessedSlot(notice: WitnessedTurn) {
  const text = sameText(notice.content);
  const match = /^面试(?:时间|安排)(?:是|为|在|:)?((?:\d{4}年)?\d{1,2}月\d{1,2}[号日]|\d{1,2}号|[这本下](?:周|星期)[一二三四五六日天]|今天|明天|后天)((?:上午|中午|下午|早上)?\d{1,2}(?:点(?:半|\d{1,2}分)?|:\d{2}))(?=带|请|记得|准时|到|[,。])/u.exec(text);
  if (!match || !/(?:到|在)(?:达|了)?(?:工?厂|正大门)|带(?:上)?身份证/u.test(text)
      || /取消|改期|改到|或者|可能|如果|待定|不用来|不要来|别来|吗|[?？]/u.test(text)) return;
  const dates = dateCandidates(text, notice.day);
  const [date] = dateCandidates(match[1], notice.day);
  const minutes = pointToMinutes(match[2]);
  if (!date || dates.size !== 1 || minutes === null || allowedPoints(text).length !== 1) return;
  return { date, time: String(Math.floor(minutes / 60)).padStart(2,"0") + ":" + String(minutes % 60).padStart(2,"0") };
}

function witnessedRegistration(db: DatabaseSync, target: RecontactTarget, name: string, phone: string, now: number) {
  const {device_code: code, customer_id: customer, contact_id: session} = target;
  const rows = db.prepare(`SELECT m.id,m.content,m.direction='inbound' inbound,m.created_at,date(m.created_at,'+8 hours') day,
      unixepoch(m.created_at) stamp,m.source_event_id,coalesce(b.event_id,i.event_id) event_id,
      EXISTS (SELECT 1 FROM bridge_commands k WHERE k.device_code=m.device_code AND k.contact_id=b.contact_id
        AND k.message_id=b.event_id AND k.idempotency_key LIKE 'held-question:%' AND k.content=m.content
        AND k.status='succeeded' AND k.simulated=0 AND k.receipt_at IS NOT NULL) verified_answer
    FROM agent_messages m
    LEFT JOIN bridge_outbound b ON m.direction='outbound' AND m.status='sent' AND b.device_code=m.device_code
      AND b.contact_id=? AND b.source_event_id=m.source_event_id
    LEFT JOIN bridge_inbound i ON m.direction='inbound' AND m.status='received' AND i.device_code=m.device_code
      AND i.event_id=?||':'||m.wecom_inbound_id
    WHERE m.device_code=? AND m.customer_id=? AND m.tenant_id=? AND julianday(m.created_at)>=julianday(?)
    ORDER BY julianday(m.created_at) DESC,m.id DESC LIMIT 61`)
    .all(session,session,code,customer,target.tenant_id,new Date(now - 7 * 86_400_000).toISOString()) as unknown as WitnessedTurn[];
  const history = rows.reverse();
  const forms = history.filter(row => row.inbound && /1[3-9]\d{9}/u.test(sameText(row.content)));
  if (forms.length !== 1 || history.length > 60) return;
  const phoneIndex = history.indexOf(forms[0]);
  const split = !forms[0].content.includes(name);
  const start = split ? phoneIndex - 1 : phoneIndex;
  const form = history[start];
  if (!form?.inbound || forms[0].stamp - form.stamp > 120) return;
  const fields = history.slice(start,phoneIndex + 1).map(row => row.content).join("\n");
  if (!fields.includes(name) || !fields.includes(phone) || !registrationFieldsOnly(fields,name,phone)) return;
  const turns = history.slice(start);
  const notice = history[phoneIndex + 1];
  if (!notice || notice.inbound || notice.stamp - form.stamp > 3600 || notice.stamp * 1000 > now - 60_000) return;
  const slot = witnessedSlot(notice);
  if (!slot) return;
  let previous = 0n;
  let accepted = false;
  let card: WitnessedTurn | undefined;
  let lastInbound = 0;
  for (const row of turns) {
    const id = row.event_id?.slice(session.length + 1);
    if (!row.event_id?.startsWith(session + ":") || !/^\d+$/u.test(id) || BigInt(id) <= previous) return;
    previous = BigInt(id);
    if (row.inbound) {
      if (row.source_event_id !== inboundSource(code, session, id)) return;
      lastInbound = row.id;
    }
    if (row === form || row === forms[0] || row === notice || row.verified_answer) continue;
    const text = sameText(row.content);
    if (!row.inbound && (text === "[位置]" || text.startsWith("[位置卡]")) && !card) {
      card = row;
      continue;
    }
    if (row.inbound && appointmentConsentSignal(text.replace(/^[哦噢]+/u,"")) === "ack") {
      accepted = true;
      continue;
    }
    // An intervening change of plans, opaque media or unrelated acknowledgement is not consent.
    if (/改期|改到|取消|不来|不去|不用|别来|不约|暂时|没空|下次|再说|不行|去不了|来不了|面试|时间待定|[0-9]{7}/u.test(text)) return;
    if (!row.inbound && !accepted && /招聘|再招|找找其他/u.test(text)) {
      // A qualified invitation alone is insufficient. Require a subsequent explicit registration statement.
      if ([...dateCandidates(text,row.day)].some(day => day !== slot.date) && /到厂|过来|面试/u.test(text)) return;
      if (!turns.some(item => !item.inbound && item.id > row.id && /^(?:我这边)?给你登记报名了[。!！]?$/u.test(item.content))) return;
      continue;
    }
    if (!accepted) return;
    if (!row.inbound && /^(?:\[引用\]|(?:我这边)?给你登记报名了[。!！]?)$/u.test(text)) continue;
    if (!/请假|工作时间|上班|双休|单休|做六休一|工资|工价|倒班|白班|夜班/u.test(text)
        || /报名|到厂|考虑|如果不|不要|不想|不做|不干|换|[年月号]|明天|后天/u.test(text)) return;
  }
  // A completed form followed by a firm arrival notice needs no additional acknowledgement.
  if ((!accepted && lastInbound !== forms[0].id) || lastInbound !== target.baseline_inbound_id) return;
  return { ...slot, form, notice, card };
}

/** Called from the idle claim savepoint. Reserve a single card, then require its private-chat observation. */
export function nextWitnessedAppointment(db: DatabaseSync, code: string, now: number, supportsAnchor = false) {
  const hour = new Date(now + 8 * 3600_000).getUTCHours();
  if (hour < 9 || hour >= 21 || accountPaused(db,code) || appointmentSettings(db,code).enabled) return;
  const rows = db.prepare(`SELECT c.id,a.session_key,a.name,a.phone,a.position_id,p.data_json
    FROM agent_conversations c JOIN bridge_devices b USING(device_code,account_id,tenant_id)
    JOIN agent_archive a ON a.session_key=c.external_conversation_id
    JOIN service_positions p ON p.id=a.position_id AND p.tenant_id=c.tenant_id AND p.status='enabled'
    WHERE c.device_code=? AND c.state='active' AND c.takeover=0 AND a.group_notified=0 AND a.interview_confirmed=0
      AND a.interview_date='' AND a.interview_time='' AND a.name<>'' AND length(a.phone)=11
      AND coalesce(a.arrival_status,'')='' AND a.dify_device_code='' AND json_valid(p.data_json)
      AND julianday(c.last_msg_at)>=julianday(?)
      AND NOT EXISTS (SELECT 1 FROM agent_multi_applicant_drafts d WHERE d.session_key=a.session_key)
      AND NOT EXISTS (SELECT 1 FROM bridge_commands k WHERE k.device_code=c.device_code AND
        (k.idempotency_key='group-notify:'||a.session_key OR
         (k.contact_id=a.session_key AND k.status IN ('claimed','queued','unknown'))))`)
    .all(code,new Date(now - 7 * 86_400_000).toISOString());
  if (!rows.length) return;
  const binding = deviceInviteGroupBinding(db, code);
  const group = binding.startsWith("R:") && resolveDeviceInviteGroup(db, code, binding);
  if (!group) return;
  for (const row of rows) {
    const target = recontactTarget(db,Number(row.id),0,now);
    if (!target || target.provider !== "agent" || target.position_id !== row.position_id
        || target.contact_id !== row.session_key || target.inbound_at > now - 30_000) continue;
    const { account_id, contact_id: session, customer_id, position_id } = target;
    if (target.reason) {
      if (target.reason !== LOCAL_REPLY_HELD) continue;
      // A blocked text answer is independent of the missing card. Never replay that text.
      const blocked = db.prepare(`SELECT json_extract(j.value,'$.state') state,json_extract(j.value,'$.error') error,
          json_extract(j.value,'$.reply_preview') preview
        FROM client_reply_queue q JOIN json_each(q.items_json) j
        JOIN agent_messages m ON m.id=? AND m.wecom_inbound_id=json_extract(j.value,'$.message_id')
        WHERE q.device_code=? AND q.account_id=? AND json_extract(j.value,'$.conv_id')=?`)
        .get(target.baseline_inbound_id,code,account_id,session);
      if (!blocked || !blocked.preview || /位置|定位/u.test(String(blocked.preview))
          || !(blocked.state === "held" && blocked.error === "发送前无法核对企微当前会话，已保留待回复记录"
            || blocked.state === "unknown" && blocked.error === "回复步骤超过恢复时限或发送条件已变化")) continue;
    }
    const name = String(row.name).trim(), phone = String(row.phone);
    if (!/^1[3-9]\d{9}$/u.test(phone)) continue;
    const verified = witnessedRegistration(db,target,name,phone,now);
    if (!verified) continue;
    const { date,time,form,notice,card } = verified;
    const facts = normalizePositionFacts(JSON.parse(String(row.data_json)));
    const point = Array.isArray(facts.interview_points) && facts.interview_points.length === 1
      ? interviewLocation(facts.interview_points[0]) : null;
    if (!point) continue;
    const schedule = interviewSchedule(db,position_id,facts);
    if ("error" in validateInterview(db,position_id,schedule,date,time,point.name,new Date(now))
        || groupNoticeAlreadyQueued(db,code,session,date)
        || groupAlreadyContainsRegistration(db,group.conv_id,phone,form.created_at)
        || db.prepare(`SELECT 1 FROM bridge_commands WHERE device_code=? AND contact_id=? AND created_at>=?
          AND instr(replace(replace(content,' ',''),'-',''),?)>0`).get(code,group.conv_id,form.stamp*1000,phone)) continue;
    const key = "observed-appointment:" + notice.id + ":location";
    if (!card) {
      const navigation = recoveryNavigation(db, target, key, now, supportsAnchor, notice);
      if (!navigation) continue;
      const asset = conversationAttachments(db,code).find(item => item.kind === "location" && item.location.name === point.name
        && item.location.address === point.address && item.location.lat === point.lat && item.location.lng === point.lng);
      if (asset) return { target, key:navigation.key, prompt:"[位置卡] " + point.name,
        attachment:{ ...asset, account_id, recovery_anchor:navigation.recovery_anchor }, after:null };
      continue;
    }
    const previous = db.prepare(`SELECT message_id,status,simulated,receipt_at,attachment_json FROM bridge_commands
      WHERE device_code=? AND contact_id=? AND customer_id=? AND idempotency_key IN (?,?)
      ORDER BY created_at DESC LIMIT 1`).get(code,session,customer_id,key,key + ":history");
    if (!previous && (card.content !== "[位置]" || card.stamp - notice.stamp > 120)) continue;
    if (previous) {
      const attachment = JSON.parse(String(previous.attachment_json));
      if (previous.status !== "succeeded" || previous.simulated || !previous.receipt_at
          || previous.message_id !== card.event_id || attachment.account_id !== account_id
          || attachment.location?.name !== point.name || attachment.location?.address !== point.address
          || attachment.location?.lat !== point.lat || attachment.location?.lng !== point.lng) continue;
    }
    const content = buildArchiveNoticeLine(db,{name,phone,positionId:position_id,interviewDate:date,interviewTime:time,
      interviewAddress:point.address});
    const proof = JSON.stringify({kind:"recovered_group_notice",account_id,text_id:notice.event_id,card_id:card.event_id,
      inbound_id:target.baseline_inbound_id,customer_id,position_id,date,time,offer_at:form.created_at,point:point.name});
    const customer = ensureGroupConversation(db,code,group.conv_id,group.name);
    db.prepare(`UPDATE agent_archive SET interview_date=?,interview_time=?,interview_confirmed=1,
      interview_point=?,interview_address=?,updated_at=CURRENT_TIMESTAMP WHERE session_key=?`)
      .run(date,time,point.name,point.address,session);
    db.prepare(`INSERT INTO bridge_commands(id,device_code,customer_id,contact_id,content,idempotency_key,created_at,attachment_json,tenant_id)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(randomUUID(),code,customer,group.conv_id,content,appointmentKey(session),now,proof,target.tenant_id);
    markGroupNoticeQueued(db,code,session,date,content);
    return;
  }
}

/** Continue one step of an unanswered, witnessed attendance turn. Called inside the idle claim savepoint. */
export function nextSkippedConfirmation(db: DatabaseSync, bridge: DeviceBridgeStore, code: string, now: number) {
  const hour = new Date(now + 8 * 3600_000).getUTCHours();
  if (hour < 9 || hour >= 21) return;
  const candidates = db.prepare(`SELECT c.id,a.session_key,a.position_id,a.phone,p.data_json
    FROM agent_conversations c JOIN bridge_devices b USING(device_code,account_id,tenant_id)
    JOIN agent_archive a ON a.session_key=c.external_conversation_id
    JOIN service_positions p ON p.id=a.position_id AND p.status='enabled'
    WHERE c.device_code=? AND c.state='active' AND c.takeover=0 AND a.interview_confirmed=0 AND a.group_notified=0
      AND COALESCE(a.arrival_status,'')='' AND a.interview_date>=? AND a.interview_time<>'' AND a.name<>'' AND length(a.phone)=11
      AND NOT EXISTS (SELECT 1 FROM agent_multi_applicant_drafts v WHERE v.device_code=c.device_code
        AND v.account_id=c.account_id AND v.session_key=a.session_key)
      AND NOT EXISTS (SELECT 1 FROM bridge_commands k WHERE k.device_code=c.device_code AND k.contact_id=a.session_key
        AND k.status IN ('claimed','queued','unknown'))
      AND NOT EXISTS (SELECT 1 FROM bridge_commands g WHERE g.idempotency_key='group-notify:'||a.session_key)
      AND EXISTS (SELECT 1 FROM agent_execution_trace t WHERE t.session_key=a.session_key AND t.device_code=c.device_code
        AND t.position_id=a.position_id AND t.engine='agent' AND t.status='succeeded' AND t.delivery_status=''
        AND julianday(t.created_at)>=julianday(?) AND json_valid(t.reply_json) AND json_extract(t.reply_json,'$.skip')=1)`)
    .all(code, new Date(now).toISOString().slice(0,10), new Date(now - 86_400_000).toISOString());
  if (!candidates.length || appointmentSettings(db, code).enabled || accountPaused(db, code)) return;
  const binding = deviceInviteGroupBinding(db, code);
  const group = binding.startsWith("R:") && resolveDeviceInviteGroup(db, code, binding);
  if (!group) return;
  for (const row of candidates) {
    const target = recontactTarget(db, Number(row.id), 0, now);
    if (!target || target.reason || target.provider !== "agent" || target.position_id !== row.position_id
        || target.contact_id !== row.session_key || !/^1[3-9]\d{9}$/u.test(String(row.phone))
        || now - target.inbound_at > 86_400_000 || now - target.inbound_at < 30_000) continue;
    const { contact_id: session, customer_id: customer, account_id, position_id: position, baseline_inbound_id: id } = target;
    const notice = pendingAppointmentNotice(db, code, session);
    if (!notice?.location || groupNoticeAlreadyQueued(db, code, session, notice.date)) continue;
    const messages = db.prepare(`SELECT m.id,m.direction,m.content,m.status,m.wecom_inbound_id,m.source_event_id,m.created_at,o.event_id
      FROM agent_messages m LEFT JOIN bridge_outbound o ON o.device_code=m.device_code AND o.contact_id=?
        AND o.source_event_id=m.source_event_id
      WHERE m.device_code=? AND m.customer_id=? AND m.tenant_id=?
      ORDER BY julianday(m.created_at) DESC,m.id DESC LIMIT 5`).all(session,code,customer,target.tenant_id);
    const index = messages.findIndex(m => m.id === id);
    if (index < 0 || index > 2) continue;
    const [answer, card, offer] = messages.slice(index);
    if (answer.status !== "received" || answer.source_event_id !== inboundSource(code, session, String(answer.wecom_inbound_id))
        || !["好","好的","可以","行","没问题"].includes(String(answer.content))
        || card?.content !== "[位置]" || !card.event_id || !offer?.event_id
        || !/(?:常规|临时)场次/u.test(String(offer.content)) || !/能到厂面试吗[？?]$/u.test(String(offer.content))
        || !String(offer.content).includes(notice.location.name) || asksBothToAttend(String(offer.content))
        || groupAlreadyContainsRegistration(db, group.conv_id, String(row.phone), String(offer.created_at))) continue;
    const traces = db.prepare(`SELECT request_text,delivery_status,delivery_message_id,reply_json,julianday(created_at)>=julianday(?) AS after_answer
      FROM agent_execution_trace WHERE device_code=? AND session_key=? AND position_id=? AND engine='agent'
        AND status='succeeded' ORDER BY julianday(created_at) DESC,rowid DESC LIMIT 2`)
      .all(answer.created_at,code,session,position);
    const [skip, sent] = traces;
    if (!sent || !skip.after_answer || skip.request_text !== answer.content || skip.delivery_status || skip.delivery_message_id
        || sent.delivery_status !== "sent" || sent.delivery_message_id !== card.event_id) continue;
    if (!db.prepare("SELECT json_valid(?) AND json_valid(?) AS valid").get(skip.reply_json,sent.reply_json)?.valid) continue;
    const skipped = JSON.parse(String(skip.reply_json));
    const reply = JSON.parse(String(sent.reply_json));
    const point = interviewLocation(reply?.location_card);
    if (skipped?.skip !== true || skipped.messages?.length !== 0 || skipped.handoff || skipped.done
        || reply?.messages?.length !== 1 || reply.messages[0]?.content !== offer.content
        || !point || point.name !== notice.location.name || point.address !== notice.location.address
        || point.lat !== notice.location.lat || point.lng !== notice.location.lng) continue;
    const facts = normalizePositionFacts(JSON.parse(String(row.data_json)));
    const hours = String(facts.interview_time || facts.interview_time_text || "");
    const schedule = interviewSchedule(db,position,{interview_time:hours});
    const consent = recentAgentAppointment(db,code,session,String(answer.wecom_inbound_id),[String(offer.content)],hours);
    if (!consent?.immediate || consent.arrivalInstruction || consent.date !== notice.date || consent.time !== notice.time
        || schedule.points.length !== 1 || "error" in validateInterview(db,position,schedule,notice.date,notice.time,point.name,new Date(now))) continue;
    const asset = conversationAttachments(db,code).find(item => item.kind === "location" && item.location.name === point.name
      && item.location.address === point.address && item.location.lat === point.lat && item.location.lng === point.lng);
    if (!asset) continue;
    const key = "skipped-appointment:" + id;
    const previous = db.prepare(`SELECT id,content,message_id,status,simulated,receipt_at,attachment_json FROM bridge_commands
      WHERE device_code=? AND contact_id=? AND customer_id=? AND idempotency_key=?`);
    const text = previous.get(code,session,customer,key + ":text");
    if (!text && index === 0) return { target, key:key + ":text", prompt:notice.text, attachment:{kind:"text", account_id}, after:null };
    if (!text || index === 0 || text.status !== "succeeded" || text.simulated || !text.receipt_at
        || text.message_id !== messages[index-1].event_id || text.content !== notice.text || messages[index-1].content !== notice.text
        || JSON.parse(String(text.attachment_json)).account_id !== account_id) continue;
    const location = previous.get(code,session,customer,key + ":location");
    if (!location && index === 1) return { target, key:key + ":location", prompt:"[位置卡] " + point.name,
      attachment:{ ...asset, account_id }, after:String(text.id) };
    if (index === 2 && location?.status === "succeeded" && location.message_id === messages[0].event_id && messages[0].content === "[位置]") {
      reconcileAppointmentGroup(db,bridge,code,session,String(text.id),String(location.id),true);
    }
  }
}

/** Recover a missed group notice only after matching the already delivered private confirmation pair. */
export function recoverAppointmentGroupNotice(db: DatabaseSync, bridge: DeviceBridgeStore, code: string, session: string,
  textId: string, locationId: string) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = reconcileAppointmentGroup(db,bridge,code,session,textId,locationId,false);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function reconcileAppointmentGroup(db: DatabaseSync, bridge: DeviceBridgeStore, code: string, session: string,
    textId: string, locationId: string, invitationHasCard: boolean) {
    const blocked = (detail: string) => ({ detail } as const);
    const device = bridge.status(code);
    const booking = db.prepare(`SELECT a.*,c.customer_id,c.tenant_id AS conversation_tenant,c.takeover,c.recruit_status,c.state,p.data_json
      FROM agent_archive a JOIN agent_conversations c ON c.external_conversation_id=a.session_key AND c.device_code=?
      JOIN bridge_contacts b ON b.device_code=c.device_code AND b.customer_id=c.customer_id AND b.contact_id=a.session_key
      JOIN service_positions p ON p.id=a.position_id AND p.status='enabled'
      WHERE a.session_key=?`).get(code,session);
    if (!device || !isDirectRecipient(device.account_id,session) || !booking || booking.state !== "active" || booking.takeover
      || booking.recruit_status === "disqualified" || booking.arrival_status || deviceReplyProvider(db,code) !== "agent"
      || replyModePending(db,code) || accountPaused(db,code) || oldCustomerPolicy(db,code,session) === "paused"
      || devicePositionId(db,code) !== booking.position_id) return blocked("原企微会话、接待岗位或接管状态已变化。");
    const groupBinding = deviceInviteGroupBinding(db,code);
    const group = groupBinding.startsWith("R:") && resolveDeviceInviteGroup(db,code,groupBinding);
    if (!group) return blocked("当前企微账号的报名群无法核对。");
    const key = appointmentKey(session);
    const existing = db.prepare(`SELECT id,device_code,status,contact_id,simulated,message_id,receipt_at,attachment_json FROM bridge_commands
      WHERE idempotency_key=? OR substr(idempotency_key,1,length(?)+1)=?||':' OR idempotency_key IN (
        SELECT 'dify-group-notify:'||session_key FROM agent_archive WHERE dify_external_session=? AND dify_account_id=?
      )`).all(key,key,key,session,device.account_id);
    const [previous] = existing;
    if (existing.length === 1 && previous.device_code === code && previous.contact_id === group.conv_id && booking.interview_confirmed) {
      const proof = JSON.parse(String(previous.attachment_json || "{}"));
      if (proof.kind === "recovered_group_notice" && proof.account_id === device.account_id && proof.text_id === textId && proof.card_id === locationId
          && (previous.status !== "succeeded" || (!previous.simulated && previous.receipt_at
            && String(previous.message_id).startsWith(group.conv_id + ":")))) {
        return { command_id: String(previous.id), status: String(previous.status) } as const;
      }
    }
    const settings = appointmentSettings(db,code);
    const date = String(booking.interview_date ?? "");
    const time = String(booking.interview_time ?? "");
    const name = String(booking.name ?? "").trim();
    const phone = String(booking.phone ?? "").trim();
    if (existing.length || booking.group_notified || booking.interview_confirmed || settings.enabled
      || !name || !/^1[3-9]\d{9}$/u.test(phone) || !(appointmentTime(date,time) > Date.now())) {
      return blocked("已有通知、预约联动已变更，或档案缺少有效的待确认安排。");
    }

    const receipts = db.prepare(`SELECT c.id,c.content,c.attachment_json,c.after_command_id,c.message_id,m.id AS observed_id
      FROM bridge_commands c
      JOIN bridge_outbound b ON b.device_code=c.device_code AND b.event_id=c.message_id AND b.contact_id=c.contact_id
      JOIN agent_messages m ON m.device_code=c.device_code AND m.source_event_id=b.source_event_id
        AND m.customer_id=c.customer_id AND m.direction='outbound' AND m.status='sent'
      WHERE c.device_code=? AND c.contact_id=? AND c.customer_id=? AND c.id IN (?,?)
        AND c.kind='manual_attachment' AND c.status='succeeded' AND c.receipt_at IS NOT NULL AND c.simulated=0`)
      .all(code,session,booking.customer_id as number,textId,locationId);
    const text = receipts.find(r=>r.id===textId), card = receipts.find(r=>r.id===locationId);
    if (!text || !card || card.after_command_id !== text.id || text.after_command_id
      || ![text,card].every(row => String(row.message_id).startsWith(session + ":"))) return blocked("私聊确认文字和定位卡缺少可匹配的出站回执。");
    const noticeAsset = JSON.parse(String(text.attachment_json || "{}"));
    const locationAsset = JSON.parse(String(card.attachment_json || "{}"));
    const allPoints = normalizePositionFacts(JSON.parse(String(booking.data_json || "{}"))).interview_points;
    const point = Array.isArray(allPoints) && allPoints.length === 1 ? interviewLocation(allPoints[0]) : null;
    const cardPoint = interviewLocation(locationAsset.location);
    if (!point || !cardPoint || noticeAsset.kind !== "text" || locationAsset.kind !== "location"
      || noticeAsset.account_id !== device.account_id || locationAsset.account_id !== device.account_id
      || point.name !== cardPoint.name || point.address !== cardPoint.address || point.lng !== cardPoint.lng || point.lat !== cardPoint.lat) {
      return blocked("已发定位卡无法与当前岗位的唯一面试点核对。");
    }

    const recent = db.prepare(`SELECT id,direction,status,content,created_at,source_event_id,julianday(created_at) AS stamp
      FROM agent_messages WHERE device_code=? AND customer_id=? ORDER BY julianday(created_at) DESC,id DESC LIMIT 5`)
      .all(code,booking.customer_id as number);
    const [latestCard,latestText,inbound] = recent;
    const invitation = recent[invitationHasCard ? 4 : 3];
    if (latestCard?.id !== card.observed_id || latestText?.id !== text.observed_id || inbound?.direction !== "inbound"
      || inbound.status !== "received" || !String(inbound.source_event_id).startsWith("bridge-inbound:")
      || invitation?.direction !== "outbound" || invitation.status !== "sent"
      || Number(invitation.stamp) >= Number(inbound.stamp) || Number(inbound.stamp) >= Number(latestText.stamp)
      || Number(latestText.stamp) >= Number(latestCard.stamp)
      || !["accept","ack"].includes(appointmentConsentSignal(String(inbound.content)))) {
      return blocked("原邀约之后的回复顺序或会话状态已变化，请核对。");
    }
    const trace = db.prepare(`SELECT 1 FROM agent_execution_trace WHERE session_key=? AND device_code=? AND position_id=?
      AND engine='agent' AND status='succeeded' AND delivery_status='' AND request_text=?
      AND json_extract(reply_json,'$.skip')=1 AND julianday(created_at) BETWEEN ? AND ? LIMIT 1`)
      .get(session,code,booking.position_id as number,inbound.content as string,inbound.stamp as number,latestText.stamp as number);
    const delivered = db.prepare("SELECT 1 FROM bridge_outbound WHERE device_code=? AND contact_id=? AND source_event_id=?")
      .get(code,session,invitation.source_event_id as string);
    const sent = new Date((Number(invitation.stamp)-2440587.5)*86_400_000);
    const localDate = sent.toLocaleDateString("sv-SE",{timeZone:"Asia/Shanghai"});
    const facts = normalizePositionFacts(JSON.parse(String(booking.data_json || "{}")));
    const slot = appointmentSlotFromPrompt(String(invitation.content),localDate,String(facts.interview_time || facts.interview_time_text || ""));
    if (!trace || !delivered || slot?.date !== date || appointmentTime(slot.date,slot.time) !== appointmentTime(date,time)) {
      return blocked("无法核对客户同意的原面试场次或跳过记录。");
    }
    const stamp = new Date(date + "T00:00:00Z");
    const formattedDate = stamp.getUTCMonth()+1 + "月" + stamp.getUTCDate() + "日（周" + "日一二三四五六"[stamp.getUTCDay()] + "）";
    const values = { 姓名:name, 手机号:phone, 城市:String(booking.city ?? ""), 面试日期:date, 面试时间:time, 面试地址:point.address };
    const notices = [renderTemplate(settings.noticeTemplate,values),
      renderTemplate(settings.noticeTemplate,{...values,面试日期:formattedDate,面试地址:point.name+"（"+point.address+"）"})];
    if (!notices.some(notice=>sameText(notice)===sameText(text.content))
      || groupAlreadyContainsRegistration(db,group.conv_id,phone,String(invitation.created_at))) {
      return blocked("私聊正文与当前预约不符，或报名群中已有该手机号的出站记录。");
    }
    db.prepare(`UPDATE agent_archive SET interview_confirmed=1,interview_point=?,interview_address=?,updated_at=CURRENT_TIMESTAMP
      WHERE session_key=? AND interview_confirmed=0`).run(point.name,point.address,session);
    const customerId = ensureGroupConversation(db,code,group.conv_id,group.name);
    const id = randomUUID();
    const content = buildArchiveNoticeLine(db,{name,phone,positionId:Number(booking.position_id),interviewDate:date,interviewTime:time,
      interviewAddress:point.address});
    const proof = JSON.stringify({kind:"recovered_group_notice",account_id:device.account_id,text_id:textId,card_id:locationId,
      inbound_id:inbound.id,customer_id:booking.customer_id,position_id:booking.position_id,date,time,offer_at:invitation.created_at});
    db.prepare(`INSERT INTO bridge_commands(id,device_code,customer_id,contact_id,content,idempotency_key,created_at,attachment_json,tenant_id)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(id,code,customerId,group.conv_id,content,key,Date.now(),proof,booking.conversation_tenant);
    markGroupNoticeQueued(db, code, session, date, content);
    return {command_id:id,status:"queued"} as const;
}

/** Recheck the recovered booking when the Windows sender actually claims the group notice. */
export function recoveredGroupNoticeIsCurrent(db: DatabaseSync, code: string, session: string, account: string, group: string,
  proof: Record<string, unknown>, content: string): boolean {
  if (proof.kind !== "recovered_group_notice" || proof.account_id !== account || accountPaused(db,code)
      || !isDirectRecipient(account,session) || deviceReplyProvider(db,code) !== "agent"
      || oldCustomerPolicy(db,code,session) === "paused" || devicePositionId(db,code) !== proof.position_id) return false;
  const archive = db.prepare(`SELECT a.name,a.phone,a.interview_address,c.customer_id FROM agent_archive a
    JOIN agent_conversations c ON c.external_conversation_id=a.session_key AND c.device_code=?
    WHERE a.session_key=? AND a.position_id=? AND a.interview_confirmed=1 AND a.interview_date=? AND a.interview_time=?
      AND COALESCE(a.arrival_status,'')='' AND c.takeover=0 AND c.state='active' AND c.recruit_status<>'disqualified'
      AND c.account_id=?`)
    .get(code,session,Number(proof.position_id),String(proof.date),String(proof.time),account);
  if (!archive || archive.customer_id !== proof.customer_id || !(appointmentTime(String(proof.date),String(proof.time)) > Date.now())) return false;
  if (proof.point) {
    const position = db.prepare(`SELECT p.data_json FROM service_positions p JOIN bridge_devices d USING(tenant_id)
      WHERE d.device_code=? AND d.account_id=? AND p.id=? AND p.status='enabled' AND json_valid(p.data_json)`)
      .get(code, account, Number(proof.position_id));
    if (!position) return false;
    const facts = normalizePositionFacts(JSON.parse(String(position.data_json)));
    const schedule = interviewSchedule(db, Number(proof.position_id), facts);
    const slot = validateInterview(db, Number(proof.position_id), schedule, String(proof.date), String(proof.time), String(proof.point));
    if ("error" in slot || slot.point.address !== archive.interview_address) return false;
  }
  const last = db.prepare(`SELECT id FROM agent_messages WHERE device_code=? AND customer_id=? AND direction='inbound'
    ORDER BY julianday(created_at) DESC,id DESC LIMIT 1`).get(code,Number(archive.customer_id));
  return last?.id === proof.inbound_id && !groupAlreadyContainsRegistration(db,group,String(archive.phone),String(proof.offer_at))
    && content === buildArchiveNoticeLine(db,{
    name:String(archive.name),phone:String(archive.phone),positionId:Number(proof.position_id),
    interviewDate:String(proof.date),interviewTime:String(proof.time),interviewAddress:String(archive.interview_address ?? ""),
  });
}
