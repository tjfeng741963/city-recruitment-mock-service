import { replyModePending, replyModeRow } from "../dify/reply-mode-transition.js";
import { canAccessDevice, getUserScope } from "../../auth/user-scopes.js";
import { archiveCandidates, type InterviewState } from './archive-candidates.js';
import { buildArchiveNoticeLine, groupNoticeAlreadyQueued, markGroupNoticeQueued } from './archive-notify.js';
import { appointmentSettings, appointmentDispatchState, noteAppointmentConfirmation, privateAppointmentNotice, queueAppointmentDispatch } from './appointment-dispatch.js';
import { activeInterviewExtraSlots, extraInterviewLabel, matchesInterviewExtraSlot } from "../../shared/interview-extra-slots.js";
import { appointmentConsentSignal, dateCandidates, type AppointmentHours, appointmentSlotFromPrompt, appointmentTime, deliveredReminderForDraft, hasDeliveredArrivalForDraft, inboundSource, isAppointmentConfirmationPrompt, isEmojiOnly, isUnrelatedAppointmentQuestion, latestRecruitmentOutbound, recentAgentAppointment, resolveAppointmentConsent } from './appointment-consent.js';
import { followupChatLines, generateFollowupSummary } from "./archive-followup-summary.js";
import { recruitmentCandidates, candidateConversation } from './recruitment-candidates.js';
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { authorizeProfileRequest } from "./profile.routes.js";
import { oldCustomerPaused, oldCustomerPolicy } from "./old-customers.js";
import { accountPaused } from "./reply-owner.js";
import { isValidDeviceToken } from "./position-scripts.routes.js";
import { firstFlowSegment, readFlow } from "./agent-flow.routes.js";
import { complete, parseAgentFollowup, parseJsonObject, type ChannelAttempt } from "./agent-llm.js";
import { ModelProviderError } from "./agent-model-transport.js";
import { modelChannels, orderedModelChannels, supportsFollowup } from "./model-config.js";
import { deviceReplyProvider, generateDifyReply, hasDifyDeviceToken, ownsReplyDevice } from "../dify/dify-reply.js";
import { difyGroupNotificationState } from "../dify/dify-group-notification.js";
import { difyContext } from "../dify/dify-context.js";
import { recruitmentPositionAvailable } from "../dify/dify-recruitment.js";
import { deviceInviteGroupBinding, ensureGroupConversation, resolveDeviceInviteGroup } from "../../shared/invite-group.js";
import { DeviceBridgeStore } from "../messaging/device-bridge.js";
import { isDirectRecipient } from "../messaging/recipient-binding.js";
import { normalizeInterviewPoints, normalizePositionFacts } from "../../shared/position-facts.js";
import { flowLocationOptions, WORK_LOCATION_KEY } from "../../shared/flow-location.js";
import { locationReplyText } from "../../shared/interview-location.js";
import { interviewLocationRequest, locationSendRefused, otherLocationRequest, workLocationRequest } from "../../shared/location-query.js";
import { pointToMinutes, enforceInterviewTime } from "./interview-time-guard.js";
import { previewFavoriteLocation } from "../../shared/favorite-location.js";
import { positionKnowledge } from './position-knowledge.js';
import { faqMediaForQuestion, normalizeFaqUtterance, outageFaqAnswer } from "./faq-media.js";
import { difySendDelays } from "../dify/dify-invitation.js";
import { listExecutionTraces, newExecutionTraceId, readExecutionTrace, writeExecutionTrace } from "./execution-trace.js";
import { updateExecutionTraceDelivery } from "./execution-trace.js";
import { liveOpeningRecontact } from "../recontact/opening-recontact.js";
import { finishRecontactAnchor, markRecontactAnchor, noteOpeningRecontact, newInterviewStage, pendingInterviewStage, singleRoundWorkLocationStage, twoRoundLocationStage } from "../recontact/recontact.js";
import { optionalRecontact } from "../recontact/recontact-effect.js";
import {
  buildOrchestration,
  guessCustomerName,
  MAX_HISTORY_ENTRIES,
  mergeArchive,
  parseScripts,
  rebuildHistory,
  hasRecruitmentProgress,
  type ArchiveRecord,
  type DialogueItem,
  type MessageFlowRow,
  type OpeningItem,
} from "./agent-orchestrator.js";
import { devicePositionId } from "../../shared/device-factories.js";
import { openingVersion } from "../../shared/opening-version.js";
import { parseOpeningLocation } from "../../shared/opening-location.js";
import { acceptsInterviewRegistration, interviewRegistrationDetails, interviewRegistrationReply, registrationFieldsOnly, registrationForm, registrationSlot, recruitmentAcknowledgement,
  recruitmentAckReply, requestsRegistrationDetails, registrationInvitation, registrationOfferPrefix, offeredRegistrationStillOpen, pendingRegistrationText } from "./recruitment-acknowledgement.js";
import { recoverAppointmentGroupNotice } from "./appointment-group-recovery.js";
import { countLabel, prepareMultiApplicantRegistration, saveMultiApplicantRegistration, timingFeedback, validApplicantName } from "./multi-applicant-registration.js";

/**
 * Agent 会话接口 + 调试台的后端（迁移 038 的消费侧）。
 *
 * 四个接口分两类：
 *   客户端用
 *     GET  /api/v1/agent/opening?device_code=   取这个设备的开场清单 + 人设
 *     POST /api/v1/agent/opening/log            开场逐条回执（失败也记）
 *     POST /api/v1/agent/chat                   一轮对话：人设 + 事实 + 全量历史 → JSON
 *   调试台用
 *     GET  /api/v1/agent/context?position_id=   人设 / 事实 / 开场 / 拼好的 messages
 *
 * 约定：
 *   - 输入是标准多轮 messages（system 放人设 + 事实），输出是 JSON 字符串；
 *   - 金额必须能在事实里找到，找不到整条判失败（防编工价）；
 *   - 没配模型 key 时返回 ok:false + error，不抛 500，调试台能直接看见原因。
 */

const ADMIN_REQUIRED = { detail: "Admin access required" } as const;
const SHIFT_QUESTION = /长白班|两班倒|早班|白班|晚班|夜班|班次|倒班|轮班|上班时间|下班时间/;
const SHIFT_ALTERNATIVES = /^(?:是\s*)?(长白班|白班|两班倒|早班|晚班|夜班)\s*(?:还是|或者)\s*(长白班|白班|两班倒|早班|晚班|夜班)$/;

function shiftQuestionKey(question: string): string {
  const normalized = normalizeFaqUtterance(question);
  const alternatives = SHIFT_ALTERNATIVES.exec(normalized);
  return alternatives ? alternatives.slice(1).sort().join("还是") : normalized;
}

type PositionRow = {
  id: number;
  position_name: string;
  status: string;
  data_json: string;
  factory_name: string | null;
  city_name: string | null;
};

type OpeningRow = {
  id: number;
  position_id: number;
  seq: number;
  kind: string;
  content: string;
  media_name: string;
  delay_ms: number;
  status: string;
};

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function int(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isSafeInteger(parsed) ? parsed : 0;
}

function safeJson(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * 客户明确要定位/导航时，挑出要发的那个面试点。
 *
 * 坐标来自企微位置消息（content_type=6）里读出来的真实经纬度；面试点只在
 * 岗位原始 data_json 里，facts 不输出 interview_points。
 */
/**
 * 这句话是不是在问「怎么去 / 在哪」。
 *
 * 单独抽出来是为了可以脱离 LLM 单测：这条判断决定了客户问地址时能不能
 * 收到能点开导航的原生位置卡，回归一次就多一次「只回文字没有定位」的投诉。
 */
export function asksForLocation(question: string): boolean {
  const q = question.normalize("NFC").trim();
  return !locationSendRefused.test(q) && locationClauses(q).some(isLocationClause);
}

const locationClauses = (text: string) => text.split(/[\r\n，,。！？!?；;]+/u).map(part => part.trim()).filter(Boolean);
const factoryQuestion = /哪(?:个|家)(?:工厂|厂区|厂)(?:啊|呀|呢|吗|的|上班)?$/u;
const isLocationClause = (text: string) => !otherLocationRequest.test(text) && !/工资|薪资|待遇/u.test(text)
  && (factoryQuestion.test(text) || /定位|导航|地图|怎么走|怎么去|怎么到|怎么过去|在哪|哪里|哪边|地址|工作地点|上班地点|面试地点|面试点|集合点|集合地点|路线|坐地铁|坐车|发[^，。！？!?]{0,8}位置|位置[^，。！？!?]{0,5}发/u.test(text));
const currentLocation = /(?:我(?:现在|目前|人|刚刚?|已经)?(?:在|到)|(?:现在|目前)(?:我|人)?在)[\p{L}\d]{2,16}?(?:那边|这边|那里|这里)(?=[\s,，。！？!?；;]|$)/gu;
const removeCurrentLocation = (text: string) => text.replace(currentLocation, "").trim();
const locationHasOtherQuestion = (input: string) => locationClauses(removeCurrentLocation(input))
  .some(part => !isLocationClause(part) && !/^(?:你?好|谢谢|麻烦你|请问|在吗)$/u.test(part));
const locationSentClaim = /(?:定位|位置卡|导航卡).{0,8}(?:发(?:给)?你了|已经发|已发|请查收)|(?:已|已经|刚刚)发.{0,8}(?:定位|位置卡|导航卡)/u;

type AgentLocation = {
  location?: ReturnType<typeof flowLocationOptions>[number];
  address?: string;
  work?: true;
  clarify?: string;
  direct?: boolean;
};

function recentlySentPoint(db: DatabaseSync, device: string, session: string, position: number,
  point: { lat: number; lng: number }): boolean {
  // Legacy opening receipts carry position 0 and the sequence, but no coordinates.
  // Only resolve them against an opening that has not changed since delivery.
  const deliveries = db.prepare(`SELECT t.reply_json, t.position_id, t.delivery_at
    FROM agent_execution_trace t WHERE t.device_code=? AND t.session_key=? AND t.position_id IN (0,?)
      AND t.delivery_status='sent' AND t.status='succeeded'
      AND instr(t.delivery_message_id, t.session_key || ':')=1 AND length(t.delivery_message_id)>length(t.session_key)+1
      AND julianday(t.delivery_at) BETWEEN julianday('now','-1 day') AND julianday('now')
      AND (t.reply_json LIKE '%"location_card"%' OR t.reply_json LIKE '%"location"%')
    ORDER BY t.delivery_at DESC`).all(device, session, position);
  for (const row of deliveries) {
    const reply = safeJson(String(row.reply_json));
    let card = row.position_id === position ? parseOpeningLocation(reply.location_card) : null;
    if (reply.kind === "location" && reply.status === "sent") {
      const items = db.prepare(`SELECT content FROM position_opening
        WHERE position_id=? AND seq=? AND status='enabled' AND kind='location'
          AND julianday(updated_at)<=julianday(?)`).all(position, int(reply.seq), String(row.delivery_at));
      if (items.length === 1) card = parseOpeningLocation(items[0].content);
    }
    if (card && card.lat === point.lat && card.lng === point.lng) return true;
  }
  return false;
}

// WeCom and model replies alternate between full-width and ASCII punctuation.
function containsNavigationLabel(content: string, name: string, address: string): boolean {
  const normalize = (value: string) => value.normalize("NFKC").replace(/\s+/gu, "");
  const title = normalize(name);
  const street = normalize(address);
  if (!title || !street) return false;
  const body = normalize(content);
  const label = `${title}:${street}`;
  const offset = body.indexOf(label);
  if (offset < 0) return body.includes(`${title}(${street})`);
  return !/^[\d号栋楼座单元室之弄巷]/u.test(body.slice(offset + label.length));
}

function chooseAgentLocation(question: string, facts: Record<string, unknown>, previousQuestion: string): AgentLocation {
  const q = question.normalize("NFC").trim();
  if (locationSendRefused.test(q)) return {};
  const locations = flowLocationOptions(facts);
  const work = locations.find(location => location.key === WORK_LOCATION_KEY);
  const workAddress = text(facts.work_address).trim();
  const points = normalizeInterviewPoints(facts.interview_points);
  // A candidate's current location is the starting point, not the requested destination.
  const request = removeCurrentLocation(q);
  const clauses = locationClauses(request);
  const locationParts = clauses.filter(isLocationClause);
  if (!locationParts.length && (otherLocationRequest.test(request) || /工资|薪资|待遇/u.test(request))) return {};
  // Keep the whole question when asking whether a named point is correct.
  const destination = locationParts.length && locationParts.length < clauses.length
    ? locationParts.join("，") : request.replace(/^[，,\s]+|[，,\s]+$/gu, "");
  const alias = /(?:是在|是|在|到)([\p{L}\d]{2,16}?)(?:那边|这边|那里|这里)(?:吗|么)?[？?。！!\s]*$/u.exec(destination)?.[1];
  const mentioned = points.filter(point => destination.includes(point.name)
    || (alias && (point.name.includes(alias) || point.address.includes(alias))));
  if (!asksForLocation(q) && !alias && !(mentioned.length && /[吗么？?]/.test(q))) return {};
  const asksWork = workLocationRequest.test(destination) || locationParts.some(part => factoryQuestion.test(part));
  const asksInterview = interviewLocationRequest.test(destination);
  const clarifyKind = "你要的是上班地点还是面试集合点？";
  const clarifyPoint = `你要哪个面试集合点？${points.map(point => point.name).join("、")}`;
  if (asksWork && asksInterview) return { clarify: clarifyKind };
  const atWork = (): AgentLocation => work ? { location: work, work: true } : workAddress ? { address: workAddress, work: true } : {};
  const atInterview = (candidates: typeof points) => {
    if (candidates.length !== 1) return {};
    const location = locations.find(item => item.key === candidates[0].name.normalize("NFC"));
    return location ? { location } : candidates[0].address ? { address: candidates[0].address } : {};
  };
  const workAlias = Boolean(alias && workAddress.includes(alias));
  if (alias && !mentioned.length && (!workAlias || asksInterview)) {
    return { clarify: asksInterview && points.length === 1
      ? `你问的是${points[0].name}吗？`
      : asksInterview && points.length > 1 ? clarifyPoint : "你想确认哪个地点？发一下地点名称，我帮你核对。" };
  }
  if (asksWork) return atWork();
  if (asksInterview) {
    const candidates = mentioned.length ? mentioned : points;
    return candidates.length > 1 ? { clarify: clarifyPoint } : atInterview(candidates);
  }
  if (alias || mentioned.length) {
    if (workAlias && mentioned.length) {
      const interview = atInterview(mentioned).location;
      return interview && work && interview.lat === work.lat && interview.lng === work.lng
        ? { location: interview } : { clarify: clarifyKind };
    }
    return workAlias ? atWork() : mentioned.length > 1 ? { clarify: clarifyPoint } : atInterview(mentioned);
  }
  const previousWasWork = workLocationRequest.test(previousQuestion);
  const previousWasInterview = interviewLocationRequest.test(previousQuestion);
  if (otherLocationRequest.test(previousQuestion)) return {};
  if (previousWasWork && !previousWasInterview) return { ...atWork(), direct: Boolean(workAddress) };
  if (!previousWasInterview) {
    if (work) return { ...atWork(), direct: true };
    if (points.length === 1) {
      const interview = atInterview(points).location;
      if (interview) return { location: interview, direct: true };
    }
  }
  if (workAddress && points.length && !previousWasInterview) return { clarify: clarifyKind };
  if (points.length > 1) {
    const previousPoints = points.filter(point => previousQuestion.includes(point.name));
    return previousPoints.length === 1 ? { ...atInterview(previousPoints), direct: Boolean(previousPoints[0].address) } : { clarify: clarifyPoint };
  }
  if (points.length || previousWasInterview) return { ...atInterview(points), direct: Boolean(points[0]?.address) };
  return workAddress ? { ...atWork(), direct: true } : {};
}

function positionRow(db: DatabaseSync, positionId: number): PositionRow | undefined {
  return db
    .prepare(
      `SELECT p.id, p.position_name, p.status, p.data_json,
              f.factory_name AS factory_name, c.city_name AS city_name
         FROM service_positions p
         LEFT JOIN factories f ON f.id = p.factory_id
         LEFT JOIN cities c ON c.id = COALESCE(p.city_id, f.city_id)
        WHERE p.id = ?`,
    )
    .get(positionId) as PositionRow | undefined;
}

/** 设备 → 岗位。绑定工厂变化后自动淘汰不属于该工厂的旧岗位。 */
function positionOfDevice(db: DatabaseSync, deviceCode: string): number {
  return devicePositionId(db, deviceCode);
}

function buildFacts(db: DatabaseSync, row: PositionRow | undefined): Record<string, string> {
  if (!row) return {};
  const data = normalizePositionFacts(safeJson(row.data_json));
  const merged: Record<string, string> = {
    city: text(data.city) || String(row.city_name || ""),
    factory_name: text(data.factory_name) || String(row.factory_name || ""),
    job_title: text(data.job_title) || String(row.position_name || ""),
    wage_text: text(data.wage_text),
    hours_text: text(data.hours_text),
    age_text: text(data.age_text),
    welfare_text: text(data.welfare_text),
    place: text(data.place),
    interview_time: text(data.interview_time),
    interview_extra_slots: extraInterviewLabel(activeInterviewExtraSlots(data)),
    // 面试时间说明与地址（2026-11-17 新岗位）：进 prompt 让 Agent 自然应答
    // 「几点面试 / 怎么走」，不硬提取、不硬编码。
    interview_time_text: text(data.interview_time_text),
    interview_address: text(data.interview_address),
    interview_points: normalizeInterviewPoints(data.interview_points)
      .map(point => [
        point.address && point.address !== point.name ? `${point.name}（${point.address}）` : point.name,
        point.interview_time && `面试时间：${point.interview_time}`,
        point.checkin_guide && `到场指引：${point.checkin_guide}`,
      ].filter(Boolean).join("，"))
      .join("；"),
    interview_material: text(data.interview_material),
    basic_requirements: text(data.basic_requirements),
    onboarding_notes: text(data.onboarding_notes),
    height_text: text(data.height_text),
    tattoo_policy: text(data.tattoo_policy),
    cert_text: text(data.cert_text),
    job_content: text(data.job_content),
    additional_info: text(data.additional_info),
  };
  // 岗位专属媒体（2026-11-17 媒体分层）：通用素材（工作内容/安检视频/宿舍）
  // 全岗位共用、模型按媒体库清单随取；面试地点图各城市地址不同，绑定到岗位
  // （media_assets.position_id），这里把名字注入事实卡——模型只知道本岗位
  // 的地点图，不会把广州的图发给佛山的客户。
  const boundMedia = db
    .prepare(
      "SELECT name, kind FROM media_assets WHERE position_id=? AND status='enabled' ORDER BY id",
    )
    .all(row.id) as Array<{ name: string; kind: string }>;
  for (const media of boundMedia) {
    if (media.kind === "image" && !/^模板-\d+-.+-m\d+\./u.test(media.name) && !merged.interview_address_image) {
      merged.interview_address_image = String(media.name);
    } else if (media.kind === "video" && /面试|interview/i.test(media.name) && !merged.interview_video) {
      merged.interview_video = String(media.name);
    }
  }
  const videos = boundMedia.filter(media => media.kind === "video" && !/面试|interview/i.test(media.name));
  if (videos.length) merged.position_videos = videos.map(media => media.name).join("、");
  // 通用媒体清单（2026-11-18 线上实测）：客户要图/视频/说没收到时，模型
  // 需要知道通用池里有哪些素材名（工作内容/安检视频/宿舍）——之前只有
  // 岗位专属的 interview_address_image，通用素材名模型完全不可见，
  // 导致「重新发一下图片」只能文字道歉。逗号分隔的名字清单。
  const catalog = (
    db.prepare(
      "SELECT name FROM media_assets WHERE status='enabled' AND position_id=0 ORDER BY id",
    ).all() as Array<{ name: string }>
  )
    .map((row) => row.name)
    .join("、");
  if (catalog) merged.media_catalog = catalog;
  // 空值不出现：prompt 里「工价：」后面空着比不写更容易让模型以为「没有限制」
  return Object.fromEntries(
    Object.entries(merged).filter(([, value]) => String(value || "").trim()),
  );
}

/**
 * 与 facts 同一套字段的来源说明。这里不猜测 Dify 的内部覆盖规则；
 * Agent 当前只显示岗位 JSON、城市和厂区这几类招聘系统实际能证明的来源。
 */
function buildFactSources(row: PositionRow | undefined, facts: Record<string, string>): Record<string, Record<string, unknown>> {
  if (!row) return {};
  const data = safeJson(row.data_json);
  const source: Record<string, Record<string, unknown>> = {};
  for (const key of Object.keys(facts)) {
    if (String(data[key] ?? "").trim()) {
      source[key] = { kind: "position", label: "岗位资料", position_id: Number(row.id) };
    } else if (key === "city" && row.city_name) {
      source[key] = { kind: "city", label: "城市资料", city: String(row.city_name) };
    } else if (key === "factory_name" && row.factory_name) {
      source[key] = { kind: "factory", label: "厂区资料", factory: String(row.factory_name) };
    } else {
      source[key] = { kind: "derived", label: "系统整理" };
    }
  }
  return source;
}

function openingOf(db: DatabaseSync, positionId: number) {
  return db
    .prepare(
      `SELECT * FROM position_opening
        WHERE position_id=? AND status='enabled'
        ORDER BY seq, id`,
    )
    .all(positionId) as OpeningRow[];
}

/** 会话键 `S:<account_id>_<contact>` 里解析企微账号；群聊/异常键返回空串。 */
function accountIdOfSession(sessionKey: string): string {
  const match = /^S:(\d+)_/.exec(sessionKey || "");
  return match ? match[1] : "";
}

function personaOf(db: DatabaseSync, positionId: number): string {
  const row = db
    .prepare("SELECT content FROM agent_persona WHERE position_id=? AND status='enabled'")
    .get(positionId) as { content: string } | undefined;
  return String(row?.content ?? "");
}

/** 今天的日期文本（供模型换算「明天/后天」写进 interview.date）。 */
function todayLabel(): string {
  const now = new Date();
  const week = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"][now.getDay()];
  return `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日 ${week}`;
}

/** 输出结构校验：messages 必须是非空数组，每条 type 合法。 */
function normalizeReply(parsed: Record<string, unknown>) {
  // skip=true 表示模型判断这条不需要回（纯确认/表情/系统提示），此时 messages 允许为空。
  const skip = Boolean(parsed.skip);
  const rawMessages = parsed.messages;
  // skip=true 时模型常常只回 {"skip":true}，连 messages 键都不带——这不算错。
  if (!Array.isArray(rawMessages) && !skip) {
    throw new Error("模型输出缺少 messages 数组");
  }
  if (Array.isArray(rawMessages) && !rawMessages.length && !skip) {
    throw new Error("模型输出缺少 messages 数组");
  }
  const messages = (Array.isArray(rawMessages) ? rawMessages : []).map((item, index) => {
    const row = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const type = text(row.type) || "text";
    if (!["text", "image", "video"].includes(type)) {
      throw new Error(`第 ${index + 1} 条消息的 type 不合法：${type}`);
    }
    if (type === "text") {
      const content = text(row.content).trim();
      if (!content) throw new Error(`第 ${index + 1} 条文本消息为空`);
      return { type, content };
    }
    const name = text(row.name).trim();
    if (!name) throw new Error(`第 ${index + 1} 条 ${type} 缺少素材名`);
    return { type, name };
  });

  const capture = parsed.capture && typeof parsed.capture === "object"
    ? (parsed.capture as Record<string, unknown>)
    : {};
  const phone = text(capture.phone).replace(/\D/g, "");
  return {
    messages,
    capture: {
      name: text(capture.name).trim(),
      phone: /^1[3-9]\d{9}$/.test(phone) ? phone : "",
      city: text(capture.city).trim(),
    },
    interview: (parsed.interview && typeof parsed.interview === "object"
      ? (parsed.interview as Record<string, unknown>)
      : {}) as { date?: string; time?: string; confirmed?: boolean },
    handoff: Boolean(parsed.handoff),
    done: Boolean(parsed.done),
    // 模型判断这条不必回：客户端据此标记 skipped，不发送、也不占用发送配额。
    skip,
  };
}

function videoTopic(value: string) {
  if (/宿舍|住宿/u.test(value)) return "dorm";
  if (/食堂|饭堂|伙食/u.test(value)) return "canteen";
  if (/面试|interview/i.test(value)) return "interview";
  if (/车间|工作|干活|岗位|生产|上班|厂区|工厂|实拍|流水线|现场/u.test(value)) return "work";
  return "";
}

type ReplyAsset = { name: string; kind: string; position_id: number };
const environmentTopics = [
  { key: "dorm", label: "宿舍", pattern: /宿舍|住宿/u },
  { key: "canteen", label: "食堂", pattern: /食堂|饭堂|伙食/u },
  { key: "work", label: "工作现场", pattern: /工作|干活|车间|生产|上班|厂区|工厂|流水线|岗位/u },
] as const;
const mediaDeclined = /不(?:用|要|必|想)|别发|别给|取消|已收到|看过了|看完了|(?<!没)收到了|(?<!没)收到视频|视频面试|视频通话|视频聊天|监控|带照片|证件照/u;
const visual = /视频|照片|图片|发图|有图|张图|实拍/u;
const environmentQuestion = /(?:宿舍|住宿|饭堂|食堂|工作|车间)环境(?:如何|是?怎么样的?|是什么样的?|能看看)?[啊呀吗嘛呢]?$/u;
const visualRequest = /有|看|发|给|传|提供|没收到|实拍|想要|来[张个]|^(?:那|还有)?(?:宿舍|住宿|饭堂|食堂|工作|车间|岗位|上班|现场|面试)?(?:环境|的)?(?:视频|照片|图片)(?:呢|吗|嘛)?[?？]*$/u;

function environmentMedia(input: string, previous: string, available: ReplyAsset[], positionId: number) {
  const selected: ReplyAsset[] = [];
  const notes: string[] = [];
  const requested = new Map<string, string>();
  // “工作和宿舍视频”共用一个格式词，“车间视频和宿舍照片”各自指定格式。
  let context = previous;
  for (const clause of input.split(/[，,。！？!?；;\n]/u)) {
    if (!clause.trim()) continue;
    if (mediaDeclined.test(clause)) {
      if (/^(?:算了|还是)?(?:不用了|别发了|取消|不要了)/u.test(clause)) requested.clear();
      context = "";
      continue;
    }
    const environment = environmentQuestion.test(clause.trim());
    if (videoTopic(clause)) context = clause;
    if (!environment && !(visual.test(clause) && visualRequest.test(clause))) continue;
    const subject = context;
    for (const { key, pattern } of environmentTopics) {
      if (!pattern.test(subject)) continue;
      const tail = subject === clause ? clause.slice(clause.search(pattern)) : clause;
      const format = tail.match(visual)?.[0] || clause.match(visual)?.[0];
      const workVideo = key === "work" && environment && !format;
      requested.set(key, format === "视频" || workVideo ? "video" : "image");
    }
  }
  if (!requested.size) return;
  const allowShared = !/实拍|真实|本厂|不要参考/u.test(input);
  const allowPhoto = !/只要.{0,5}视频|不要(?:参考|照片|图片)/u.test(input);
  for (const { key, label } of environmentTopics) {
    const kind = requested.get(key);
    if (!kind) continue;
    const matching = available.filter(asset => videoTopic(asset.name) === key);
    const pick = (format: string) => {
      const exact = matching.filter(asset => asset.kind === format && asset.position_id === positionId);
      if (exact.length) return exact.length === 1 ? exact[0] : undefined;
      if (key === "work" && format === "video") {
        const unnamed = available.filter(asset => asset.position_id === positionId && asset.kind === format && !videoTopic(asset.name));
        if (unnamed.length === 1) return unnamed[0];
      }
      const shared = matching.filter(asset => asset.kind === format && asset.position_id === 0);
      return allowShared && shared.length === 1 ? shared[0] : undefined;
    };
    const fallback = kind === "video" && key !== "work" && allowPhoto;
    const asset = pick(kind) ?? (fallback ? pick("image") : undefined);
    if (!asset) continue;
    selected.push(asset);
    if (!asset.position_id || asset.kind !== kind) {
      const missing = asset.kind !== kind ? "暂无" + label + "视频，" : "";
      const format = asset.kind === "image" ? "参考图" : "参考视频";
      notes.push(missing + "这是" + label + format + "，具体以现场为准。");
    }
  }
  return { selected, notes };
}

function availableReplyAssets(db: DatabaseSync, positionId: number) {
  return db.prepare(`SELECT name,kind,position_id FROM media_assets
    WHERE status='enabled' AND position_id IN (0,?)`).all(positionId) as ReplyAsset[];
}

/** Only standalone requests can be answered entirely by an existing attachment. */
function outagePayrollReply(position: PositionRow, input: string): string | undefined {
  const question = normalizeFaqUtterance(input);
  if (!/^(?:请问\s*)?(?:你们?不是劳务(?:公司)?的?吗[?,]\s*)?工资(?:怎么直发|是?由?谁发的?|是厂里直发的吗)$/u.test(question)) return;
  // Only use a complete statement about both periods. The surrounding section
  // contains internal notes and is never itself a customer-facing answer.
  const sections = safeJson(position.data_json).base_sections;
  if (!sections || typeof sections !== "object" || !("social_insurance" in sections)) return;
  const terms = sections.social_insurance;
  if (typeof terms !== "string" || !/^小时工前期挂靠劳务/u.test(terms.trim())) return;
  const proof = /(?:^|[\n。])\s*后续转正签署的是我们厂里合同，不管前期还是转正工资都是我们厂里直接发的，不通过第三方(?=[，。\s]|$)/u;
  if (!proof.test(terms) || /工资|薪资|代发|发放|改为|作废|取消/u.test(terms.replace(proof, ""))) return;
  return "小时工前期挂靠劳务，转正后和工厂签合同。前期和转正后的工资都由工厂直接发，不经过第三方。";
}

function outageMediaReply(db: DatabaseSync, positionId: number, input: string) {
  const question = normalizeFaqUtterance(input);
  if (!/^(?:请问|请|想看|看看|有|发一下|发个|发张)?(?:工作|车间|宿舍|食堂|饭堂)(?:环境|现场)?的?(?:视频|照片|图片)(?:有吗|吗|呢|发一下|看一下)?$/u.test(question)) return;
  const available = availableReplyAssets(db, positionId);
  const plan = environmentMedia(input, "", available, positionId);
  if (plan?.selected.length === 1) return plan;
  // An availability question can be answered with the bound work video, labelled as such.
  if (!/^(?:请问)?(?:有(?:工作|车间)环境(?:照片|图片)吗|(?:工作|车间)环境(?:照片|图片)有吗)$/u.test(question)) return;
  if (available.some(asset => asset.kind === "image" && videoTopic(asset.name) === "work")) return;
  const work = environmentMedia("工作视频", "", available.filter(asset => asset.position_id === positionId), positionId);
  if (work?.selected.length === 1) {
    return { selected: work.selected, notes: ["暂时没有工作环境照片，这段是岗位现场视频，给你参考。"] };
  }
}

function checkReplyMedia(db: DatabaseSync, positionId: number, facts: Record<string, string>,
  input: string, messages: ReturnType<typeof normalizeReply>["messages"], allowSelection: boolean, previous: string,
  verifiedPlan?: ReturnType<typeof environmentMedia>) {
  const hasAttachment = messages.some(item => item.type !== "text");
  const wording = messages.map(item => item.content).join(" ");
  const mediaContext = hasAttachment || visual.test(input + wording) || input.includes("环境");
  if (!mediaContext) return messages;

  // 岗位问答中人工指定的素材由 faqMediaForQuestion 独立核对。这里控制模型自行挑选的附件。
  const available = availableReplyAssets(db, positionId);
  const plan = allowSelection ? verifiedPlan ?? environmentMedia(input, previous, available, positionId) : undefined;
  const rejectVideo = mediaDeclined.test(input);
  const askVideo = /视频/u.test(input) && visualRequest.test(input) && !rejectVideo;
  const topic = videoTopic(input.match(/(?:车间|工作|岗位|上班|宿舍|住宿|饭堂|食堂|面试)(?:的|环境|现场|实拍)*视频/u)?.[0] || input);
  const candidates = available.filter(asset => asset.position_id === positionId && asset.kind === "video");
  const specific = candidates.filter(asset => topic && videoTopic(asset.name) === topic);
  const suitable = specific.length || (topic && topic !== "work") ? specific
    : candidates.filter(asset => !videoTopic(asset.name) || videoTopic(asset.name) === "work");
  const onsiteRequest = /车间|宿舍|住宿|饭堂|食堂|伙食|厂区|工作(?:的)?(?:环境|内容|视频|照片|图片)|实拍|现场/u.test(input);
  const onsite = onsiteRequest || /车间|宿舍|住宿|饭堂|食堂|伙食|厂区|工作环境|工作内容|实拍|现场/u.test(wording);
  const attachments: typeof messages = plan?.selected.map(asset => ({ type: asset.kind, name: asset.name })) ?? [];
  const texts: typeof messages = [];
  let removedClaim = false;
  for (const item of messages) {
    if (item.type === "text" || plan || rejectVideo) continue;
    if (item.type === "video" && topic && !suitable.some(asset => asset.name === (facts[item.name || ""] || item.name))) continue;
    const key = item.name?.trim() || "";
    const name = facts[key] || key;
    if (onsiteRequest && /面试|interview/i.test(key + name)) continue;
    const asset = available.find(row => row.kind === item.type && row.name === name);
    if (asset && (asset.position_id === positionId || !onsite && !/车间|宿舍|食堂|饭堂|伙食|厂区|现场/.test(name))) {
      attachments.push({ type: item.type, name });
    }
  }
  if (!plan && allowSelection && askVideo && suitable.length === 1 && !attachments.some(item => item.type === "video")) {
    attachments.push({ type: "video", name: suitable[0].name });
  }
  // Check introductions against the attachments that survived validation, even
  // when the model returned the introduction alone.
  const hasVideo = attachments.some(item => item.type === "video");
  const hasImage = attachments.some(item => item.type === "image");
  for (const item of messages) {
    if (item.type !== "text") continue;
    const content = (item.content || "").split(/(?<=[。！？!?；;\n])/u).filter(sentence => {
      if (/(?:刚才|刚刚|已经|之前).{0,6}发(?:过|的|给|了)|刷新(?:一下|看看)/u.test(sentence)) {
        removedClaim = true;
        return false;
      }
      if (plan?.selected.length && /视频|图片|照片|实拍|参考图|张图/u.test(sentence)) return false;
      if (hasVideo && askVideo && /视频/u.test(sentence)
          && (/核实|暂无|没有|暂时没有|发不了|无法发|不方便发/u.test(sentence)
            || (topic !== "interview" && /面试说明/u.test(sentence)))) return false;
      const introduction = /这(?:个|里)?是|给你看|你先看|看一下|看下|请看|点开/u.test(sentence);
      if (introduction && ((!hasVideo && /视频/u.test(sentence)) || (!hasImage && /图片|照片|实拍图/u.test(sentence)))) {
        removedClaim = true;
        return false;
      }
      const claim = /(?:刚刚?|已经?|重新|再|补|转|试着|先).{0,8}发(?:送|给|你|了|个|一|张|过)|发(?:送)?(?:给)?你了|发过去了|请查收|往上翻|看看.{0,4}收到|(?:图片|视频|照片|图).{0,8}(?:已发|发了|发给你)/u.test(sentence);
      if (claim) removedClaim = true;
      return !claim;
    }).join("").trim();
    if (content) texts.push({ type: "text", content });
  }
  if (plan?.notes.length) {
    const note = plan.notes.join("");
    const last = texts.at(-1);
    if (last) last.content += note;
    else texts.push({ type: "text", content: note });
  } else if (!attachments.length && (hasAttachment || removedClaim)) {
    const notice = "这个岗位的现场图片或视频还需要核实。";
    const last = texts.at(-1);
    if (last) last.content += notice;
    else texts.push({ type: "text", content: notice });
  } else if (attachments.length && !texts.length) {
    texts.push({ type: "text", content: "这是这个岗位的现场资料。" });
  }
  return [...texts, ...attachments];
}

// 常见疑问/应答词：客户随口一句「好的」「在哪」不能被当成姓名。
const BACKFILL_NAME_STOPWORDS = new Set([
  "你好", "您好", "在吗", "在么", "好的", "好吧", "可以", "行吧", "谢谢", "多谢",
  "不用", "没事", "什么", "多少", "怎么", "哪里", "哪个", "多久", "几点", "几个",
  "姓名", "名字", "手机", "手机号", "手机号码", "电话", "号码", "面试", "工作", "工资", "地址", "时间",
  "明天", "今天", "后天", "明早", "明晚", "周末", "上午", "中午", "下午", "晚上", "包吃", "包住", "请问", "咨询", "了解",
  "白班", "夜班", "长白班", "早班", "晚班", "中班", "两班倒", "全职", "兼职", "临时工", "小时工",
]);
// 姓名里几乎不会出现的动词/疑问/语气字：命中说明截到的是半句话。
const BACKFILL_NAME_REJECT = [
  "来", "找", "想", "要", "做", "干", "求", "问", "看", "说", "就", "是",
  "不", "能", "有", "在", "去", "的", "了", "吗", "呢", "吧", "啊",
];

function backfillNameCandidates(text: string, allowBareName: boolean, allowPaired = false): string[] {
  const named = /我叫|叫我|姓名\s*[:：]/u.test(text) || (allowBareName && /我是/u.test(text)) ? guessCustomerName(text) : "";
  if (named || !allowBareName) return named ? [named] : [];
  const names: string[] = [];
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.normalize("NFKC").trim();
    const paired = allowPaired ? /^(?<name>[\u4e00-\u9fa5]{2,4})[\s,、:]*1[3-9]\d{9}$/u.exec(line) : null;
    const labeled = allowPaired ? /^(?:姓名|名字)\s*:\s*([\u4e00-\u9fa5]{2,4})$/u.exec(line) : null;
    const value = paired?.groups?.name ?? labeled?.[1] ?? line.replace(/\s+/g, "");
    if (!/^[\u4e00-\u9fa5]{2,4}$/.test(value)) continue;
    if (BACKFILL_NAME_STOPWORDS.has(value) || timingFeedback.test(value)) continue;
    if (appointmentConsentSignal(value) !== "other" || /^(?:本|这|下|上)?(?:周|星期)[一二三四五六日天]$/u.test(value)) continue;
    if (BACKFILL_NAME_REJECT.some((char) => value.includes(char))) continue;
    names.push(value);
  }
  return names;
}

function backfillPhoneCandidates(text: string): string[] {
  return text.normalize("NFKC").match(/(?<!\d)1[3-9]\d{9}(?!\d)/g) ?? [];
}

/** 从近几条客户消息和本轮输入找唯一候选，供模型答复及档案缺字段时使用。 */
function contactFromHistory(history: DialogueItem[], input: string, requireNameRequest: boolean, deliveredText: string): { name: string; phone: string } {
  const texts = [
    ...history.filter((item) => item.role === "customer").slice(-6).map((item) => String(item.text ?? "")),
    input,
  ].filter(Boolean);
  const lastAgent = [...history].reverse().find(item => item.role === "agent" && (item.reply?.messages?.length || item.text));
  const lastReply = (lastAgent?.reply?.messages ?? []).flatMap(item => item.type === "text" && item.content ? [item.content] : []).join("\n") || lastAgent?.text || "";
  const requestedName = (value: string) => /姓名|名字|怎么称呼/u.test(value) && /发|给|填|留|报|告诉|提供|怎么称呼/u.test(value);
  const collectingName = requestedName(lastReply);
  const deliveredNameRequest = requestedName(deliveredText);
  const bareNameTexts = requireNameRequest
    ? collectingName && lastAgent ? [...history.slice(history.indexOf(lastAgent) + 1).map(item => item.text || ""), input].slice(-7) : []
    : texts;
  const names = new Set([
    ...texts.flatMap(value => backfillNameCandidates(value, false)),
    ...bareNameTexts.flatMap(value => backfillNameCandidates(value, true, deliveredNameRequest)),
    ...(requireNameRequest && deliveredNameRequest && !collectingName
      ? backfillNameCandidates(input, true, true) : []),
  ]);
  const phones = new Set(texts.flatMap(backfillPhoneCandidates));
  return {
    name: names.size === 1 ? [...names][0] : "",
    phone: phones.size === 1 ? [...phones][0] : "",
  };
}

function answersContactRequest(input: string, prompt: string, contact: { name: string; phone_received: boolean },
    phones: Set<string>): boolean {
  if (appointmentConsentSignal(input) !== "other" || /朋友|同事|同学|工友|代报|家人/u.test(input)) return false;
  const wantsName = /姓名|名字/u.test(prompt);
  const wantsPhone = /手机|电话/u.test(prompt);
  const suppliedName = backfillNameCandidates(input, true, true).includes(contact.name);
  const suppliedPhone = phones.size === 1;
  // Don't fill a requested field from old messages. Partial replies can
  // start collection when the missing field is still empty.
  if (wantsName && contact.name && !suppliedName) return false;
  if (wantsPhone && contact.phone_received && !suppliedPhone) return false;
  return (wantsName && suppliedName) || (wantsPhone && suppliedPhone);
}

function adjacentRegistrationName(rows: MessageFlowRow[], input: string, phone: string): string {
  const current = rows.at(-1);
  const previous = rows.at(-2);
  if (current?.direction !== "inbound" || current.content?.trim() !== input || previous?.direction !== "inbound") return "";
  const gap = Date.parse(current.created_at || "") - Date.parse(previous.created_at || "");
  if (!(gap >= 0 && gap <= 5 * 60_000)) return "";
  const details = previous.content?.normalize("NFKC").trim();
  if (!details || !/^[\u4e00-\u9fa5]{2,4}[ ,、:]+1[3-9]\d{9}$/u.test(details) || !details.endsWith(phone)) return "";
  return backfillNameCandidates(details, true, true)[0] || "";
}

function agentRawForCaller(content: string, admin: boolean, parsed?: Record<string, unknown>): string | undefined {
  if (admin) return content;
  if (!parsed) return undefined;
  if (!Object.hasOwn(parsed, "followup")) return content;
  const clientFields = { ...parsed };
  delete clientFields.followup;
  return JSON.stringify(clientFields);
}

// Keep in sync with MEDIA_MARK_RE in agent/wecom_io_core/send.py. Legacy inline
// media does not always affect the client's aggregate delivery status.
const legacyInlineMedia = /【(?:图片|视频):[^】]{1,80}】/u;

export async function registerAgentChatRoutes(app: FastifyInstance, db: DatabaseSync) {
  const isAdmin = (request: FastifyRequest) => request.auth?.role === "admin";
  const bridge = new DeviceBridgeStore(db);

  function queueArchiveNotice(deviceCode: string, sessionKey: string, interviewDate: string, content: () => string): void {
    if (queueAppointmentDispatch(db, deviceCode, sessionKey)) return;
    // 设备停用/群失效时先别入队；同一会话同一天已经发过（含 Dify 旧通道）也跳过。
    if (groupNoticeAlreadyQueued(db, deviceCode, sessionKey, interviewDate)) return;
    const binding = deviceInviteGroupBinding(db, deviceCode);
    const group = binding.startsWith("R:") && resolveDeviceInviteGroup(db, deviceCode, binding);
    if (!group) return;
    const idempotencyKey = `group-notify:${sessionKey}`;
    if (db.prepare("SELECT 1 FROM bridge_commands WHERE device_code=? AND idempotency_key=?").get(deviceCode, idempotencyKey)) return;
    const customerId = ensureGroupConversation(db, deviceCode, group.conv_id, group.name);
    const text = content();
    bridge.enqueue({ deviceCode, customerId, content: text, idempotencyKey },
      { queueWhileOffline: true });
    markGroupNoticeQueued(db, deviceCode, sessionKey, interviewDate, text);
  }

  // ── 调试台上下文：人设 / 事实 / 开场 / 拼好的 messages ──────────
  app.get<{ Querystring: { position_id?: string; device_code?: string } }>(
    "/api/v1/agent/context",
    async (request, reply) => {
      if (!isAdmin(request)) return reply.code(403).send(ADMIN_REQUIRED);
      const deviceCode = text(request.query.device_code).trim();
      const positionId = int(request.query.position_id) || (deviceCode ? positionOfDevice(db, deviceCode) : 0);
      if (positionId <= 0) return reply.code(422).send({ detail: "position_id or device_code is required" });

      const row = positionRow(db, positionId);
      if (!row) return reply.code(404).send({ detail: "position not found" });
      const facts = buildFacts(db, row);
      const factSources = buildFactSources(row, facts);
      const flow = readFlow(db, positionId);
      const persona = personaOf(db, positionId);
      const opening = openingOf(db, positionId).map((item) => ({
        id: Number(item.id),
        seq: Number(item.seq),
        kind: String(item.kind),
        content: String(item.content ?? ""),
        media_name: String(item.media_name ?? ""),
        delay_ms: Number(item.delay_ms ?? 2000),
      }));

      return {
        position: {
          id: Number(row.id),
          name: String(row.position_name ?? ""),
          factory: String(row.factory_name || ""),
          city: String(row.city_name || ""),
        },
        persona,
        facts,
        knowledge: positionKnowledge(db, positionId, facts),
         fact_sources: factSources,
         flow: {
           status: flow.status,
           version: flow.version,
           entry_key: flow.entry_key,
         },
        opening,
        scripts: parseScripts(persona).map((script) => ({
          id: script.id,
          title: script.title,
          lines: script.content.split(/\n+/).filter(Boolean).length,
        })),
        llm: (() => {
          const channels = orderedModelChannels(db);
          const { model, key_configured } = channels.find(channel => channel.key_configured) ?? channels[0];
          return { model, configured: key_configured };
        })(),
      };
    },
  );

  // ── 执行证据：试答/正式会话都从这里回查 ─────────────────────────
  app.get<{
    Querystring: {
      trace_id?: string;
      session_key?: string;
      device_code?: string;
      position_id?: string;
      limit?: string;
    };
  }>("/api/v1/agent/execution-traces", async (request, reply) => {
    if (!isAdmin(request)) return reply.code(403).send(ADMIN_REQUIRED);
    const items = listExecutionTraces(db, {
      traceId: text(request.query.trace_id).trim(),
      sessionKey: text(request.query.session_key).trim(),
      deviceCode: text(request.query.device_code).trim(),
      positionId: int(request.query.position_id),
      limit: int(request.query.limit) || 50,
    });
    return { items, total: items.length };
  });

  app.get<{ Params: { trace_id: string }; Querystring: { device_code?: string; session_key?: string } }>(
    "/api/v1/agent/execution-traces/:trace_id/appointment-delivery",
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const deviceCode = text(request.query.device_code).trim();
      if (!deviceCode || !request.headers.authorization?.startsWith("Bearer ") || !hasDifyDeviceToken(db, request, deviceCode)) {
        return reply.code(403).send({ detail: "Device token or scope invalid" });
      }
      // Same result for a stale/absent plan and any trace outside this device and session.
      const inactive = { ok: true, active: false } as const;
      const traceId = text(request.params.trace_id).trim();
      const sessionKey = text(request.query.session_key).trim();
      if (!traceId || traceId.length > 120 || !sessionKey || sessionKey.length > 120) return inactive;
      const trace = db.prepare(`SELECT position_id,reply_json FROM agent_execution_trace
        WHERE trace_id=? AND device_code=? AND session_key=? AND engine='agent' AND status='succeeded'
          AND delivery_status IN ('','unknown')`).get(traceId, deviceCode, sessionKey);
      const plan = safeJson(String(trace?.reply_json || "")).appointment_delivery as
        (Partial<NonNullable<ReturnType<typeof privateAppointmentNotice>>> & { account_id?: string; generation?: string; turn_id?: string }) | undefined;
      if (!trace || !plan?.location || !/^\d{1,40}$/u.test(String(plan.turn_id ?? ""))) return inactive;
      const device = db.prepare("SELECT account_id FROM bridge_devices WHERE device_code=?").get(deviceCode);
      const account = String(device?.account_id ?? "");
      const mode = replyModeRow(db, deviceCode);
      const positionId = Number(trace.position_id);
      if (!isDirectRecipient(account, sessionKey) || account !== plan.account_id || (mode?.generation ?? "") !== plan.generation
        || mode?.phase === "waiting" || mode?.phase === "applying" || deviceReplyProvider(db, deviceCode) !== "agent"
        || positionOfDevice(db, deviceCode) !== positionId || positionRow(db, positionId)?.status !== "enabled"
        || appointmentSettings(db, deviceCode).enabled || accountPaused(db, deviceCode)
        || oldCustomerPolicy(db, deviceCode, sessionKey) === "paused") return inactive;
      const conversations = db.prepare(`SELECT c.state,c.takeover,c.recruit_status,a.arrival_status
        FROM agent_conversations c JOIN agent_archive a ON a.session_key=c.external_conversation_id
        WHERE c.device_code=? AND c.external_conversation_id=? AND a.position_id=? LIMIT 2`).all(deviceCode, sessionKey, positionId);
      const [conversation] = conversations;
      if (conversations.length !== 1 || conversation.state !== "active" || conversation.takeover
        || conversation.recruit_status === "disqualified" || conversation.arrival_status) return inactive;
      const current = privateAppointmentNotice(db, deviceCode, sessionKey);
      return { ok: true, active: Boolean(current?.location && current.text === plan.text && current.date === plan.date
        && current.time === plan.time && JSON.stringify(current.location) === JSON.stringify(plan.location)) };
    },
  );

  app.post<{ Params: { trace_id: string }; Body: Record<string, unknown> }>(
    "/api/v1/agent/execution-traces/:trace_id/delivery",
    async (request, reply) => {
      if (!isAdmin(request) && !isValidDeviceToken(db, request)) return reply.code(403).send(ADMIN_REQUIRED);
      const traceId = text(request.params.trace_id).trim().slice(0, 120);
      const status = text(request.body?.status).trim();
      if (!traceId || !["sent", "failed", "unknown", "skipped"].includes(status)) {
        return reply.code(422).send({ detail: "trace_id and status(sent/failed/unknown/skipped) are required" });
      }
      const deviceCode = text(request.body?.device_code);
      const sessionKey = text(request.body?.session_key);
      const ownsReceiptDevice = Boolean(deviceCode && hasDifyDeviceToken(db, request, deviceCode));
      const agentAnchor = db.prepare("SELECT device_code,contact_id FROM recontact_anchors WHERE trace_id=? AND provider='agent'")
        .get(traceId) as { device_code: string; contact_id: string } | undefined;
      if (agentAnchor && (!ownsReceiptDevice || agentAnchor.device_code !== deviceCode || agentAnchor.contact_id !== sessionKey)) {
        return reply.code(403).send({ detail: "回执与复聊触发记录的设备或会话不匹配" });
      }
      const appointment = db.prepare(`SELECT device_code,session_key,reply_json,delivery_status
        FROM agent_execution_trace WHERE trace_id=?`).get(traceId);
      const appointmentPlan = safeJson(String(appointment?.reply_json || "")).appointment_delivery as
        { account_id?: string } | undefined;
      if (appointmentPlan && (!ownsReceiptDevice || appointment?.device_code !== deviceCode || appointment.session_key !== sessionKey
        || db.prepare("SELECT account_id FROM bridge_devices WHERE device_code=?").get(deviceCode)?.account_id !== appointmentPlan.account_id)) {
        return reply.code(403).send({ detail: "回执与面试确认的设备、账号或会话不匹配" });
      }
      if (appointmentPlan && appointment?.delivery_status === "sent" && status !== "sent") {
        return reply.code(409).send({ detail: "面试确认文字已有发送回执" });
      }
      const updated = updateExecutionTraceDelivery(db, traceId, {
        status: status as "sent" | "failed" | "unknown" | "skipped",
        messageId: text(request.body?.message_id),
        detail: text(request.body?.detail || request.body?.error),
        deviceCode,
        sessionKey,
        nodeKey: text(request.body?.node_key),
      });
      if (!updated) return reply.code(404).send({ detail: "Execution trace not found" });
      if (status === "sent" && ownsReceiptDevice) {
        optionalRecontact(db,()=>finishRecontactAnchor(db,traceId,deviceCode,sessionKey),
          error=>request.log.warn({event:"recontact_receipt_failed",traceId,err:error},"复聊调度失败，保留原回复回执"));
      }
      return { ok: true, trace_id: traceId, delivery_status: status };
    },
  );

  app.post<{ Body: Record<string, unknown> }>("/api/v1/agent/execution-traces", async (request, reply) => {
    if (!isAdmin(request) && !isValidDeviceToken(db, request)) return reply.code(403).send(ADMIN_REQUIRED);
    const positionId = int(request.body?.position_id);
    const requestText = text(request.body?.request_text || request.body?.text);
    if (positionId <= 0 || !requestText.trim()) return reply.code(422).send({ detail: "position_id and request_text are required" });
    const row = positionRow(db, positionId);
    if (!row) return reply.code(404).send({ detail: "position not found" });
    const facts = buildFacts(db, row);
    const traceId = writeExecutionTrace(db, {
      traceId: text(request.body?.trace_id).trim() || undefined,
      sessionKey: text(request.body?.session_key),
      deviceCode: text(request.body?.device_code),
      positionId,
      engine: text(request.body?.engine) === "dify" ? "dify" : "agent",
      flowVersion: int(request.body?.flow_version),
      flowStatus: text(request.body?.flow_status),
      stage: text(request.body?.stage),
      nodeKey: text(request.body?.node_key),
      requestText,
      facts,
      factSources: buildFactSources(row, facts),
      status: "received",
    });
    return { ok: true, trace_id: traceId };
  });

  // ── 客户端：开场清单 + 人设 ────────────────────────────────────
  // 鉴权与媒体下载同一套：X-Profile-Token（服务间）或设备 Bearer token。
  app.get<{ Querystring: { device_code?: string; mode?: string } }>(
    "/api/v1/agent/opening",
    async (request, reply) => {
      if (!authorizeProfileRequest(request) && !isValidDeviceToken(db, request)) {
        return reply.code(403).send({ detail: "Not authenticated" });
      }
      const deviceCode = text(request.query.device_code).trim();
      if (!deviceCode) return reply.code(422).send({ detail: "device_code is required" });
      if (deviceReplyProvider(db, deviceCode) === "dify") {
        if (!ownsReplyDevice(db, request, deviceCode)) return reply.code(403).send(ADMIN_REQUIRED);
        const positionId = positionOfDevice(db, deviceCode);
        return { position_id: positionId, persona: "", items: [], opening_version: openingVersion(positionId, []), provider: "dify", detail: "开场与对话由 Dify 管理" };
      }
      const positionId = positionOfDevice(db, deviceCode);
      if (positionId <= 0) {
        return { position_id: 0, persona: "", items: [], opening_version: openingVersion(0, []), detail: "设备未绑定岗位" };
      }
      const position = positionRow(db, positionId);
      if (position && position.status !== "enabled") {
        return { position_id: positionId, persona: "", items: [], opening_version: openingVersion(positionId, []), detail: "岗位已停用" };
      }
      // 账号级急停（agent_account_controls.paused）必须把开场一起停掉。
      // 原来急停只拦 POST /api/v1/agent/chat，而固定开场是客户端拿着这份清单
      // 自己直接发的（不经过 chat），于是「已暂停」的账号仍会在客户第一次来消息时
      // 把开场广告发出去——急停等于漏了一条最大的发送口。
      // 这里返回空 items：客户端 brain._refresh_config 用 ok=bool(items) 判定，
      // 空清单即「没有开场可播」，一条都不发；opening_sent_at 也不会被写，
      // 恢复后开场照常补发，不会永久丢失。
      if (accountPaused(db, deviceCode)) {
        return { position_id: positionId, persona: "", items: [], paused: true,
          opening_version: openingVersion(positionId, []), detail: "账号已暂停自动回复，开场暂不下发" };
      }
      const items = request.query.mode === "flow" ? firstFlowSegment(db, positionId) : openingOf(db, positionId).map((item) => {
        const kind = String(item.kind);
        const base = {
          seq: Number(item.seq), kind, content: String(item.content ?? ""),
          media_name: String(item.media_name ?? ""), delay_ms: Number(item.delay_ms ?? 2000),
        };
        // 位置卡必须把坐标一起下发，否则客户端只会看到一段 JSON 文本，
        // 生成卡片时判「缺坐标」直接跳过（2026-11-25 实测踩过）。
        return kind === "location" ? { ...base, location: parseOpeningLocation(item.content) } : base;
      });
      const followup = request.query.mode !== "flow" && liveOpeningRecontact(db,positionId,deviceCode);
      return {
        position_id: positionId,
        persona: personaOf(db, positionId),
        items,
        opening_version: openingVersion(positionId, items),
        ...(followup && hasDifyDeviceToken(db,request,deviceCode) && { opening_recontact: {
          account_id:followup.account_id, generation:replyModeRow(db,deviceCode)?.generation ?? "",
          card_seq:followup.cardSeq, enabled_at:followup.enabled_at,
        } }),
      };
    },
  );

  // ── 客户端：这个会话是不是已经发过开场（每个用户只发一次）──────
  // 权威标记在服务端（agent_conversations.opening_sent_at / opening_log），
  // 客户端本地账本会随重装丢，只有这里能保证「换机也不重发」。
  app.get<{ Querystring: { device_code?: string; session_key?: string; card_version?: string; card_seq?: string } }>(
    "/api/v1/agent/opening/state",
    async (request, reply) => {
      if (!authorizeProfileRequest(request) && !isValidDeviceToken(db, request)) {
        return reply.code(403).send({ detail: "Not authenticated" });
      }
      const deviceCode = text(request.query.device_code).trim();
      const sessionKey = text(request.query.session_key).trim().slice(0, 64);
      if (!deviceCode || !sessionKey) {
        return reply.code(422).send({ detail: "device_code and session_key are required" });
      }
      // 判定维度是企微账号（账号换了机器也共享），会话键里带 account 前缀。
      const accountId = accountIdOfSession(sessionKey);
      const row = db.prepare(
        `SELECT opening_sent_at FROM agent_conversations
         WHERE external_conversation_id=?
           AND (?='' OR COALESCE(account_id,'')='' OR account_id=?)
         ORDER BY CASE WHEN COALESCE(opening_sent_at,'')<>'' THEN 0 ELSE 1 END, id DESC
         LIMIT 1`,
      ).get(sessionKey, accountId, accountId) as { opening_sent_at?: string } | undefined;
      const marked = String(row?.opening_sent_at ?? "").trim();
      // 双保险：列被清空/老数据还没回填时，opening_log 里有成功记录也算发过。
      const logged = db.prepare(
        "SELECT 1 FROM opening_log WHERE session_key=? AND status='sent' LIMIT 1",
      ).get(sessionKey) as { 1?: number } | undefined;
      const positionId = positionOfDevice(db, deviceCode);
      let cardPermission: "allow" | "hold" | "retry" | undefined;
      if (request.query.card_version !== undefined) {
        if (!hasDifyDeviceToken(db, request, deviceCode)) return reply.code(403).send(ADMIN_REQUIRED);
        const device = db.prepare("SELECT account_id FROM bridge_devices WHERE device_code=?").get(deviceCode);
        const openings = openingOf(db, positionId);
        const card = openings.find(item => item.seq === int(request.query.card_seq) && item.kind === "location");
        const stopped = db.prepare(`SELECT 1 FROM agent_conversations WHERE device_code=? AND external_conversation_id=?
          AND (takeover=1 OR recruit_status='disqualified')`).get(deviceCode, sessionKey);
        if (replyModePending(db, deviceCode) || accountPaused(db, deviceCode)) cardPermission = "retry";
        else if (!isDirectRecipient(String(device?.account_id ?? ""), sessionKey) || stopped
            || oldCustomerPolicy(db, deviceCode, sessionKey) === "paused" || deviceReplyProvider(db, deviceCode) !== "agent"
            || positionRow(db, positionId)?.status !== "enabled" || !card || !parseOpeningLocation(card.content)
            || openingVersion(positionId, openings) !== request.query.card_version) cardPermission = "hold";
        else cardPermission = "allow";
      }
      return {
        ok: true,
        sent: Boolean(marked) || Boolean(logged),
        sent_at: marked,
        source: marked ? "conversation" : logged ? "opening_log" : "",
        position_id: positionId,
        ...(cardPermission && { card_permission: cardPermission }),
      };
    },
  );

  // ── 客户端：开场逐条回执（失败也记，不驱动流程）──────────────────
  app.post<{ Body: Record<string, unknown> }>(
    "/api/v1/agent/opening/log",
    async (request, reply) => {
      if (!authorizeProfileRequest(request) && !isValidDeviceToken(db, request)) {
        return reply.code(403).send({ detail: "Not authenticated" });
      }
      const body = request.body ?? {};
      if (body.opening_rounds !== undefined) {
        const device = text(body.device_code).trim();
        if (!device || !hasDifyDeviceToken(db,request,device)) return reply.code(403).send(ADMIN_REQUIRED);
        if (!Array.isArray(body.opening_rounds) || body.opening_rounds.length>20
          || body.opening_rounds.some(row=>!row || typeof row!=="object" || Array.isArray(row)))
          return reply.code(422).send({detail:"开场回执格式无效"});
        noteOpeningRecontact(db,device,positionOfDevice(db,device),text(body.account_id),
          text(body.generation),text(body.opening_version),body.opening_rounds);
        return {ok:true};
      }
      const sessionKey = text(body.session_key).trim();
      if (!sessionKey) return reply.code(422).send({ detail: "session_key is required" });
      // 与 opening/state 用同一个截断长度，否则两处查不到同一行
      const sessionId = sessionKey.slice(0, 64);
      const status = text(body.status).trim() || "pending";
      if (!["pending", "sent", "failed", "skipped"].includes(status)) {
        return reply.code(422).send({ detail: "status 不合法" });
      }
      db.prepare(
        `INSERT INTO opening_log(session_key, device_code, position_id, seq, kind, status, error, created_at)
         VALUES (?,?,?,?,?,?,?,CURRENT_TIMESTAMP)`,
      ).run(
        sessionId,
        text(body.device_code).slice(0, 64),
        int(body.position_id),
        int(body.seq),
        text(body.kind).slice(0, 16),
        status,
        text(body.error).slice(0, 500),
      );
      // 开场「每个用户一次」的权威落点（2026-11-29）：只要有任意一条真的发出去，
      // 就给会话盖上时间戳。判定按企微账号，不按设备——同一账号换机器不重发。
      // 只写第一次，不覆盖原时间。
      if (status === "sent") {
        const device = text(body.device_code).trim().slice(0, 64);
        const accountId = accountIdOfSession(sessionId) || (db.prepare(
          "SELECT account_id FROM bridge_devices WHERE device_code=?",
        ).get(device) as { account_id?: string } | undefined)?.account_id || "";
        db.prepare(
          `UPDATE agent_conversations SET opening_sent_at=CURRENT_TIMESTAMP
           WHERE external_conversation_id=?
             AND (?='' OR COALESCE(account_id,'')='' OR account_id=?)
             AND COALESCE(opening_sent_at,'')=''`,
        ).run(sessionId, accountId, accountId);
      }
      const traceId = writeExecutionTrace(db, {
        sessionKey,
        deviceCode: text(body.device_code).trim(),
        positionId: int(body.position_id),
        engine: "agent",
        stage: `固定开场第 ${int(body.seq)} 条`,
        nodeKey: text(body.node_key).trim(),
        requestText: "",
        status: status === "sent" ? "succeeded" : status === "failed" ? "failed" : "received",
        errorMessage: text(body.error).slice(0, 1000),
        reply: { kind: text(body.kind), seq: int(body.seq), status },
      });
      return { ok: true, trace_id: traceId };
    },
  );

  // ── 面试档案：由模型 JSON 判断结果累积，运营/调试台可查 ──────────
  app.get<{ Querystring: { session_key?: string } }>(
    "/api/v1/agent/archive",
    async (request, reply) => {
      if (!isAdmin(request)) return reply.code(403).send(ADMIN_REQUIRED);
      const sessionKey = text(request.query.session_key).trim().slice(0, 120);
      if (!sessionKey) return reply.code(422).send({ detail: "session_key is required" });
      const row = db
        .prepare("SELECT * FROM agent_archive WHERE session_key=?")
        .get(sessionKey) as Record<string, unknown> | undefined;
      if (!row) return { ok: true, archive: null };
      return {
        ok: true,
        archive: {
          session_key: sessionKey,
          position_id: Number(row.position_id),
          name: String(row.name ?? ""),
          phone: String(row.phone ?? ""),
          remark: String(row.remark ?? ""),
          city: String(row.city ?? ""),
          interview_date: String(row.interview_date ?? ""),
          interview_time: String(row.interview_time ?? ""),
          interview_point: String(row.interview_point ?? ""),
          interview_address: String(row.interview_address ?? ""),
          interview_confirmed: Number(row.interview_confirmed) === 1,
          arrival_status: String(row.arrival_status ?? ""),
          updated_at: String(row.updated_at ?? ""),
        },
      };
    },
  );

  // 面试登记清单：运营侧看「时间 / 姓名 / 电话 / 面试时间 / 设备 / 通知状态」。
  // 通知状态从 bridge_commands 实时 join（sent=已推送群聊；queued=待设备发送；
  // failed=推送失败需人工在群里补一句；incomplete/no-group=条件未齐或群聊未配）。
  app.get<{ Querystring: { interview_state?: string } }>("/api/v1/agent/archive/list", async (request, reply) => {
    if (request.auth?.role !== "admin" && request.auth?.role !== "recruiter") return reply.code(403).send({ detail: "无权查看面试登记" });
    const scope = getUserScope(db, request.auth);
    // 面试状态筛选：非法值忽略（不报 422），与 candidates 接口保持同一口径。
    const requestedState = text(request.query.interview_state).trim();
    const interviewState = (["confirmed", "pending", "none", "incomplete"] as const)
      .find(state => state === requestedState) as InterviewState | undefined;
    const rows = db.prepare(
      `SELECT a.session_key, a.name, a.phone, a.city, a.remark,
              a.interview_date, a.interview_time, a.interview_confirmed,
              a.arrival_status, a.updated_at,
              c.nickname AS customer_nickname, c.device_code
         FROM agent_archive a
         LEFT JOIN agent_conversations c
           ON c.id=(SELECT cc.id FROM agent_conversations cc WHERE cc.external_conversation_id=a.session_key
             AND (SELECT COUNT(*) FROM agent_conversations same WHERE same.external_conversation_id=a.session_key)=1
             ORDER BY cc.updated_at DESC,cc.id DESC LIMIT 1)
        WHERE a.name != '' OR a.phone != '' OR a.interview_date != ''
        ORDER BY a.updated_at DESC`,
    ).all() as Array<Record<string, unknown>>;
    const notifyStmt = db.prepare(`SELECT status, simulated, contact_id, message_id, receipt_at, lease_until, error FROM bridge_commands
      WHERE device_code=? AND (idempotency_key=? OR substr(idempotency_key,1,?)=?)
      ORDER BY created_at DESC LIMIT 1`);
    const items: Array<Record<string, unknown>> = [];
    const candidateBySession = new Map(archiveCandidates(db, undefined, interviewState).map(item => [item.session_key,item]));
    for (const row of rows) {
      const sessionKey = String(row.session_key ?? "");
      // 按面试状态筛选时，只保留命中该状态的登记。
      if (interviewState && !candidateBySession.has(sessionKey)) continue;
      const shared = candidateBySession.get(sessionKey);
      const deviceCode = shared?.device_code || String(row.device_code ?? "");
      if (!canAccessDevice(scope, deviceCode)) continue;
      // agent_devices 没有 device_code 列（在 data_json 里），按 JSON 提取匹配
      const devRow = db.prepare(
        "SELECT data_json FROM agent_devices WHERE json_extract(data_json,'$.device_code')=?",
      ).get(deviceCode) as { data_json: string } | undefined;
      let groupChat = "";
      try {
        groupChat = String((JSON.parse(devRow?.data_json || "{}") as Record<string, unknown>).group_chat ?? "");
      } catch {
        groupChat = "";
      }
      // 与推送判定保持一致：电话 + 面试时间齐全即算「可推送」，姓名缺失不再阻断。
      const directArchive = sessionKey.startsWith("S:");
      const complete = directArchive ? Boolean(row.name && row.phone && row.interview_date && row.interview_time)
        : Boolean(row.phone && (row.interview_date || row.interview_time));
      let notifyStatus = !complete ? "incomplete" : !groupChat ? "no-group" : "pending";
      let notifyDetail = "";
      if (sessionKey.startsWith("dify:")) {
        const notice = difyGroupNotificationState(db, deviceCode, sessionKey, groupChat);
        notifyStatus = notice.status;
        groupChat = notice.target;
      } else {
        const group = groupChat.startsWith("R:") && resolveDeviceInviteGroup(db, deviceCode, groupChat);
        if (group) groupChat = group.name;
        else if (complete && groupChat) {
          notifyStatus = "group-unavailable";
          notifyDetail = "请在设备绑定群聊中重新选择当前企微账号已同步的群。";
        }
        const key = `group-notify:${sessionKey}`;
        const prefix = key + ":";
        const cmd = notifyStmt.get(deviceCode, key, prefix.length, prefix) as
          {status: string; simulated: number; contact_id: string; message_id: string; receipt_at: number | null; lease_until: number; error: string} | undefined;
        if (cmd) {
          const prefix = cmd.contact_id + ":";
          const confirmed = !cmd.simulated && cmd.receipt_at !== null && cmd.contact_id.startsWith("R:")
            && cmd.message_id.startsWith(prefix) && Boolean(cmd.message_id.slice(prefix.length).trim());
          notifyStatus = cmd.status === "succeeded" ? (confirmed ? "sent" : "unknown") : cmd.status;
          if (notifyStatus === "claimed" && cmd.lease_until <= Date.now()) notifyStatus = "unknown";
          notifyDetail = notifyStatus === "failed" && cmd.error ? cmd.error : "";
          const actual = resolveDeviceInviteGroup(db, deviceCode, cmd.contact_id);
          groupChat = actual?.name || cmd.contact_id;
        } else if (notifyStatus === "pending" && (sessionKey.startsWith("manual:") || row.interview_confirmed)) {
          notifyStatus = "not-queued";
          notifyDetail = "这条登记没有进入发送队列，请人工核对后补发。";
        } else if (notifyStatus === "pending" && directArchive) {
          notifyStatus = "awaiting-confirmation";
          notifyDetail = "面试尚未确认，群通知未入队。";
        }
      }
      const appointment = appointmentDispatchState(db, deviceCode, sessionKey);
      if (appointmentSettings(db, deviceCode).enabled || appointment) {
        notifyStatus = appointment?.status ?? (complete && !row.interview_confirmed ? "awaiting-confirmation" : "incomplete");
        notifyDetail = appointment?.detail || (!appointment ? "待确认预约、姓名手机号及企微客户身份；手动登记须先关联真实会话。" : "");
        if (appointment) groupChat = resolveDeviceInviteGroup(db, deviceCode, appointment.group_id)?.name || appointment.group_id;
      }
      items.push({
        session_key: sessionKey,
        position_id: shared?.position_id,
        recruit_status: shared?.status,
        customer_nickname: shared?.nickname || String(row.customer_nickname ?? ""),
        device_code: deviceCode,
        ...(shared?.has_conversation && { customer_id: shared.customer_id }),
        group_chat: groupChat,
        name: shared?.name || String(row.name ?? ""),
        phone: shared?.phone || String(row.phone ?? ""),
        remark: String(shared?.remark ?? row.remark ?? ""),
        city: shared?.city || String(row.city ?? ""),
        interview_date: String(row.interview_date ?? ""),
        interview_time: String(row.interview_time ?? ""),
        interview_confirmed: Boolean(row.interview_confirmed),
        interview_point: shared?.interview_point || "",
        interview_address: shared?.interview_address || "",
        arrival_status: String(row.arrival_status ?? ""),
        notify_status: notifyStatus,
        ...(appointment && { appointment_dispatch: appointment }),
        ...(notifyDetail && { notify_detail: notifyDetail }),
        updated_at: String(row.updated_at ?? ""),
        has_conversation: shared?.has_conversation === true,
      });
    }
    return { items };
  });
  // 候选人员管理（2026-11-20）：把面试登记聚合成前端 CandidateView 需要的行。
  // 之前前端明确写着「后端 /api/v1/agent/candidates 返回 404」，页面一直是空壳、
  // 不发起任何请求，所以登记数据和候选页是两套完全不通的东西。
  app.get<{ Querystring: Record<string, string> }>(
    "/api/v1/agent/candidates",
    async (request, reply) => {
      if (request.auth?.role !== "admin") {
        return reply.code(403).send({ detail: "Admin access required" });
      }
      const q = request.query ?? {};
      const status = String(q.status ?? "invited");
      // 面试状态筛选：非法值忽略（不报 422），只在四个合法值上生效。
      const requestedInterviewState = String(q.interview_state ?? "").trim();
      const interviewState = (["confirmed", "pending", "none", "incomplete"] as const)
        .find(state => state === requestedInterviewState) as InterviewState | undefined;
      const recruiterFilter = String(q.recruiter_id ?? "").trim();
      const eventDate = String(q.event_date ?? "").trim();
      const interviewDate = String(q.interview_date ?? "").trim();
      const page = Math.max(1, Number(q.page ?? 1) || 1);
      const pageSize = Math.min(200, Math.max(1, Number(q.page_size ?? 50) || 50));

      const all = recruitmentCandidates(db, interviewState);
      const stats = {
        total: all.length,
        invited: all.filter((item) => item.status === "invited").length,
        disqualified: all.filter((item) => item.status === "disqualified").length,
        checked_in: all.filter((item) => item.status === "checked_in").length,
        communicating: all.filter((item) => item.status === 'communicating').length,
        pending_information: all.filter((item) => item.status === 'pending_information').length,
      };

      const filtered = all.filter((item) => {
        if (status !== 'all' && item.status !== status) return false;
        if (recruiterFilter && item.recruiter_id !== recruiterFilter) return false;
        if (eventDate && !String(item.event_at || '').startsWith(eventDate)) return false;
        if (interviewDate && item.interview_date !== interviewDate) return false;
        return true;
      });

      const start = (page - 1) * pageSize;
      return {
        items: filtered.slice(start, start + pageSize),
        total: filtered.length,
        stats,
      };
    },
  );

  app.get<{Params:{key:string};Querystring:{before_id?:string}}>("/api/v1/agent/candidates/:key/messages",async(request,reply)=>{
    if(request.auth?.role!=='admin') return reply.code(403).send({detail:'Admin access required'});
    const direct = candidateConversation(db,request.params.key);
    if (request.params.key.startsWith('dify:') && !direct) return reply.code(404).send({detail:'这条登记没有关联对话'});
    const archive=db.prepare('SELECT session_key FROM agent_archive WHERE session_key=?').get(request.params.key);
    if(!archive && !direct) return reply.code(404).send({detail:'记录不存在或没有关联对话'});
    const matches=(db.prepare('SELECT COUNT(*) n FROM agent_conversations WHERE external_conversation_id=?').get(request.params.key) as {n:number}).n;
    if(!direct && matches>1) return reply.code(409).send({detail:'此旧登记关联多个设备，需先核对会话，不能自动选择对话记录'});
    const conversation=direct || db.prepare(`SELECT device_code,customer_id,nickname FROM agent_conversations
      WHERE external_conversation_id=? ORDER BY updated_at DESC,id DESC LIMIT 1`).get(request.params.key) as {device_code:string;customer_id:string;nickname:string}|undefined;
    if(!conversation) return reply.code(404).send({detail:'这条登记没有关联对话'});
    const before=Number(request.query.before_id)||Number.MAX_SAFE_INTEGER;
    const items=db.prepare(`SELECT id,direction,content,status,created_at FROM agent_messages
      WHERE device_code=? AND customer_id=? AND id<? ORDER BY id DESC LIMIT 201`).all(conversation.device_code,conversation.customer_id,before);
    return {conversation,items:items.slice(0,200).reverse(),has_more:items.length>200};
  });

  app.post<{ Params: { key: string } }>("/api/v1/agent/archive/:key/followup-summary", async (request, reply) => {
    if (request.auth?.role !== "admin") return reply.code(403).send({ detail: "Admin access required" });
    const [record] = archiveCandidates(db, request.params.key);
    if (!record) return reply.code(404).send({ detail: "面试登记不存在" });
    if (!record.has_conversation) {
      return reply.code(409).send({ code: "no_conversation", detail: "暂无可分析的对话" });
    }
    const privateValues = [record.name, record.nickname, record.phone].map(value => value.trim()).filter(value => value.length >= 2);
    const lines = followupChatLines(db, record.device_code, record.customer_id, privateValues);
    if (!lines.some(line => line.direction === "inbound")) {
      return reply.code(409).send({ code: "no_candidate_messages", detail: "还没有可分析的候选人文字消息" });
    }
    if (!modelChannels(db).some(channel => channel.key_configured && supportsFollowup(channel.model))) {
      return reply.code(503).send({ detail: "AI 摘要需要配置受支持的非思考模型，请联系管理员" });
    }
    try {
      return await generateFollowupSummary(db, lines, privateValues);
    } catch {
      return reply.code(502).send({ detail: "AI 摘要生成失败，请重试" });
    }
  });

  app.post<{ Params: { key: string }; Body: Record<string, unknown> }>("/api/v1/agent/archive/:key/recover-group-notice", async (request, reply) => {
    if (!isAdmin(request)) return reply.code(403).send(ADMIN_REQUIRED);
    const body = request.body ?? {};
    const code = text(body.device_code).trim(), session = request.params.key;
    const textId = text(body.text_command_id).trim(), locationId = text(body.location_command_id).trim();
    if (!code || !session || !textId || !locationId || textId === locationId) return reply.code(422).send({detail:"缺少原会话或私聊发送回执。"});
    const result = recoverAppointmentGroupNotice(db,bridge,code,session,textId,locationId);
    if ("detail" in result) return reply.code(409).send(result);
    return reply.code(result.status === "queued" || result.status === "claimed" ? 202 : 200).send(result);
  });

  // 面试到达状态：运营在面试登记面板把约定时间到了的客户标记「已到达/爽约」。
  app.put<{ Params: { key: string }; Body: Record<string, unknown> }>(
    "/api/v1/agent/archive/:key/arrival",
    async (request, reply) => {
      if (request.auth?.role !== "admin") return reply.code(403).send({ detail: "Admin access required" });
      const key = request.params.key;
      const status = String((request.body ?? {}).arrival_status ?? "");
      if (!["", "arrived", "noshow"].includes(status)) {
        return reply.code(422).send({ detail: "arrival_status 只能是空 / arrived / noshow" });
      }
      const result = db.prepare(
        "UPDATE agent_archive SET arrival_status=?, updated_at=CURRENT_TIMESTAMP WHERE session_key=?",
      ).run(status, key);
      return result.changes ? { ok: true } : reply.code(404).send({ detail: "登记不存在" });
    },
  );

  // 面试登记备注供登记详情核对。
  app.put<{ Params: { key: string }; Body: Record<string, unknown> }>(
    "/api/v1/agent/archive/:key/remark",
    async (request, reply) => {
      if (request.auth?.role !== "admin") return reply.code(403).send({ detail: "Admin access required" });
      const remark = String((request.body ?? {}).remark ?? "").trim().slice(0, 64);
      const result = db.prepare(
        "UPDATE agent_archive SET remark=?, updated_at=CURRENT_TIMESTAMP WHERE session_key=?",
      ).run(remark, request.params.key);
      return result.changes ? { ok: true, remark } : reply.code(404).send({ detail: "登记不存在" });
    },
  );

  // 手动新建约面试：运营自己约好的客户（没走 Agent 对话）也进登记清单，
  // 同样享受群聊通知。session_key 用 manual: 前缀避免和真实会话混淆。
  app.post<{ Body: Record<string, unknown> }>("/api/v1/agent/archive/manual", async (request, reply) => {
    if (request.auth?.role !== "admin") return reply.code(403).send({ detail: "Admin access required" });
    const body = request.body ?? {};
    const text = (key: string) => String(body[key] ?? "").trim();
    const name = text("name");
    const phone = text("phone");
    const interviewDate = text("interview_date");
    const interviewTime = text("interview_time");
    if (!name || !phone) return reply.code(422).send({ detail: "姓名和电话必填" });
    if (!interviewDate && !interviewTime) return reply.code(422).send({ detail: "面试日期与时间至少填一项" });
    const deviceCode = text("device_code");
    const manualKey = `manual:${randomUUID()}`;
    const sessionKey = deviceCode ? `manual:${deviceCode}:${manualKey}` : manualKey;
    const positionId = Number(body.position_id ?? 0) || positionOfDevice(db, deviceCode);
    const remark = text("remark").slice(0, 64);
    db.prepare(
      `INSERT INTO agent_archive(session_key, position_id, name, phone, city,
         interview_date, interview_time, remark, interview_confirmed, updated_at)
       VALUES (?,?,?,?,?,?,?,?,1,CURRENT_TIMESTAMP)`,
    ).run(sessionKey, positionId, name, phone, text("city"), interviewDate, interviewTime, remark);
    if (deviceCode) {
      queueArchiveNotice(deviceCode, sessionKey, interviewDate, () => buildArchiveNoticeLine(db, {
        name, phone, positionId, interviewDate, interviewTime,
      }));
    }
    return { ok: true, session_key: sessionKey };
  });

  app.post<{ Body: Record<string, unknown> }>("/api/v1/agent/faq-media/validate", async (request, reply) => {
    const { device_code, trace_id, session_key, name } = request.body ?? {};
    const deviceCode = text(device_code).trim();
    if (!hasDifyDeviceToken(db, request, deviceCode)) return reply.code(403).send(ADMIN_REQUIRED);
    const trace = readExecutionTrace(db, text(trace_id));
    const stale = () => reply.code(409).send({ detail: "问答素材计划已失效" });
    if (!trace || trace.device_code !== deviceCode || trace.session_key !== session_key || trace.status !== "succeeded" ||
        trace.engine !== deviceReplyProvider(db, deviceCode) || replyModePending(db, deviceCode) ||
        !text(session_key).startsWith("S:") || typeof name !== "string") return stale();
    const blocked = db.prepare("SELECT 1 FROM agent_conversations WHERE device_code=? AND external_conversation_id=? AND (takeover=1 OR recruit_status='disqualified')")
      .get(deviceCode, text(session_key));
    if (blocked || oldCustomerPolicy(db, deviceCode, text(session_key)) === "paused") return stale();
    const positionId = Number(trace.position_id);
    const position = positionRow(db, positionId);
    const initial = positionOfDevice(db, deviceCode);
    if (!position || position.status !== "enabled" || (trace.engine === "agent" ? initial !== positionId :
      !recruitmentPositionAvailable(db, deviceCode, initial, positionId, false))) return stale();
    const planned = trace.reply as { faq?: { id?: number }; messages?: Array<{ type?: string; content?: string; name?: string }> };
    if (!planned?.faq?.id || !Array.isArray(planned.messages) ||
        !planned.messages.some(item => item.name === name && (item.type === "image" || item.type === "video"))) return stale();
    const knowledge = trace.engine === "dify" ? difyContext(db, positionId)?.knowledge ?? [] :
      positionKnowledge(db, positionId, buildFacts(db, position));
    const current = faqMediaForQuestion(db, positionId, text(trace.request_text), knowledge);
    if (!current || current.faq_id !== planned.faq.id ||
        normalizeFaqUtterance(current.answer) !== normalizeFaqUtterance(text(planned.messages[0]?.content)) ||
        !current.messages.some(item => "name" in item && item.name === name)) return stale();
    return { ok: true };
  });

  // ── 一轮对话 ──────────────────────────────────────────────────
  app.post<{ Body: Record<string, unknown> }>("/api/v1/agent/chat", async (request, reply) => {
    // 客户端（设备令牌）与调试台（管理员 JWT）都可调：对话链路的两个调用方
    const body = request.body ?? {};
    const deviceCode = text(body.device_code).trim();
    if (!isAdmin(request) && (!deviceCode || !hasDifyDeviceToken(db, request, deviceCode))) {
      return reply.code(403).send(ADMIN_REQUIRED);
    }
    if (deviceCode && replyModePending(db, deviceCode)) {
      return { ok: false, code: "reply_mode_pending", error: "回复来源正在切换" };
    }
    // 账号级急停：客户端目前不读 ai_paused，所以必须由后端在生成前拦住 AI 回复。
    // 借用 reply_mode_pending 这个 code 是为了兼容尚未升级的客户端——旧客户端对它的
    // 处理就是「不发送、保持待回复」，正好等于急停想要的效果。等客户端能读 ai_paused
    // 之后，可以换成独立 code（如 account_paused）再升级这里。
    // 只拦 AI 生成；人工发送（manual-reply / bridge_commands）不受影响。
    if (deviceCode && accountPaused(db, deviceCode)) {
      return { ok: false, code: "reply_mode_pending", detail: "账号已暂停自动回复，请到网页处理" };
    }
    if (deviceCode && deviceReplyProvider(db, deviceCode) === "dify") {
      const input = text(body.text).trim();
      if (!input || input.length > 2000) return reply.code(422).send({ detail: "text is required (max 2000)" });
      const admin = isAdmin(request);
      return generateDifyReply(db, { deviceCode, positionId: positionOfDevice(db, deviceCode),
        sessionKey: admin && body.dry !== true ? `admin:${request.auth?.id}:${text(body.session_key).trim().slice(0,100)}` : text(body.session_key).trim().slice(0,120),
        text: input, dry: body.dry === true, ordered: body.ordered_reply === true, faqMedia: body.faq_media === true && body.ordered_reply === true,
        turnId: !admin && /^[A-Za-z0-9_-]{1,80}$/.test(text(body.turn_id)) ? text(body.turn_id) : undefined,
        canWriteRegistration: hasDifyDeviceToken(db,request,deviceCode) });
    }
    const requestedPosition = int(body.position_id);
    const positionId = deviceCode ? positionOfDevice(db, deviceCode) : requestedPosition;
    if (deviceCode && requestedPosition && requestedPosition !== positionId) {
      return reply.code(409).send({ detail: "系统 Agent 只能使用该设备绑定的岗位" });
    }
    if (body.preview === true) {
      if (!isAdmin(request)) return reply.code(403).send(ADMIN_REQUIRED);
      if (body.session_key || deviceCode) return reply.code(422).send({ detail: '模拟回答不能绑定真实会话或设备' });
    }
    if (positionId <= 0) return reply.code(422).send({ detail: "position_id or device_code is required" });

    const input = text(body.text).trim();
    if (!input) return reply.code(422).send({ detail: "text is required" });
    const sentSummary = Array.isArray(body.sent_summary)
      ? body.sent_summary.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).slice(0, 50)
      : undefined;

    const row = positionRow(db, positionId);
    if (!row) return reply.code(404).send({ detail: "position not found" });
    if (row.status !== "enabled" && body.dry !== true && body.preview !== true) {
      return reply.code(409).send({ detail: "该岗位已停用，不能生成真实回复" });
    }
    const favoriteLocation = isAdmin(request) && (body.dry === true || body.preview === true)
      ? previewFavoriteLocation(input, safeJson(row.data_json).interview_points, row.status === "enabled") : undefined;

    // ── 会话记忆在服务端（2026-11-17）──────────────────────────
    // 传 session_key 时，全量上下文存 agent_session 表，客户端只报
    // 「这个会话来了这句话」，不传历史；不传 session_key 走旧的无状态
    // history 参数（/dev 调试台兼容）。开场序列是岗位配置，每轮现读注入。
    const sessionKey = text(body.session_key).trim().slice(0, 120);
    const oldReplyPaused = () => deviceCode && sessionKey && body.dry !== true && oldCustomerPolicy(db, deviceCode, sessionKey) === "paused";
    if (oldReplyPaused()) return oldCustomerPaused;
    const isTakenOver = () => Boolean(deviceCode && sessionKey && body.dry !== true && db.prepare(
      "SELECT 1 FROM agent_conversations WHERE device_code=? AND external_conversation_id=? AND takeover=1",
    ).get(deviceCode, sessionKey));
    const takeoverFailure = { ok: false, code: "human_takeover", error: "当前会话由人工接管" } as const;
    if (isTakenOver()) return takeoverFailure;
    let sessionEntries: DialogueItem[] = [];
    let sessionReset = false;
    if (sessionKey) {
      const sessionRow = db
        .prepare("SELECT position_id, context_json FROM agent_session WHERE session_key=?")
        .get(sessionKey) as { position_id: number; context_json: string } | undefined;
      if (sessionRow && Number(sessionRow.position_id) !== positionId) {
        // 会话绑到了别的岗位：视为换了业务，上下文清空重来
        sessionReset = true;
      } else if (sessionRow) {
        try {
          const parsed = JSON.parse(sessionRow.context_json) as unknown;
          if (Array.isArray(parsed)) sessionEntries = parsed as DialogueItem[];
        } catch {
          sessionEntries = [];
        }
      }
    }

    // 客户消息从消息流水补全（2026-12）：agent_session 只记成功轮次，失败/跳过的
    // 客户消息永远进不了上下文。以 agent_messages 为时间轴主线重建，assistant 轮次
    // 仍回灌 agent_session 里的完整 JSON 信封（保住 capture/interview）。
    // 换岗位重置时不再补旧流水，否则会把上一个岗位的对话带回来。
    let history: DialogueItem[];
    let hasDeviceConversation = false;
    type SyncedMessage = MessageFlowRow & { status: string; source_event_id: string; wecom_inbound_id: string | null };
    let flowRows: SyncedMessage[] = [];
    if (sessionKey) {
      if (!sessionReset && deviceCode) {
        const conversation = db.prepare(
          `SELECT customer_id FROM agent_conversations
           WHERE device_code=? AND external_conversation_id=?
           ORDER BY updated_at DESC, id DESC LIMIT 1`,
        ).get(deviceCode, sessionKey) as { customer_id: number } | undefined;
        if (conversation) {
          hasDeviceConversation = true;
          // 先取最近 200 条再按时间升序，避免老会话一次把整条流水读进来。
          flowRows = db.prepare(
            `SELECT * FROM (
               SELECT id,direction,content,created_at,status,source_event_id,wecom_inbound_id FROM agent_messages
               WHERE device_code=? AND customer_id=?
               ORDER BY created_at DESC, id DESC LIMIT 200
             ) ORDER BY created_at, id`,
          ).all(deviceCode, conversation.customer_id) as SyncedMessage[];
        }
      }
      history = rebuildHistory({ sessionEntries, messages: flowRows, limit: MAX_HISTORY_ENTRIES, input });
    } else {
      history = Array.isArray(body.history)
        ? (body.history as Array<Record<string, unknown>>)
            .filter((item) => item && typeof item === "object")
            .map((item) => {
              // 无状态模式兼容两种形状：纯文本 {role,text} 或带完整上一轮输出
              // {role, reply:{messages,capture,interview,...}}（/dev 调试台用前者）。
              const reply = (item.reply && typeof item.reply === "object" ? item.reply : null) as
                | DialogueItem["reply"]
                | null;
              return {
                role: text(item.role),
                text: text(item.text),
                // 带上企微侧时间，模型据此区分「刚才」和「上周」
                at: text(item.at) || null,
                reply: reply ?? null,
              };
            })
        : [];
    }

    const persona = personaOf(db, positionId);
    const facts = buildFacts(db, row);
    const factSources = buildFactSources(row, facts);
    const flow = readFlow(db, positionId);
    // 今天的日期给模型：interview.date 的「明天/后天」由它换算成具体几月几号
    const nowLabel = todayLabel();
    const opening: OpeningItem[] = openingOf(db, positionId).map((item) => ({
      kind: String(item.kind ?? "text"),
      content: String(item.content ?? ""),
      media_name: String(item.media_name ?? ""),
    }));
    // 编排：system(人设+今天日期+事实+话术库+规则) + 开场序列 + 全量历史 + 当前这句
    // （DeepSeek 无状态多轮拼接；上下文归服务端持有）
    const knowledge = positionKnowledge(db, positionId, facts);
    const normalizedQuestion = shiftQuestionKey(input);
    const shiftAnswers = SHIFT_QUESTION.test(normalizedQuestion) ? knowledge.filter(item =>
      item.scope === "position" && shiftQuestionKey(item.question) === normalizedQuestion) : [];
    const confirmedShiftAnswer = shiftAnswers.length === 1 ? shiftAnswers[0].answer : "";
    const faqMatch = (body.faq_media === true && body.ordered_reply === true) || body.preview === true || body.dry === true
      ? faqMediaForQuestion(db, positionId, input, knowledge) : undefined;
    // 会话备注（企微里改过就取最新值）：智能体称呼客户用，不自己编名字。
    const customerName = (db.prepare(
      `SELECT nickname FROM agent_conversations
       WHERE external_conversation_id=? AND device_code=?
       ORDER BY updated_at DESC, id DESC LIMIT 1`
    ).get(sessionKey, deviceCode) as { nickname?: string } | undefined)?.nickname || "";
    const device = deviceCode && sessionKey && hasDifyDeviceToken(db, request, deviceCode)
      ? db.prepare("SELECT account_id FROM bridge_devices WHERE device_code=?").get(deviceCode) as { account_id: string } | undefined
      : undefined;
    const directAppointment = Boolean(device && isDirectRecipient(device.account_id, sessionKey));
    const dispatchEnabled = Boolean(deviceCode && appointmentSettings(db, deviceCode).enabled);
    const consentEnabled = directAppointment || dispatchEnabled;
    const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
    const consentDraft = consentEnabled && sessionKey && !sessionReset
      ? db.prepare("SELECT interview_date,interview_time,interview_confirmed,name,phone FROM agent_archive WHERE session_key=? AND position_id=?").get(sessionKey, positionId) : undefined;
    const turnId = text(body.turn_id);
    const deliveredRecruitment = directAppointment && hasDeviceConversation && !sessionReset
      ? latestRecruitmentOutbound(db, deviceCode, sessionKey, turnId, isEmojiOnly(input)) : undefined;
    const contact = contactFromHistory(history, input, directAppointment, deliveredRecruitment?.text ?? "");
    const savedContact = directAppointment && hasDeviceConversation ? consentDraft : undefined;
    const unsolicitedName = directAppointment && hasDeviceConversation && !savedContact?.name && !savedContact?.phone
      && /^[\u4e00-\u9fa5]{2,4}[\s,，、:：]*1[3-9]\d{9}$/u.test(input.trim())
      ? backfillNameCandidates(input, true, true).find(validApplicantName) : undefined;
    const submittedName = /^面试入职日期\s*[:：]/mu.test(input) && /^(?:名字|姓名)\s*[:：]/mu.test(input)
      ? backfillNameCandidates(input, true, true).find(validApplicantName) : undefined;
    const statedName = unsolicitedName || submittedName || backfillNameCandidates(input, false)[0];
    const statedPhone = new Set(backfillPhoneCandidates(input));
    const registrationContact = directAppointment && hasDeviceConversation ? {
      name: statedName || text(savedContact?.name) || contact.name,
      phone_received: Boolean(contact.phone || savedContact?.phone),
    } : undefined;
    const confirmationIdentity = directAppointment && device && hasDeviceConversation && !isAdmin(request)
      && body.dry !== true && body.ordered_reply === true && body.durable_appointment_delivery === true
      && /^\d{1,40}$/.test(turnId)
      ? { turn_id: turnId, account_id: device.account_id, generation: replyModeRow(db, deviceCode)?.generation ?? "" }
      : undefined;
    const recentPrompts: string[] = [];
    for (const item of history.slice(-MAX_HISTORY_ENTRIES)) {
      if (item.role === "customer" && !isUnrelatedAppointmentQuestion(item.text || "")
        && ["decline", "tentative"].includes(appointmentConsentSignal(item.text || ""))) recentPrompts.length = 0;
      if (item.role === "agent") {
        for (const message of item.reply?.messages ?? []) {
          if (message.type === "text" && message.content) recentPrompts.push(message.content);
        }
      }
    }
    const recurringHours = facts.interview_time || facts.interview_time_text || "";
    const positionSchedule = safeJson(row?.data_json || "");
    const managedCalendar = Array.isArray(positionSchedule.interview_extra_slots);
    const configuredWeekdays = Array.isArray(positionSchedule.interview_days)
      ? positionSchedule.interview_days.map(day => "日一二三四五六".indexOf(String(day).replace(/^(?:周|星期)/, "").replace("天", "日"))).filter(day => day >= 0) : [];
    const regularWeekday = /^(?:每)?(?:周|星期)([日天一二三四五六])\s*(?=上午|下午|中午|晚上|早上|\d)/u.exec(recurringHours)?.[1];
    const recurringDays = configuredWeekdays.length ? configuredWeekdays
      : regularWeekday ? ["日一二三四五六".indexOf(regularWeekday.replace("天", "日"))] : [];
    const extraSlots = () => activeInterviewExtraSlots(safeJson(positionRow(db, positionId)?.data_json ?? ""));
    const interviewHours: AppointmentHours = managedCalendar ? (date, minutes) => {
      const extra = extraSlots().find(slot => slot.date === date && minutes.every(minute =>
        minute >= pointToMinutes(slot.start)! && minute <= pointToMinutes(slot.end)!));
      if (extra) return extra.start + "–" + extra.end;
      const day = new Date(date + "T00:00:00Z").getUTCDay();
      return !recurringDays.length || recurringDays.includes(day) ? recurringHours : "";
    } : recurringHours;
    const draftSlot = consentDraft && !consentDraft.interview_confirmed
      && appointmentTime(String(consentDraft.interview_date || ""), String(consentDraft.interview_time || "")) > Date.now()
      ? { date: String(consentDraft.interview_date), time: String(consentDraft.interview_time) } : undefined;
    const openingInvite = deliveredRecruitment && isAppointmentConfirmationPrompt(deliveredRecruitment.text)
      && deliveredRecruitment.text.includes("有没有时间过来厂里面找我面试");
    if (confirmationIdentity && deliveredRecruitment?.text && (draftSlot || (openingInvite && !consentDraft?.interview_confirmed) || (!consentDraft?.interview_confirmed
        && !consentDraft?.interview_date && !consentDraft?.interview_time && consentDraft?.name && consentDraft.phone
        && deliveredRecruitment.text.startsWith(registrationOfferPrefix)))) {
      const reminder = deliveredReminderForDraft(db, deviceCode, sessionKey, confirmationIdentity.account_id,
        turnId, input, draftSlot, interviewHours, deliveredRecruitment.text);
      if (reminder === "pending") {
        return { ok: false, code: "reply_mode_pending", error: "appointment_inbound_pending", detail: "等待原私聊的面试答复同步" };
      }
      if (reminder) recentPrompts.push(deliveredRecruitment.text);
    }
    const selection = managedCalendar && confirmationIdentity && !consentDraft?.interview_confirmed && deliveredRecruitment
      ? { input, today, latestText: deliveredRecruitment.text } : undefined;
    const recentInvitation = () => {
      if (!consentEnabled || sessionReset) return;
      const invitation = recentAgentAppointment(db, deviceCode, sessionKey, turnId, recentPrompts, interviewHours, draftSlot, selection);
      if (invitation?.selected && !offeredRegistrationStillOpen(db, positionId, facts, invitation)) return;
      return invitation;
    };
    const activeInvitation = recentInvitation();
    const selectedSlot = activeInvitation?.selected ? activeInvitation : undefined;
    const recentCustomerTurns = history.filter(item => item.role === "customer").reverse();
    const previousQuestion = recentCustomerTurns[0]?.text || "";
    const offeredSlot = activeInvitation || draftSlot;
    const { messages, scripts } = buildOrchestration({ persona, facts, opening, now: nowLabel, history, input, sentSummary, knowledge, mediaFaqAnswer: faqMatch?.answer, customerName: String(customerName).trim(),
      registrationContact,
      ...(consentEnabled && { appointmentConsent: { date: offeredSlot?.date || "", time: offeredSlot?.time || "", pending: Boolean(activeInvitation?.immediate), confirmed:Boolean(consentDraft?.interview_confirmed) } }) });
    const traceId = newExecutionTraceId();
    const traceBase = {
      traceId, sessionKey, deviceCode, positionId, engine: "agent" as const,
      flowVersion: Number(flow.version || 0), flowStatus: String(flow.status || ""),
      stage: flow.status === "enabled" ? "等待客户端上报实际节点" : "旧开场/人设对话",
      requestText: input, facts, factSources,
      scripts: scripts.map((script) => ({ id: script.id, title: script.title })),
    };
    const evidence = {
      trace_id: traceId, engine: "agent", position_id: positionId, session_key: sessionKey || null,
      flow: { status: flow.status, version: flow.version, entry_key: flow.entry_key, stage: traceBase.stage },
      facts, fact_sources: factSources,
      scripts: scripts.map((script) => ({ id: script.id, title: script.title })),
    };
    const attempts: ChannelAttempt[] = [];
    const saveTrace = (status: "received" | "dry_run" | "succeeded" | "failed", extra: Record<string, unknown> = {}) =>
      writeExecutionTrace(db, {
        ...traceBase, status,
        modelChannels: isAdmin(request) ? undefined : attempts,
        errorCode: typeof extra.code === "string" ? extra.code : "",
        errorMessage: typeof extra.error === "string" ? extra.error : "",
        model: typeof extra.model === "string" ? extra.model : "",
        usage: extra.usage && typeof extra.usage === "object" ? extra.usage as Record<string, unknown> : {},
        latencyMs: Number(extra.latency_ms || 0),
        reply: extra.reply && typeof extra.reply === "object" ? extra.reply as Record<string, unknown> : {},
      });

    function previousPrivateConfirmation() {
      if (!confirmationIdentity) return;
      const previous = db.prepare(`SELECT trace_id,request_text,reply_json,delivery_status FROM agent_execution_trace
        WHERE session_key=? AND device_code=? AND position_id=? AND status='succeeded'
          AND json_extract(CASE WHEN json_valid(reply_json) THEN reply_json ELSE '{}' END,'$.appointment_delivery.turn_id')=?
          AND json_extract(CASE WHEN json_valid(reply_json) THEN reply_json ELSE '{}' END,'$.appointment_delivery.account_id')=?
        ORDER BY created_at DESC LIMIT 1`).get(sessionKey, deviceCode, positionId, turnId, confirmationIdentity.account_id);
      if (!previous) return;
      const cached = safeJson(String(previous.reply_json));
      const plan = cached.appointment_delivery as NonNullable<ReturnType<typeof privateAppointmentNotice>> & typeof confirmationIdentity;
      const current = privateAppointmentNotice(db, deviceCode, sessionKey);
      if (previous.request_text !== input || plan.generation !== confirmationIdentity.generation
          || current?.text !== plan.text || current.date !== plan.date || current.time !== plan.time
          || JSON.stringify(current.location) !== JSON.stringify(plan.location)
          || !["", "sent"].includes(String(previous.delivery_status))) {
        return { ok: false, code: "appointment_confirmation_changed", error: "已登记的面试通知或发送状态已变化，请核对" };
      }
      const reply = { ...cached };
      delete reply.appointment_delivery;
      return {
        ok: true, trace_id: previous.trace_id, session_key: sessionKey,
        reply: previous.delivery_status === "sent" ? { ...reply, skip: true, messages: [] } : reply,
        ...(previous.delivery_status === "" && plan.location ? { location_card: plan.location, appointment_confirmation: true } : {}),
      };
    }
    const cachedConfirmation = previousPrivateConfirmation();
    if (cachedConfirmation) return cachedConfirmation;

    // dry：只回拼好的 prompt，不调模型、不写会话。调试台用它确认
    // 「人设 + 事实 + 话术库 + 开场 + 历史」有没有喂对。
    if (body.dry === true) {
      saveTrace("dry_run");
      return {
        ok: true,
        dry: true,
        knowledge,
        trace_id: traceId,
        evidence,
        session_key: sessionKey || null,
        messages,
        facts,
        persona,
        position_id: positionId,
        ...(faqMatch && { faq_media_candidate: { id: faqMatch.faq_id, question: faqMatch.question } }),
        ...(favoriteLocation && { favorite_location_preview: favoriteLocation }),
        scripts: scripts.map((script) => ({ id: script.id, title: script.title })),
      };
    }

    let confirmationTransaction = false;
    try {
      const binding = device?.account_id
        ? { accountId: device.account_id, modeGeneration: replyModeRow(db, deviceCode)?.generation ?? "" }
        : undefined;
      const multiScope = binding && directAppointment && hasDeviceConversation && !sessionReset
        && !isAdmin(request) && body.dry !== true && body.preview !== true && /^[0-9]{1,40}$/.test(turnId)
        && db.prepare(`SELECT 1 FROM agent_conversations c JOIN bridge_contacts b USING(device_code,customer_id)
          WHERE c.device_code=? AND c.external_conversation_id=? AND b.contact_id=c.external_conversation_id
            AND c.account_id=? AND c.state='active' AND c.takeover=0 AND c.recruit_status<>'disqualified'`)
          .get(deviceCode, sessionKey, binding.accountId)
        ? { code: deviceCode, account: binding.accountId, session: sessionKey, position: positionId }
        : undefined;
      const multi = multiScope && prepareMultiApplicantRegistration(db, multiScope, input, turnId,
        consentDraft && { ...consentDraft, name: text(consentDraft.name), phone: text(consentDraft.phone),
          interview_date: consentDraft.interview_date, interview_time: consentDraft.interview_time, interview_confirmed: consentDraft.interview_confirmed },
        activeInvitation, { facts, delivered: deliveredRecruitment?.text ?? "", previousQuestion, bareName: backfillNameCandidates(input, true)[0] });
      if (multi?.obsolete) {
        const reply = { skip: true, messages: [] };
        saveTrace("succeeded", { reply });
        return { ok: true, trace_id: traceId, evidence, session_key: sessionKey, reply };
      }
      const acknowledgement = directAppointment && hasDeviceConversation && !activeInvitation && !consentDraft?.interview_confirmed
        ? recruitmentAcknowledgement(input) : undefined;
      const getRecruitmentContext = () => [...recentCustomerTurns, ...sessionEntries.filter(item => item.role === "customer").reverse()]
        .filter(item => item.text && item.text !== "[媒体]" && !recruitmentAcknowledgement(item.text))
        .sort((a, b) => (Date.parse(b.at || "") || 0) - (Date.parse(a.at || "") || 0))[0]?.text || "";
      const hasRegistrationContext = directAppointment && hasDeviceConversation && !sessionReset;
      const greeting = hasRegistrationContext && /^(?:你好|您好|哈喽|在吗)[啊呀嘛~～！!？?。\s]*$/u.test(input);
      // A greeting can be queued before the fixed opening, then processed after both receipts.
      const greetedByOpening = greeting && device && db.prepare(`SELECT 1 FROM opening_log l
        JOIN agent_conversations c ON c.device_code=l.device_code AND c.external_conversation_id=l.session_key
        JOIN agent_messages m ON m.device_code=c.device_code AND m.customer_id=c.customer_id
        WHERE l.device_code=? AND l.session_key=? AND l.position_id IN (0,?) AND l.kind='text' AND l.status='sent'
          AND c.account_id=? AND m.direction='inbound' AND m.wecom_inbound_id=? AND m.content=?
          AND julianday(l.created_at) BETWEEN julianday(m.created_at) AND julianday(m.created_at,'+5 minutes')`)
        .get(deviceCode, sessionKey, positionId, device.account_id, turnId, input);
      if (greetedByOpening) {
        const reply = { skip: true, messages: [] };
        saveTrace("succeeded", { reply });
        return { ok: true, trace_id: traceId, evidence, session_key: sessionKey, reply };
      }
      const registrationAlreadyBooked = Boolean(consentDraft?.interview_confirmed
        && appointmentTime(String(consentDraft.interview_date || ""), String(consentDraft.interview_time || "")) > Date.now());
      const bookedAcknowledgement = registrationAlreadyBooked && consentDraft?.name && consentDraft.phone
        && (!/等下|等会|待会|马上/u.test(input) || consentDraft.interview_date === today)
        && (recruitmentAcknowledgement(input) || /^(?:就是今天[啊呀噻]?\s*)?(?:我)?(?:等下|等会儿?|待会儿?|马上)(?:就)?(?:过来|过去)(?:联系你|找你)?[。！!]?$/u.test(input.trim()));
      const latestOutbound = acknowledgement || (hasRegistrationContext && (!consentDraft?.interview_confirmed || registrationAlreadyBooked)
        && (/来|去|参加/u.test(input) || (activeInvitation?.immediate && appointmentConsentSignal(input) === "ack")
          || multi?.completeSubmission || !!contact.name || !!contact.phone))
        ? deliveredRecruitment : undefined;
      const formDates = [...input.matchAll(/^[ \t]*面试入职日期[ \t]*[:：][ \t]*(今天|明天|后天|\d{1,2}号|[本这下](?:周|星期)[一二三四五六日天]|(?:\d{4}[-年/])?\d{1,2}[-月/]\d{1,2}[日号]?)[ \t]*$/gmu)];
      const parsedFormDates = formDates.map(match => [...dateCandidates(match[1], today)][0]);
      const requestedDates = new Set(parsedFormDates.filter(Boolean));
      const hasFormDate = formDates.length === 1 && requestedDates.size === 1;
      const detailsInput = hasFormDate ? input.replace(formDates[0][0], "") : input;
      const datedForm = hasFormDate && submittedName && statedPhone.size === 1
        && registrationFieldsOnly(detailsInput, submittedName, [...statedPhone][0]);
      const detailsOnly = hasRegistrationContext
        && interviewRegistrationDetails(detailsInput, latestOutbound?.text || "", statedName || contact.name, contact.phone);
      const lastInbound = [...flowRows].reverse().find(row => row.direction === "inbound");
      const latestTurn = lastInbound?.wecom_inbound_id;
      const currentRegistration = confirmationIdentity && multiScope && !consentDraft?.interview_confirmed
        && !accountPaused(db, deviceCode) && (!latestTurn || /^\d+$/u.test(latestTurn) && BigInt(latestTurn) <= BigInt(turnId));
      const answersRequest = detailsOnly && registrationContact && latestOutbound
        && answersContactRequest(detailsInput, latestOutbound.text, registrationContact, statedPhone);
      const jointForm = multi?.completeSubmission && parsedFormDates.every(Boolean) && requestedDates.size <= 1;
      // Sending the requested details answers the delivered invitation. A saved
      // contact or a model proposal alone cannot establish attendance.
      const contactOffer = () => {
        if (!currentRegistration || !latestOutbound || !(multi ? jointForm : answersRequest)) return;
        if (activeInvitation?.immediate && activeInvitation.eventNumber !== undefined
            && activeInvitation.deliveredText === latestOutbound.text && isAppointmentConfirmationPrompt(latestOutbound.text)) {
          return activeInvitation;
        }
        // Some delivered invitations simply give arrival instructions and ask for
        // details. Require the same date and time in the draft and actual message.
        if (draftSlot && !activeInvitation && hasDeliveredArrivalForDraft(db, deviceCode, sessionKey, turnId,
            draftSlot, interviewHours, latestOutbound.text, positionId)) {
          return { ...draftSlot, deliveredText: latestOutbound.text };
        }
      };
      const offer = contactOffer();
      const submittedForSlot = offer && (!requestedDates.size || requestedDates.has(offer.date))
        && offeredRegistrationStillOpen(db, positionId, facts, offer) ? offer : undefined;
      const acceptsRegistration = !!submittedForSlot || !!selectedSlot || hasRegistrationContext && (!consentDraft?.interview_confirmed || registrationAlreadyBooked)
        && acceptsInterviewRegistration(input, latestOutbound?.text, statedName || contact.name, contact.phone,
          Boolean(activeInvitation?.immediate && /^\d{1,40}$/.test(turnId)));
      const submittingDetails = detailsOnly && !submittedForSlot && (registrationAlreadyBooked || (!activeInvitation && !consentDraft?.interview_confirmed));
      // 主动报名只进入资料收集，不能代替对具体场次的确认。
      const startsRegistration = hasRegistrationContext && !consentDraft?.interview_confirmed && !multi
        && /^(?:我想|我要|我想要)报名(?:面试)?[。！!]*$/u.test(input.trim());
      const directRegistration = acceptsRegistration || submittingDetails || startsRegistration || Boolean(unsolicitedName && !activeInvitation);
      const form = registrationForm(row?.data_json);
      const previousRecruitmentMessage = acknowledgement ? getRecruitmentContext() : "";
      const unresolvedInvitation = acknowledgement && !sessionReset && !activeInvitation && latestOutbound
        && isAppointmentConfirmationPrompt(latestOutbound.text)
        && !["decline", "tentative"].includes(appointmentConsentSignal(previousRecruitmentMessage));
      const recruitingReply = acknowledgement && recruitmentAckReply({
        acknowledgement,
        latestOutbound,
        opening,
        previousQuestion: previousRecruitmentMessage,
        name: registrationContact?.name ?? "",
        phoneReceived: registrationContact?.phone_received ?? false,
        form,
      });
      // Recover the witnessed appointment, including its point, from the original registration turn.
      const resumePendingSlot = () => {
        if (!draftSlot || !confirmationIdentity || !multiScope || multi || activeInvitation
            || !savedContact?.name || !savedContact.phone || deliveredRecruitment?.text !== pendingRegistrationText.normalize("NFKC")) return false;
        const asksTime = /^(?:请问)?(?:几点面试|面试几点|面试时间|什么时候面试|面试什么时候|几点|什么时候)[呢啊呀]?[?？]?$/u.test(input);
        if (acknowledgement !== "affirmative" && !asksTime) return false;
        const current = flowRows.at(-1);
        const synced = current?.direction === "inbound";
        if (synced && (current.content !== input || current.status !== "received"
            || current.source_event_id !== inboundSource(deviceCode, sessionKey, turnId))) return false;
        const pending = flowRows.at(synced ? -2 : -1);
        const details = flowRows.at(synced ? -3 : -2);
        if (pending?.direction !== "outbound" || pending.status !== "sent" || pending.content !== pendingRegistrationText
            || details?.direction !== "inbound" || details.status !== "received") return false;
        const priorTurn = details.wecom_inbound_id || "";
        if (!/^\d+$/u.test(priorTurn) || details.source_event_id !== inboundSource(deviceCode, sessionKey, priorTurn)) return false;
        const offer = latestRecruitmentOutbound(db, deviceCode, sessionKey, priorTurn)?.text;
        return offer && interviewRegistrationDetails(details.content || "", offer, text(savedContact.name), text(savedContact.phone))
          && hasDeliveredArrivalForDraft(db, deviceCode, sessionKey, priorTurn, draftSlot, interviewHours, offer, positionId)
          && offeredRegistrationStillOpen(db, positionId, facts, { ...draftSlot, deliveredText: offer })
          ? { ...draftSlot, deliveredText: offer } : undefined;
      };
      const recoveredSlot = currentRegistration && resumePendingSlot();
      const submittedDate = [...requestedDates][0];
      // A form without its own date uses the next unambiguous configured slot.
      // Never replace an earlier invitation or an explicit requested date with that default.
      const requestText = deliveredRecruitment?.text || "";
      const plainRequest = !dateCandidates(requestText, today).size
        && !/周[日天一二三四五六]|\d+[点时:：]\d*|取消|改期|待定/u.test(requestText);
      const completeForm = multi
        ? jointForm && (submittedDate || /报名|手机号|姓名|名字/u.test(requestText) || /组团报名|一起报名/u.test(input))
        : datedForm || answersRequest && registrationContact?.name && registrationContact.phone_received;
      const assignable = currentRegistration && !submittedForSlot && !activeInvitation && !consentDraft?.interview_date
        && !consentDraft?.interview_time && completeForm && plainRequest
        && !["decline", "tentative", "question"].includes(appointmentConsentSignal(input));
      const assignedSlot = assignable ? registrationSlot(db, positionId, facts, Date.now(), submittedDate) : undefined;
      if (multi && (assignedSlot || submittedForSlot)) multi.accepted = assignedSlot || submittedForSlot;
      const directBooking = recoveredSlot || assignedSlot;
      const clarifyDraft = draftSlot && acknowledgement === "affirmative"
        && !["decline", "tentative"].includes(appointmentConsentSignal(previousRecruitmentMessage))
        && hasDeliveredArrivalForDraft(db, deviceCode, sessionKey, turnId, draftSlot, interviewHours, deliveredRecruitment?.text, positionId);
      const confirmRegistrationSlot = submittingDetails && draftSlot && registrationContact?.name
        && registrationContact.phone_received
        && hasDeliveredArrivalForDraft(db, deviceCode, sessionKey, turnId, draftSlot, interviewHours, deliveredRecruitment?.text, positionId);
      const clarifySymbol = hasRegistrationContext && /^[\p{P}\p{S}\s]+$/u.test(input) && !isEmojiOnly(input);
      const registrationOffer = !directBooking && !submittedDate && directRegistration && !multi && registrationContact?.name && registrationContact.phone_received
        && !activeInvitation && !consentDraft?.interview_confirmed && !consentDraft?.interview_date && !consentDraft?.interview_time
        ? registrationInvitation(db, positionId, facts, Date.now()) : undefined;
      const greetingReply = greeting && (deliveredRecruitment?.opening || requestsRegistrationDetails.test(deliveredRecruitment?.text || ""))
        ? "你好，有什么想了解的？" : "";
      let bookingReply = "";
      if (directBooking || (submittedForSlot && multi)) bookingReply = "已帮你登记面试报名。";
      else if (assignable) bookingReply = submittedDate
        ? "资料已收到，这天还没有匹配到唯一场次。你想约哪个面试点、几点？"
        : "报名资料已收到，请告诉我想约哪天、几点和哪个面试点。";
      const preparedText = bookedAcknowledgement && !multi ? "" : bookingReply || multi?.message || confirmedShiftAnswer || registrationOffer || greetingReply || (clarifySymbol ? "你想了解哪一点？我给你说明一下。" : (clarifyDraft || confirmRegistrationSlot) && draftSlot
        ? (confirmRegistrationSlot ? "报名信息已收到。" : "") + `面试安排是${draftSlot.date} ${draftSlot.time}，你确定能来吗？` : directRegistration
        ? ((registrationAlreadyBooked || submittedForSlot || (acceptsRegistration && activeInvitation)) && registrationContact?.name && registrationContact.phone_received
          ? "收到，面试信息已登记。" : interviewRegistrationReply(registrationContact?.name ?? "", registrationContact?.phone_received ?? false, form))
        : unresolvedInvitation ? "我再确认一下面试场次，方便的话请告诉我你能到厂的日期和时间。" : recruitingReply);
      const confirmsSentSlot = directAppointment && activeInvitation?.immediate
        && activeInvitation.configuredRange && appointmentConsentSignal(input) === "ack";
      let gatewayFallbackLocation: AgentLocation | undefined;
      let gatewayMedia: ReturnType<typeof environmentMedia>;
      const result = preparedText || acknowledgement || bookedAcknowledgement || confirmsSentSlot
        ? { content: JSON.stringify({ skip: !preparedText, messages: preparedText ? [{ type: "text", content: preparedText }] : [] }),
            model: "", usage: null, latency_ms: 0 }
        : await complete(messages, { db, attempts, dialogue: true }).catch((error: unknown) => {
            if (!(error instanceof ModelProviderError)) throw error;
            // A later backup's credential error must not mask an earlier outage.
            const outage = attempts.some(item => ["provider_balance", "provider_rate_limit", "provider_timeout",
              "provider_unavailable"].includes(item.code) || item.http_status === 408 || (item.http_status ?? 0) >= 500);
            if (!outage) throw error;
            if (!asksForLocation(input)) {
              const current = positionRow(db, positionId);
              if (current?.status !== "enabled" || multi || faqMatch) throw error;
              const entry = outageFaqAnswer(db, positionId, input, positionKnowledge(db, positionId, buildFacts(db, current)));
              gatewayMedia = outageMediaReply(db, positionId, input);
              const visit = hasRegistrationContext && !consentDraft?.interview_confirmed && !activeInvitation && !draftSlot
                && /^我?(?:今天|明天|后天)(?:找个时间(?:过来|过去|到厂)(?:面试|看车间)?|面试)[。！!]?$/u.test(input.trim());
              // A gateway failure on a preceding registration can leave no
              // session entry. Only pair the immediately adjacent actual inbound.
              if (visit && confirmationIdentity && !contact.name && !savedContact?.name && !savedContact?.phone
                  && contact.phone) {
                contact.name = adjacentRegistrationName(flowRows, input, contact.phone);
              }
              const payroll = outagePayrollReply(current, input);
              const content = entry?.answer || payroll || (visit && "你方便几点到厂面试？我帮你核对一下场次。");
              if (!content && !gatewayMedia) throw error;
              const stage = entry ? "岗位问答" : gatewayMedia ? "岗位素材" : payroll ? "岗位薪资发放" : "确认到厂时间";
              traceBase.stage = stage + "（模型不可用）";
              evidence.flow.stage = traceBase.stage;
              request.log.warn({ event: "agent_gateway_fallback", trace_id: traceId, stage, faq_id: entry?.id }, "模型不可用，采用招聘配置");
              const messages = gatewayMedia
                ? gatewayMedia.selected.map(asset => ({ type: asset.kind, name: asset.name }))
                : [{ type: "text", content }];
              return { content: JSON.stringify({ messages }),
                model: "", usage: null, latency_ms: 0 };
            }
            if (locationHasOtherQuestion(input)) throw error;
            const choice = chooseAgentLocation(input, safeJson(positionRow(db, positionId)?.data_json ?? ""), previousQuestion);
            if (!choice.location && !choice.address && !choice.clarify) throw error;
            gatewayFallbackLocation = choice;
            traceBase.stage = "岗位地点（模型不可用）";
            evidence.flow.stage = traceBase.stage;
            request.log.warn({ event: "agent_location_model_gateway_fallback", trace_id: traceId }, "模型网关不可用，使用岗位地点配置生成答复");
            return { content: JSON.stringify({ skip: true, messages: [] }), model: "", usage: null, latency_ms: 0 };
          });
      if (oldReplyPaused()) {
        saveTrace("failed", oldCustomerPaused);
        return { ...oldCustomerPaused, trace_id: traceId, evidence };
      }
      if (isTakenOver()) {
        saveTrace("failed", takeoverFailure);
        return { ...takeoverFailure, trace_id: traceId, evidence };
      }
      if (deviceCode && (replyModePending(db, deviceCode) || deviceReplyProvider(db, deviceCode) !== "agent"
        || positionOfDevice(db, deviceCode) !== positionId || positionRow(db, positionId)?.status !== "enabled"
        || (binding && db.prepare("SELECT account_id FROM bridge_devices WHERE device_code=?").get(deviceCode)?.account_id !== binding.accountId))) {
        const error = "接待岗位或回复来源已变化，请重新生成回复";
        saveTrace("failed", { code: "agent_binding_changed", error });
        return { ok: false, code: "agent_binding_changed", error, trace_id: traceId, evidence };
      }
      const concurrentConfirmation = previousPrivateConfirmation();
      if (concurrentConfirmation) return concurrentConfirmation;
      // JSON 解析失败单独一档：带着耗时与 token 返回，调试台能看到
      // 「模型花了多少毫秒、烧了多少 token 才吐出这段不合格的输出」。
      let parsed: Record<string, unknown>;
      try {
        parsed = parseJsonObject(result.content);
      } catch (error) {
        const diagnostic = (error as Error).message;
        saveTrace("failed", {
          code: "bad_json",
          error: diagnostic,
          model: result.model,
          usage: result.usage,
          latency_ms: result.latency_ms,
        });
        return {
          ok: false,
          trace_id: traceId,
          evidence,
          error: isAdmin(request) ? diagnostic : "模型回复格式异常",
          code: "bad_json",
          raw: agentRawForCaller(result.content, isAdmin(request)),
          model: result.model,
          usage: result.usage,
          latency_ms: result.latency_ms,
        };
      }
      const followup = parseAgentFollowup(parsed.followup);
      const raw = agentRawForCaller(result.content, isAdmin(request), parsed);
      let replyPayload: ReturnType<typeof normalizeReply>;
      let interviewTimeChanged = false;
      try {
        replyPayload = normalizeReply(parsed);
        // 面试时间护栏：模型回传的 interview.time 与文案里的时间点都必须落在
        // 事实卡 interview_time 内，越界就按配置改写（见 interview-time-guard）。
        const declaredTime = replyPayload.interview?.time || "";
        const slots = managedCalendar ? extraSlots() : [];
        const mentionedDates = dateCandidates(input, today);
        if (mentionedDates.size > 1) {
          for (const unavailable of input.matchAll(/(今天|明天|后天)(?:来不及|来不了|来不到|去不了|不行|没空)/gu)) {
            for (const date of dateCandidates(unavailable[1], today)) mentionedDates.delete(date);
          }
        }
        const asksAboutDate = /面试|看车间|场次|到厂|能去|能来|能过去|可以去|可以来|过去吗|过来吗|可以吗|行吗|几点|哪天/u.test(input);
        const offers = managedCalendar ? replyPayload.messages.flatMap(message => {
          const slot = message.type === "text" && message.content
            ? appointmentSlotFromPrompt(message.content, today, interviewHours) : undefined;
          return slot ? [{ ...slot, content: message.content! }] : [];
        }) : [];
        const signal = appointmentConsentSignal(input);
        const selectedWeekday = !mentionedDates.size && /(?:本|这|下)?(?:周|星期)([日天一二三四五六])/u.exec(input);
        const requested = slots.filter(slot => mentionedDates.has(slot.date));
        if (selectedWeekday && asksAboutDate && !requested.length) {
          const base = new Date(today + "T00:00:00Z");
          const day = "日一二三四五六".indexOf(selectedWeekday[1].replace("天", "日"));
          const withinWeek = ((day + 6) % 7) - ((base.getUTCDay() + 6) % 7);
          const prefix = selectedWeekday[0][0];
          const offset = prefix === "下" ? withinWeek + 7 : prefix === "本" || prefix === "这" ? withinWeek : (withinWeek + 7) % 7;
          base.setUTCDate(base.getUTCDate() + offset);
          mentionedDates.add(base.toISOString().slice(0, 10));
          requested.push(...slots.filter(slot => mentionedDates.has(slot.date)));
        }
        const offered = slots.filter(slot => offers.some(offer =>
          matchesInterviewExtraSlot(slot, offer.date, offer.time)));
        const choice = asksAboutDate && mentionedDates.size ? (signal !== "decline" && signal !== "tentative" ? requested : []) : offered;
        const unavailableDate = managedCalendar && asksAboutDate && signal !== "decline" && signal !== "tentative"
          && mentionedDates.size === 1 && !choice.length && recurringDays.length > 0
          && [...mentionedDates].every(date => !recurringDays.includes(new Date(date + "T00:00:00Z").getUTCDay()));
        const uniquePoint = choice.length === 1 ? choice[0] : choice.find(slot =>
          choice.filter(other => other.point === slot.point).length === 1
          && (input.includes(slot.point) || offers.some(offer => offer.content.includes(slot.point))));
        const confirmsExtra = !!directBooking || !!submittedForSlot || !!selectedSlot || (signal === "ack" || signal === "accept")
          && activeInvitation && slots.some(slot => matchesInterviewExtraSlot(slot, activeInvitation.date, activeInvitation.time));
        const asksToChange = /取消|改约|改期|改到|改成|改为|换到|换成|推迟|提前|另约|来不及|来不到|不能来|来不了|去不了/u.test(input);
        const discussesSchedule = mentionedDates.size > 0 || /周[一二三四五六日天]|\d+[点时:：]|哪天|几号/u.test(input);
        // A confirmed first applicant cannot answer for new companions.
        const keepConfirmed = !multi && registrationAlreadyBooked && (bookedAcknowledgement
          || (!asksToChange && signal !== "decline" && signal !== "tentative"
            && (isUnrelatedAppointmentQuestion(input) || !discussesSchedule)));
        const jobQuestion = !multi && directAppointment && (activeInvitation || draftSlot || registrationAlreadyBooked)
          && !asksToChange && isUnrelatedAppointmentQuestion(input);
        if ((keepConfirmed || jobQuestion) && !replyPayload.handoff && !replyPayload.done) {
          replyPayload.interview = { date: text(consentDraft?.interview_date), time: text(consentDraft?.interview_time),
            confirmed: Boolean(consentDraft?.interview_confirmed) };
          replyPayload.messages = replyPayload.messages.flatMap<(typeof replyPayload.messages)[number]>(message => {
            if (message.type !== "text") return [message];
            const content = (message.content || "").split(/(?<=[。？！!?\n])/u)
              .filter(sentence => !isAppointmentConfirmationPrompt(sentence)
                && !/^\s*(?:面试安排是|面试时间[是为：:])\s*\d{4}-\d\d-\d\d/u.test(sentence)
                && !(jobQuestion && requestsRegistrationDetails.test(sentence))
                && !/(?:能|可以|方便|确定).{0,5}(?:来|到|去|参加)(?:厂里?|面试)?(?:吗|么|不)[？?]?/u.test(sentence)
                && !/(?:面试|到厂|场次).{0,12}(?:哪天|几点|几号|什么时候)|(?:哪天|几点|几号|什么时候).{0,12}(?:面试|过来|到厂)/u.test(sentence)).join("").trim();
            return content ? [{ type: "text", content }] : [];
          });
          if (!replyPayload.messages.length) replyPayload.skip = true;
        } else if (unavailableDate && !confirmsExtra && !replyPayload.done && !replyPayload.handoff) {
          replyPayload.interview = { date: "", time: "", confirmed: false };
          replyPayload.skip = false;
          const available = [recurringHours, extraInterviewLabel(slots)].filter(Boolean).join("。");
          replyPayload.messages = [{ type: "text", content: `这天没有开放面试。可约安排是${available}。你哪天方便？` }];
        } else if (choice.length && !multi && !registrationOffer && !confirmsExtra && !replyPayload.done && !replyPayload.handoff) {
          replyPayload.interview = uniquePoint
            ? { date: uniquePoint.date, time: uniquePoint.start, confirmed: false }
            : { date: "", time: "", confirmed: false };
          const missing = registrationContact ? [!registrationContact.name && "姓名", !registrationContact.phone_received && "手机号"].filter(Boolean) : [];
          const contactPrompt = missing.length ? "如果方便过来，麻烦发一下你的" + missing.join("和") + "。" : "";
          const text = uniquePoint
            ? "面试安排是 " + uniquePoint.date + " " + uniquePoint.start + "–" + uniquePoint.end
              + "，地点是" + uniquePoint.point + "。你能来面试吗？" + contactPrompt
            : "有这些临时面试场次：" + extraInterviewLabel(choice) + "。你想约哪一场？";
          replyPayload.skip = false;
          replyPayload.messages = [{ type: "text", content: text }];
        }
        const timeGuard = keepConfirmed || jobQuestion || confirmedShiftAnswer || confirmsExtra || choice.length || unavailableDate
          ? { changed: false, reason: "" } : enforceInterviewTime(replyPayload, facts);
        interviewTimeChanged = timeGuard.changed;
        if (interviewTimeChanged) {
          request.log.warn({
            event: "interview_time_corrected",
            session_key: sessionKey,
            detail: timeGuard.reason,
            configured: facts.interview_time,
            declared: declaredTime,
          }, "面试时间与事实卡不一致，已按配置改写");
        }
      } catch (error) {
        saveTrace("failed", {
          code: "invalid_reply",
          error: (error as Error).message,
          model: result.model,
          latency_ms: result.latency_ms,
        });
        return {
          ok: false,
          trace_id: traceId,
          evidence,
          error: (error as Error).message,
          raw,
          model: result.model,
          latency_ms: result.latency_ms,
        };
      }

      replyPayload.messages = checkReplyMedia(db, positionId, facts, input, replyPayload.messages,
        !faqMatch && !replyPayload.handoff && !replyPayload.skip && !replyPayload.done, previousQuestion, gatewayMedia);

      const positionData = safeJson(positionRow(db, positionId)?.data_json ?? "");
      const locationChoice = !replyPayload.handoff && !replyPayload.done
        ? gatewayFallbackLocation ?? chooseAgentLocation(input, positionData, previousQuestion) : {};
      // A complete navigation label in the reply must travel with its configured map point.
      if (!registrationOffer && !multi?.message.startsWith(registrationOfferPrefix) && !locationChoice.location && !locationChoice.clarify && !locationChoice.address && !replyPayload.skip
          && !replyPayload.handoff && !replyPayload.done && !locationSendRefused.test(input)
          && !otherLocationRequest.test(input) && !/不用导航|不要定位|别发位置/u.test(input)) {
        const matches = flowLocationOptions(positionData).filter(point => replyPayload.messages.some(message =>
          message.type === "text" && containsNavigationLabel(message.content ?? "", point.name, point.address)));
        if (matches.length && matches.every(point => point.lng === matches[0].lng && point.lat === matches[0].lat)) {
          // Keep the existing answer to the other questions, including what to bring.
          const { name, address, lat, lng, key } = matches[0];
          // Only the implicit attachment is optional. A new request or a confirmed
          // interview has its own delivery path, including the native map card.
          if (asksForLocation(input) || sessionReset || !hasDeviceConversation
              || !recentlySentPoint(db, deviceCode, sessionKey, positionId, { lat, lng })) {
            locationChoice.location = { name, address, lat, lng, key };
          }
        }
      }
      const { location, clarify, address, direct } = locationChoice;
      const locationCard = location && { name: location.name, address: location.address, lng: location.lng, lat: location.lat };
      const claimsLocationSent = asksForLocation(input) && replyPayload.messages.some(message => message.type === "text"
        && locationSentClaim.test(message.content || ""));
      if (clarify || direct || claimsLocationSent || location?.location_message
        || ((locationCard || address) && (replyPayload.skip || !replyPayload.messages.some(message => message.type === "text")))) {
        const content = clarify || (location ? locationReplyText(location) : address || "你想确认哪个地点？发一下地点名称，我帮你核对。");
        const otherAnswers = !replyPayload.skip && locationHasOtherQuestion(input)
          ? replyPayload.messages.flatMap<(typeof replyPayload.messages)[number]>(message => {
              if (message.type !== "text") return [message];
              const answer = (message.content || "").split(/(?<=[。！？!?\n])/u)
                .filter(part => !locationSentClaim.test(part)).join("").trim();
              return answer ? [{ type: "text", content: answer }] : [];
            }) : [];
        replyPayload.skip = false;
        replyPayload.messages = otherAnswers.some(message => message.type === "text" && message.content?.includes(content))
          ? otherAnswers : [...otherAnswers, { type: "text", content }];
      }

      const currentFaq = faqMatch && faqMediaForQuestion(db, positionId, input,
        positionKnowledge(db, positionId, buildFacts(db, positionRow(db, positionId))));
      const faqEvidence = faqMatch && currentFaq && JSON.stringify(currentFaq) === JSON.stringify(faqMatch)
        && !locationCard && !clarify && !replyPayload.handoff && !replyPayload.done
        && !Object.values(replyPayload.capture).some(Boolean) && !Object.values(replyPayload.interview).some(Boolean)
        && replyPayload.messages.filter(item => item.type === "text").length === 1
        && replyPayload.messages[0]?.type === "text"
        && normalizeFaqUtterance(replyPayload.messages[0].content || "") === normalizeFaqUtterance(faqMatch.answer)
        ? { id: faqMatch.faq_id, question: faqMatch.question } : undefined;
      const planned = faqEvidence && faqMatch
        ? { messages: [...replyPayload.messages.flatMap(item => item.type === "text" ? [{ type: "text" as const, content: item.content || "" }] : []), ...faqMatch.messages.slice(1)],
            faq: faqEvidence }
        : undefined;
      const orderedReply = planned && { ...replyPayload, ...planned, delays_before_ms: difySendDelays(planned.messages) };

      // 补齐模型没有返回的字段，让答复和档案使用同一份已收到的资料。
      if (multi) {
        // Never combine a companion's phone with the primary applicant's name.
        replyPayload.capture.name = multi.primary?.name || text(savedContact?.name);
        replyPayload.capture.phone = multi.primary?.phone || text(savedContact?.phone);
      } else {
        if (timingFeedback.test(replyPayload.capture.name) || /朋友|同事|一起|同学|工友|他们|她们/u.test(replyPayload.capture.name)) {
          replyPayload.capture.name = "";
        }
        replyPayload.capture.name ||= statedName || (savedContact?.name ? "" : contact.name);
        if (!savedContact?.phone) replyPayload.capture.phone ||= contact.phone;
        if (registrationContact) {
          // Previously supplied data survives unrelated model replies. Only the
          // candidate's current message can replace a saved field.
          if (statedName || savedContact?.name) replyPayload.capture.name = statedName || text(savedContact?.name);
          if (statedPhone.size === 1) replyPayload.capture.phone = [...statedPhone][0];
          else if (savedContact?.phone) replyPayload.capture.phone = text(savedContact.phone);
        }
      }

      if (body.preview === true) return {
        ok: true, preview: true, reply: orderedReply || replyPayload, facts, knowledge,
        model: result.model, usage: result.usage, latency_ms: result.latency_ms,
        ...(locationCard && { location_card: locationCard }),
        ...(favoriteLocation && { favorite_location_preview: favoriteLocation }),
      };

      // 合并模型输出和已核实的报名资料。明确更正资料或场次时，用新值覆盖。
      const archiveRow = sessionKey
        ? (db
            .prepare("SELECT * FROM agent_archive WHERE session_key=?")
            .get(sessionKey) as (ArchiveRecord & { position_id: number; interview_address?: string }) | undefined)
        : undefined;
      const samePositionArchive = !sessionReset && archiveRow?.position_id === positionId ? archiveRow : undefined;
      const archive = sessionKey
        ? mergeArchive(samePositionArchive ?? null, replyPayload.capture, replyPayload.interview)
        : null;
      let confirmedPoint: { name: string; address: string } | undefined;
      // Registration does not depend on the opt-in remark and group workflow.
      if (archive && consentEnabled) {
        // A client may batch the acknowledgement and the requested contact
        // details. Keep any other lines, including a later refusal or question.
        const consentText = input.split(/\r?\n/u).filter(line => {
          const value = line.trim();
          return !value || (value !== replyPayload.capture.name && value !== replyPayload.capture.phone);
        }).join("\n") || input;
        const previousConfirmed = Boolean(samePositionArchive?.interview_confirmed);
        const jointlyAccepted = multi?.accepted && !multi.ambiguous && multi.people.length >= 2
          && multi.people.every(person => Boolean(person.phone)) && multi.primary;
        const consentQuery = jointlyAccepted || (!multi && acceptsRegistration && !confirmedShiftAnswer) ? "我可以来面试" : consentText;
        const signal = appointmentConsentSignal(consentQuery);
        const modelConfirmed = replyPayload.interview.confirmed === true;
        const ambiguousEmoji = signal === "other" && isEmojiOnly(consentText);
        let invitation = recentInvitation();
        if (!previousConfirmed && (!multi || jointlyAccepted) && invitation?.immediate && (signal === "ack" || signal === "accept")
            && (invitation.deliveredText.startsWith(registrationOfferPrefix) || openingInvite) && !replyPayload.handoff && !replyPayload.done
            && !offeredRegistrationStillOpen(db, positionId, facts, invitation)) {
          if (multi) multi.accepted = undefined;
          const subject = multi ? countLabel(multi.people.length) + "都" : "你";
          const alternative = registrationInvitation(db, positionId, facts, Date.now(), subject);
          replyPayload.messages = [{ type: "text", content: "原场次有变动。" + (alternative || "你哪天方便来面试？") }];
          replyPayload.skip = false;
          archive.interview_date = "";
          archive.interview_time = "";
          interviewTimeChanged = true;
          invitation = undefined;
        }
        const proposed = !replyPayload.skip && !replyPayload.handoff && !replyPayload.done
          ? replyPayload.messages.flatMap(message => {
            const slot = message.type === "text" && message.content ? appointmentSlotFromPrompt(message.content, today, interviewHours) : undefined;
            return slot && appointmentTime(slot.date, slot.time) > Date.now() ? [slot] : [];
          }) : [];
        const bookingOffer = submittedForSlot ?? invitation;
        const keepBooking = Boolean(samePositionArchive?.interview_date && samePositionArchive.interview_time)
          && isUnrelatedAppointmentQuestion(input);
        if (directBooking) {
          archive.interview_date = directBooking.date;
          archive.interview_time = directBooking.time;
        } else if (keepBooking && samePositionArchive) {
          archive.interview_date = samePositionArchive.interview_date;
          archive.interview_time = samePositionArchive.interview_time;
        } else if (!previousConfirmed && bookingOffer && (submittedForSlot || invitation?.selected
            || (invitation?.immediate && invitation.configuredRange && signal === "ack"))) {
          archive.interview_date = bookingOffer.date;
          archive.interview_time = bookingOffer.time;
        } else if (proposed.length === 1) {
          archive.interview_date = proposed[0].date;
          // Preserve the configured display label when it denotes the corrected time.
          if (!interviewTimeChanged || appointmentTime(archive.interview_date, archive.interview_time)
              !== appointmentTime(proposed[0].date, proposed[0].time)) archive.interview_time = proposed[0].time;
        } else if (invitation && !previousConfirmed && !replyPayload.interview.date && !replyPayload.interview.time) {
          archive.interview_date = invitation.date;
          archive.interview_time = invitation.time;
        }
        if (managedCalendar && !previousConfirmed && archive.interview_date && archive.interview_time) {
          const minutes = pointToMinutes(archive.interview_time);
          const validHours = minutes !== null && typeof interviewHours === "function" && interviewHours(archive.interview_date, [minutes]);
          if (!validHours) {
            archive.interview_date = "";
            archive.interview_time = "";
            interviewTimeChanged = true;
          }
        }
        const stamp = appointmentTime(archive.interview_date, archive.interview_time);
        if (!Number.isFinite(stamp) && !previousConfirmed && !interviewTimeChanged) {
          if (archive.interview_date && !Number.isFinite(appointmentTime(archive.interview_date, "00:00"))) archive.interview_date = "";
          if (archive.interview_time && !Number.isFinite(appointmentTime(today, archive.interview_time))) archive.interview_time = "";
        }
        const scheduleComplete = stamp > Date.now();
        // "收到" can acknowledge arrival instructions without agreeing to attend.
        const acceptsArrivalInstruction = !invitation?.arrivalInstruction || signal !== "ack"
          || recruitmentAcknowledgement(consentQuery) === "affirmative";
        const pending = Boolean(bookingOffer && stamp === appointmentTime(bookingOffer.date, bookingOffer.time)
          && (submittedForSlot || (acceptsArrivalInstruction && (invitation?.immediate || signal === "accept"))));
        const changed = Boolean(samePositionArchive && (archive.interview_date !== samePositionArchive.interview_date || archive.interview_time !== samePositionArchive.interview_time));
        archive.interview_confirmed = Boolean(directBooking && scheduleComplete && archive.name && /^1[3-9]\d{9}$/.test(archive.phone))
          || resolveAppointmentConsent({ query: consentQuery, pending, scheduleComplete,
          modelConfirmed: modelConfirmed && !ambiguousEmoji, previousConfirmed, scheduleChanged: changed });
        if (multi && !jointlyAccepted && !previousConfirmed) archive.interview_confirmed = false;
        if (!keepBooking && (interviewTimeChanged || replyPayload.handoff || replyPayload.done)) archive.interview_confirmed = false;
        if (archive.interview_confirmed && assignedSlot) confirmedPoint = assignedSlot.point;
        const confirmedOffer = recoveredSlot || (pending && bookingOffer);
        if (archive.interview_confirmed && !previousConfirmed && confirmedOffer) {
          const offered = confirmedOffer.deliveredText;
          const points = normalizeInterviewPoints(normalizePositionFacts(safeJson(row?.data_json)).interview_points);
          const matched = points.filter(point => offered.includes(point.name.normalize("NFKC"))
            || (point.address && offered.includes(point.address.normalize("NFKC"))));
          const extra = managedCalendar ? extraSlots().filter(slot => matchesInterviewExtraSlot(slot, confirmedOffer.date, confirmedOffer.time)) : [];
          const matchedExtraNames = new Set(extra.map(slot => slot.point));
          const atExtra = extra.length ? matched.filter(point => matchedExtraNames.has(point.name)) : matched;
          if (atExtra.length === 1) confirmedPoint = atExtra[0];
          else if (extra.length === 1 && points.length === 1 && extra[0].point === points[0].name
              && !/(?:地点|地址|集合点|大门|东门|西门|南门|北门)/u.test(offered)) confirmedPoint = points[0];
          else if (extra.length) archive.interview_confirmed = false;
        }
        const recheck = Boolean(!directRegistration && directAppointment && !pending && !previousConfirmed && invitation && (signal === "ack" || signal === "accept")
          && (!replyPayload.interview.date && !replyPayload.interview.time || stamp === appointmentTime(invitation.date, invitation.time)));
        const invalidConfirmation = modelConfirmed && (scheduleComplete || changed || dispatchEnabled);
        if (!multi && !archive.interview_confirmed && (invalidConfirmation || recheck || (pending && ambiguousEmoji))
            && !replyPayload.handoff && !replyPayload.done) {
          if (signal === "ack" && !pending && !changed && !interviewTimeChanged && !recheck) { replyPayload.skip = true; replyPayload.messages = []; }
          else if (!locationCard && !clarify && !address) {
            const missingContact = [!archive.name && "姓名", !archive.phone && "手机号"].filter(Boolean).join("和");
            const contactRequest = recheck && scheduleComplete && missingContact
              ? `如果能来，麻烦把你的${missingContact}发给我。` : "";
            const content = signal === "decline" ? "收到，这次面试先不安排。" : signal === "tentative"
              ? "好的，你确定能来时告诉我，我再帮你确认面试安排。" : scheduleComplete
                ? `面试安排是${archive.interview_date} ${archive.interview_time}，你确定能来吗？${contactRequest}` : "你想约哪天几点来面试？";
            replyPayload.skip = false;
            const workQuestion = environmentQuestion.test(input.trim().replace(/[？?。！!]+$/u, ""))
              && videoTopic(input) === "work";
            const workVideo = workQuestion && replyPayload.messages.find(message => message.type === "video");
            replyPayload.messages = workVideo
              ? [{ type: "text", content: "你可以先看看车间的工作环境，具体岗位以现场为准。" }, workVideo]
              : [{ type: "text", content }];
          }
        }
        if (directAppointment && !archive.interview_confirmed && signal === "tentative"
            && !replyPayload.skip && !replyPayload.handoff) {
          for (const message of replyPayload.messages) {
            if (message.type !== "text" || !message.content) continue;
            const remaining = message.content.split(/(?<=[，,。！？!?\n])/u)
              .filter(part => !/名额.{0,10}(?:留着|保留|留好|预留)|(?:留着|保留|留好|预留).{0,6}名额/u.test(part)).join("");
            if (remaining !== message.content) {
              message.content = remaining.trim().replace(/[，,]$/u, "。") || "好的，确定后随时联系我。";
            }
          }
        }
        replyPayload.interview = { date: archive.interview_date, time: archive.interview_time, confirmed: archive.interview_confirmed };
      }
      if (!multi && directAppointment && archive?.name && /^1\d{10}$/.test(archive.phone)
          && !replyPayload.skip && !replyPayload.handoff && !replyPayload.done) {
        let askedAgain = false;
        let claimedBooking = false;
        replyPayload.messages = replyPayload.messages.flatMap<(typeof replyPayload.messages)[number]>(message => {
          if (message.type !== "text") return [message];
          const content = (message.content || "").split(/(?<=[。！？!?\n])/u).filter(sentence => {
            const requestsDetails = requestsRegistrationDetails.test(sentence);
            const claimsBooking = !archive.interview_confirmed
              && /(?:名额|场次|面试).{0,22}(?:预留|约好|定好|确认|安排|预约)(?:好(?:了)?|好了|成功|完成)|(?:已经|已|帮你).{0,4}(?:预约成功|确认了面试|定下了面试)/u.test(sentence);
            askedAgain ||= requestsDetails;
            claimedBooking ||= claimsBooking;
            return !requestsDetails && !claimsBooking;
          }).join("").trim();
          return content ? [{ type: "text", content }] : [];
        });
        if (claimedBooking || (askedAgain && !replyPayload.messages.length)) {
          const slot = appointmentTime(archive.interview_date, archive.interview_time) > Date.now();
          const content = archive.interview_confirmed ? "收到，面试信息已登记。" : slot
            ? `报名信息已收到。面试安排是${archive.interview_date} ${archive.interview_time}，你确定能来吗？`
            : interviewRegistrationReply(archive.name, true);
          replyPayload.messages.push({ type: "text", content });
        }
      }
      if (!multi && directAppointment && archive?.interview_confirmed && appointmentTime(archive.interview_date, archive.interview_time) > Date.now()
          && !replyPayload.handoff && !replyPayload.done) {
        const details = [!archive.name && "姓名", !archive.phone && "手机号"].filter(Boolean).join("和");
        const newlyConfirmed = !samePositionArchive?.interview_confirmed;
        const suppliedDetails = archive.phone !== samePositionArchive?.phone || archive.name !== samePositionArchive?.name;
        const requestDetails = details && (newlyConfirmed || suppliedDetails);
        const needsReceipt = !details && (newlyConfirmed || suppliedDetails) && (replyPayload.skip || !replyPayload.messages.length);
        if (requestDetails || needsReceipt) {
          const content = requestDetails ? interviewRegistrationReply(archive.name, Boolean(archive.phone), form) : "收到，面试信息已登记。";
          const answer = replyPayload.skip || !/[？?]|地址|定位|在哪里|怎么/.test(input) ? [] : replyPayload.messages;
          replyPayload.messages = [...answer, { type: "text", content }];
          replyPayload.skip = false;
        }
      }
      const firstCompleteConfirmation = confirmationIdentity && !appointmentSettings(db, deviceCode).enabled
        && !accountPaused(db, deviceCode) && archive?.interview_confirmed
        && !replyPayload.handoff && !replyPayload.done && !(samePositionArchive?.interview_confirmed
          && samePositionArchive.name && /^1\d{10}$/.test(samePositionArchive.phone));
      let confirmationDelivery: ReturnType<typeof privateAppointmentNotice>;
      if (firstCompleteConfirmation || multi) {
        db.exec("SAVEPOINT private_appointment_reply");
        confirmationTransaction = true;
      }
      if (sessionKey && archive) {
        db.prepare(
          `INSERT INTO agent_archive(session_key, position_id, name, phone, city,
             interview_date, interview_time, interview_confirmed, interview_point, interview_address, talent_device_code, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)
           ON CONFLICT(session_key) DO UPDATE SET
             talent_device_code=excluded.talent_device_code,
             name=excluded.name, phone=excluded.phone, city=excluded.city,
             interview_point=CASE WHEN excluded.interview_point<>'' THEN excluded.interview_point
               WHEN agent_archive.position_id=excluded.position_id AND agent_archive.interview_date=excluded.interview_date
                 AND agent_archive.interview_time=excluded.interview_time THEN agent_archive.interview_point ELSE '' END,
             interview_address=CASE WHEN excluded.interview_point<>'' THEN excluded.interview_address
               WHEN agent_archive.position_id=excluded.position_id AND agent_archive.interview_date=excluded.interview_date
                 AND agent_archive.interview_time=excluded.interview_time THEN agent_archive.interview_address ELSE '' END,
             position_id=excluded.position_id,
             interview_date=excluded.interview_date, interview_time=excluded.interview_time,
             interview_confirmed=excluded.interview_confirmed, updated_at=CURRENT_TIMESTAMP`,
        ).run(
          sessionKey,
          positionId,
          archive.name,
          archive.phone,
          archive.city,
          archive.interview_date,
          archive.interview_time,
          archive.interview_confirmed ? 1 : 0,
          confirmedPoint?.name ?? "",
          confirmedPoint?.address ?? "",
          isAdmin(request) || body.preview === true ? "" : deviceCode,
        );
        if (deviceCode && archive.interview_confirmed && !samePositionArchive?.interview_confirmed) noteAppointmentConfirmation(db, deviceCode, sessionKey);
        const notified = db.prepare("SELECT group_notified FROM agent_archive WHERE session_key=?")
          .get(sessionKey) as { group_notified: number };
        const registrationComplete = directAppointment
          ? archive.interview_confirmed && Boolean(archive.name && archive.interview_date && archive.interview_time)
          : Boolean(archive.interview_date || archive.interview_time);
        if ((!multi || (!multi.ambiguous && multi.primary && multi.accepted))
          && archive.phone && registrationComplete && !notified.group_notified && deviceCode) {
          const convRow = db.prepare("SELECT 1 FROM agent_conversations WHERE device_code=? AND external_conversation_id=?")
            .get(deviceCode, sessionKey);
          if (convRow) queueArchiveNotice(deviceCode, sessionKey, archive.interview_date, () => buildArchiveNoticeLine(db, {
            name: archive.name,
            phone: archive.phone,
            positionId,
            interviewDate: archive.interview_date,
            interviewTime: archive.interview_time,
            interviewAddress: confirmedPoint?.address || archiveRow?.interview_address || "",
          }));
        }
        if (multi && multiScope) saveMultiApplicantRegistration(db, multiScope, turnId, multi, archive,
          confirmedPoint?.address || archiveRow?.interview_address || "");
        if (firstCompleteConfirmation) {
          confirmationDelivery = privateAppointmentNotice(db, deviceCode, sessionKey);
          if (confirmationDelivery) {
            replyPayload.messages = [{ type: "text", content: confirmationDelivery.text }];
            replyPayload.skip = false;
          }
        }
      }

      // 保存经过预约确认校验后的输出，下一轮与实际回复保持一致。
      // 会话成功才有记忆：客户这句 + 模型完整 JSON 输出（messages/capture/
      // interview）落进 agent_session——历史信封要装完整结构，模型才不会把
      // capture/interview 字段丢掉。失败不写：客户端重试不会造成上下文重复。
      if (sessionKey) {
        const nextEntries: DialogueItem[] = sessionReset ? [] : [...sessionEntries];
        // 每条都带时间：模型看历史时能分辨「刚才」和「上周」，
        // 不会把几天前的对话当成今天，也不会把历史里的日期当明天。
        const stamp = new Date().toISOString();
        nextEntries.push({ role: "customer", text: input, at: stamp });
        // 空回复（skip / messages: []）不算一轮：生产 193 个我方轮次里 22 个是空数组，
        // 写进历史只会占位、把真正的内容挤出上下文。客户这句仍要写，否则下一轮又丢。
        //
        // 但「没说话」不等于「没做决定」：模型 skip 掉回复时仍可能给出
        // interview.confirmed 这类决策，那是档案更新的依据，丢了会让下一轮重复确认。
        // 所以只要 capture / interview 里有实质内容，这一轮仍要落记忆。
        if (replyPayload.messages.length > 0 || hasRecruitmentProgress(replyPayload)) {
          nextEntries.push({
            role: "agent",
            at: stamp,
            reply: {
              messages: replyPayload.messages,
              capture: replyPayload.capture,
              interview: replyPayload.interview,
              handoff: replyPayload.handoff,
              done: replyPayload.done,
            },
          });
        }
        db.prepare(
          `INSERT INTO agent_session(session_key, position_id, context_json, updated_at)
           VALUES (?,?,?,CURRENT_TIMESTAMP)
           ON CONFLICT(session_key) DO UPDATE SET
             context_json=excluded.context_json, updated_at=CURRENT_TIMESTAMP`,
        ).run(sessionKey, positionId, JSON.stringify(nextEntries));
      }
      const finalReply = !confirmationDelivery && orderedReply && orderedReply.skip === replyPayload.skip
        && JSON.stringify(orderedReply.messages[0]) === JSON.stringify(replyPayload.messages[0])
        ? { ...replyPayload, messages: orderedReply.messages, faq: orderedReply.faq, delays_before_ms: orderedReply.delays_before_ms }
        : replyPayload;
      const outgoingLocation = confirmationDelivery ? confirmationDelivery.location : locationCard;
      saveTrace("succeeded", {
        model: result.model,
        usage: result.usage,
        latency_ms: result.latency_ms,
        reply: {
          ...finalReply,
          ...(outgoingLocation && { location_card: outgoingLocation }),
          ...(followup && !confirmationDelivery && { followup }),
          ...(confirmationDelivery && { appointment_delivery: { ...confirmationDelivery, ...confirmationIdentity } }),
        },
      });
      if (confirmationTransaction) {
        db.exec("RELEASE private_appointment_reply");
        confirmationTransaction = false;
      }
      optionalRecontact(db,()=>{
        const modelMarkedConfirmed = (parsed.interview as { confirmed?: unknown } | undefined)?.confirmed === true;
        const bodies = finalReply.messages.filter(item => item.type === "text").map(item => item.content || "");
        // A legacy Win can acknowledge text before attempting the card. Without
        // an ordered delivery plan, only trust a configured address in the final text.
        const serverLocationStage = binding && locationChoice.work
          ? singleRoundWorkLocationStage(db, positionId, address ?? locationCard?.address ?? "", bodies,
            Boolean(locationCard && body.durable_appointment_delivery === true && body.ordered_reply === true))
          : undefined;
        const verifiedLocationStage = binding && (followup?.needed || !followup)
          ? twoRoundLocationStage(db, positionId, bodies)
          : undefined;
        const scheduledInterview = pendingInterviewStage(db,deviceCode,sessionKey,positionId,input)
          ?? newInterviewStage(db,positionId,bodies,input);
        const recontactStage = scheduledInterview
          ?? (followup?.needed ? followup.stage : serverLocationStage ?? verifiedLocationStage);
        if (recontactStage && binding && !clarify && (verifiedLocationStage || (scheduledInterview && orderedReply) || !locationCard || (location?.key === WORK_LOCATION_KEY && recontactStage === "work_location")) && !interviewTimeChanged && !modelMarkedConfirmed
          && !replyPayload.skip && !replyPayload.handoff && !replyPayload.done
          && !replyPayload.interview.confirmed && !archive?.interview_confirmed
          && finalReply.messages.some(item => item.type === "text" && Boolean(item.content))
          && (orderedReply || finalReply.messages.every(item => item.type === "text" && !legacyInlineMedia.test(item.content || "")))) {
          markRecontactAnchor(db, { traceId, deviceCode, sessionKey, positionId,
            provider: "agent", turnId: text(body.turn_id), stage: recontactStage, binding, question:input });
        }
      },error=>request.log.warn({event:"agent_recontact_anchor_failed",traceId,err:error},"自动复聊触发记录写入失败"));
      return {
        ok: true,
        trace_id: traceId,
        evidence,
        session_key: sessionKey || null,
        reply: finalReply,
        archive: archive,
        raw,
        model: result.model,
        usage: result.usage,
        latency_ms: result.latency_ms,
        scripts: scripts.map((script) => script.id + " " + script.title),
        messages,
        ...(outgoingLocation && { location_card: outgoingLocation }),
        ...(confirmationDelivery?.location && { appointment_confirmation: true }),
      };
    } catch (error) {
      if (confirmationTransaction) db.exec("ROLLBACK TO private_appointment_reply; RELEASE private_appointment_reply");
      const failure = error as Error & { code?: string };
      saveTrace("failed", { code: failure.code || "agent_error", error: failure.message });
      return {
        ok: false,
        trace_id: traceId,
        evidence,
        error: failure.message,
        code: failure.code || "",
        messages,
        scripts: scripts.map((script) => script.id + " " + script.title),
      };
    }
  });
}
