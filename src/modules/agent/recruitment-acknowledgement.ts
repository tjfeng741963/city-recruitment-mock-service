import { appointmentConsentSignal, appointmentSlotFromPrompt, appointmentTime, isAppointmentConfirmationPrompt, isEmojiOnly } from "./appointment-consent.js";
import type { OpeningItem } from "./agent-orchestrator.js";
import type { DatabaseSync } from "node:sqlite";
import { interviewSchedule, scheduleForPoint, validateInterview } from "../dify/dify-interview.js";

const registrationQuestion = "你有意向报名这个岗位吗？我可以帮你登记面试。";
const clarifyRegistration = "你是想报名面试吗？有意向的话，我可以帮你登记。";
const reminderPrefix = "方便时把你的";
const recruitmentTopic = /招聘|岗位|工厂|厂区|工作内容|上班|下班|薪资|工资|待遇|工价|小时工|元\/小时|块每小时|宿舍|食堂|住宿|包吃住|班次|长白班|两班倒|早班|晚班|夜班|面试.{0,3}(?:地点|集合点)/u;
const ending = /(?:已经|已|帮你)(?:登记好了|登记完成|登记成功|约好了|约好面试|安排好了)|(?:面试|报名|登记)(?:已|已经)(?:安排|确认|登记|完成|成功)|祝你|再见|不打扰|先聊到这/u;
const contactFields = "(?:姓名|名字|手机号|手机号码|联系电话)";
export const requestsRegistrationDetails = new RegExp(
  `(?:发|给|填|留|告诉|提供)[^。！？!?]{0,18}${contactFields}|(?:把|将)[^。！？!?]{0,8}${contactFields}[^。！？!?]{0,14}(?:发|给|填|留|提供)`, "u",
);
const registrationPrompt = /(?:有意向|有兴趣|愿意|想|要不要|需要(?:我)?)[^，,。.!！？?]{0,12}(?:报名|登记面试)(?:这个岗位|这个职位|面试)?(?:吗|么|不|呢)?[？?]/u;
const decliningRegistration = /不(?:想|用|要|考虑|打算|准备)(?:再|了|这次)?(?:报名|登记|面试|找(?:工作)?|考虑)|不感兴趣|没兴趣|不考虑了|不用了|拜拜|再见|晚点再联系/u;
const normalize = (value: string) => value.normalize("NFKC").trim().replace(/\s+/gu, " ");

type Acknowledgement = "affirmative" | "courtesy";

const registrationDetails = /^麻烦发一下你的(?:姓名和手机号|姓名|手机号),我帮你登记面试。$/u;

function onlyRegistrationDetails(input: string, name: string, phone: string): boolean {
  let rest = input.normalize("NFKC");
  if (name) rest = rest.replace(name, "");
  if (phone) rest = rest.replace(phone, "");
  return Boolean(rest !== input.normalize("NFKC") && !rest.replace(/我叫|我是|姓名|名字|手机号码|手机号|联系电话|电话号码|电话|[\s:：,，。.!！、;；]/gu, ""));
}

/** Allow a short attendance answer only when the previous delivered question was about the interview. */
export function acceptsInterviewRegistration(input: string, deliveredQuestion = "", name = "", phone = "", verifiedSlot = false): boolean {
  const value = normalize(input.split(/[\r\n,，。]+/u)
    .filter(part => part.trim() && !onlyRegistrationDetails(part, name, phone)).join("，"));
  if (["decline", "tentative", "question"].includes(appointmentConsentSignal(value))) return false;
  const asksAttendance = isAppointmentConfirmationPrompt(deliveredQuestion)
    || /(?:能|可以|确定|方便).{0,5}(?:来|去|到厂|参加)面试吗[？?]?$/u.test(deliveredQuestion);
  if (verifiedSlot && asksAttendance && /^(?:好(?:的)?|行|可以|没问题)(?:[,， ]+(?:好(?:的)?|行|可以|没问题))*[。.!！]*$/u.test(value)) return true;
  const answer = /^(?:(?:好(?:的)?|行|没问题)[,，。!！ ]+)?(?:我)?(?:可以|能|愿意|确定(?:可以|能)?|会|一定会)(?:(?:来|去|过来|过去|到厂)(?:参加)?|参加)(面试)?(?:的|啊|呀)?[。.!！]*$/u.exec(value);
  return Boolean(answer && (answer[1] || asksAttendance));
}

export function registrationFieldsOnly(input: string, name: string, phone: string): boolean {
  return onlyRegistrationDetails(input.replace(/^[ \t]*(?:年龄[ \t]*[:：][ \t]*(?:\d{1,2}岁?)?|面试入职日期[ \t]*[:：])[ \t]*$/gmu, ""), name, phone);
}

export function interviewRegistrationDetails(input: string, deliveredText: string, name: string, phone: string): boolean {
  return (registrationDetails.test(normalize(deliveredText)) || requestsRegistrationDetails.test(deliveredText))
    && registrationFieldsOnly(input, name, phone);
}

export const pendingRegistrationText = "报名信息已收到，面试时间待安排。";
export const registrationOfferPrefix = "报名信息已收到。面试安排是";

export function offeredRegistrationStillOpen(db: DatabaseSync, positionId: number, facts: Record<string, unknown>,
    offer: { date: string; time: string; deliveredText: string }) {
  const schedule = interviewSchedule(db, positionId, {
    interview_time: facts.interview_time || facts.interview_time_text, interview_address: facts.interview_address,
  });
  const matches = schedule.points.filter(point => schedule.points.length === 1 || offer.deliveredText.includes(point.name.normalize("NFKC")));
  return matches.length === 1 && !("error" in validateInterview(db, positionId, schedule, offer.date, offer.time, matches[0].name));
}

/** Only assign a time when the requested day has one unambiguous open slot. */
export function registrationSlot(db: DatabaseSync, positionId: number, facts: Record<string, unknown>, now: number, date?: string) {
  const hours = String(facts.interview_time || facts.interview_time_text || "");
  const schedule = interviewSchedule(db, positionId, { interview_time: hours, interview_address: facts.interview_address });
  if (schedule.points.length !== 1) return;
  const point = schedule.points[0];
  const day = date || nextInterview(db, positionId, facts, now)?.date;
  if (!day) return;
  const regular = scheduleForPoint(schedule, point);
  const starts = new Set(schedule.extraSlots.filter(slot => slot.date === day && slot.point === point.name).map(slot => slot.start));
  if (regular.days.includes(new Date(day).getUTCDay())) {
    for (const slot of regular.slots) starts.add(slot.start);
  }
  const available = [...starts].filter(time => !("error" in validateInterview(db, positionId, schedule, day, time, point.name, new Date(now))));
  if (available.length === 1) return { date: day, time: available[0], point };
}

/** Use the same booking calendar for immediate replies and missed registration questions. */
function nextInterview(db: DatabaseSync, positionId: number, facts: Record<string, unknown>, now: number) {
  const hours = String(facts.interview_time || facts.interview_time_text || "");
  const schedule = interviewSchedule(db, positionId, { interview_time: hours, interview_address: facts.interview_address });
  const today = new Date(now).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
  const first = Date.parse(today + "T00:00:00Z");
  const point = schedule.points.length === 1 ? schedule.points[0] : undefined;
  const regular = point && (!point.interview_time || point.interview_time === hours)
    ? schedule.slots.map(slot => ({ ...slot, point: point.name })) : [];
  for (let offset = 0; offset <= 30; offset++) {
    const day = new Date(first + offset * 86_400_000);
    const date = day.toISOString().slice(0, 10);
    const extras = schedule.extraSlots.filter(slot => slot.date === date);
    const candidates = schedule.days.includes(day.getUTCDay()) ? [...extras, ...regular] : extras;
    for (const slot of candidates.sort((a, b) => a.start.localeCompare(b.start))) {
      if (appointmentTime(date, slot.start) <= now) continue;
      const booking = validateInterview(db, positionId, schedule, date, slot.start, slot.point, new Date(now));
      if ("error" in booking) continue;
      const extra = extras.find(item => item.point === slot.point && item.start === slot.start);
      const time = slot.start === slot.end ? slot.start : slot.start + "–" + slot.end;
      return { date, start: slot.start, time, hours, point: extra?.point, regularPoint: point && point.name !== point.address ? point.name : "" };
    }
  }
}

export function registrationInvitation(db: DatabaseSync, positionId: number, facts: Record<string, unknown>, now: number, subject = "你") {
  const slot = nextInterview(db, positionId, facts, now);
  if (!slot) return;
  const weekday = "日一二三四五六"[new Date(slot.date).getUTCDay()];
  const label = slot.date + "（周" + weekday + "）";
  const pointName = slot.point || slot.regularPoint;
  const place = pointName ? "，地点是" + pointName : "";
  const question = (at: string) => `${registrationOfferPrefix}${label} ${at}${place}，${subject}能来面试吗？`;
  const prompt = question(slot.time);
  return appointmentSlotFromPrompt(prompt, slot.date, slot.point ? slot.time : slot.hours) ? prompt : question(slot.start);
}

export const nextInterviewTimePlaceholder = "{最近面试时间}";

export function renderNextInterviewTime(db: DatabaseSync, positionId: number, facts: Record<string, unknown>, now: number, text: string) {
  const variable = nextInterviewTimePlaceholder;
  if (!text.includes(variable)) return text;
  const slot = nextInterview(db, positionId, facts, now);
  if (!slot) return text.replaceAll(variable, "近期");
  const [, month, day] = slot.date.split("-").map(Number);
  const time = slot.start === "12:00" ? "中午12点" : slot.start;
  return text.replaceAll(variable, `${month}月${day}号${time}`);
}

export function registrationForm(dataJson: unknown): string {
  if (typeof dataJson !== "string") return "";
  try {
    const form = JSON.parse(dataJson)?.base_sections?.registration_form;
    if (typeof form === "string" && form.length <= 1000 && requestsRegistrationDetails.test(form)
        && /姓名|名字/u.test(form) && /电话|手机/u.test(form)) return form.trim();
  } catch { /* Older positions may have no readable form. */ }
  return "";
}

export function interviewRegistrationReply(name: string, phoneReceived: boolean, form = ""): string {
  if (!name && !phoneReceived && form) return form;
  const missing = [!name && "姓名", !phoneReceived && "手机号"].filter(Boolean).join("和");
  return missing ? `麻烦发一下你的${missing}，我帮你登记面试。` : pendingRegistrationText;
}

export function recruitmentAcknowledgement(input: string): Acknowledgement | undefined {
  const normalized = normalize(input).replace(/[\uFE0E\uFE0F\p{Emoji_Modifier}]/gu, "");
  if (/^(?:[👍👌✅🆗🤝]|(?:\[OK\]|\[强\]|\[握手\]))+$/iu.test(normalized)) return "affirmative";
  if (isEmojiOnly(normalized) && !/[👎🙅❌😡🤬]/u.test(normalized)) return "courtesy";
  if (appointmentConsentSignal(normalized) === "ack") {
    return /收到|知道了|谢谢|^嗯+[。！!.\s]*$/u.test(normalized) ? "courtesy" : "affirmative";
  }
}

export function recruitmentAckReply(input: {
  acknowledgement: Acknowledgement;
  latestOutbound: { text: string; opening?: true } | undefined;
  opening: OpeningItem[];
  previousQuestion: string;
  name: string;
  phoneReceived: boolean;
  form?: string;
}): string | undefined {
  const { acknowledgement, latestOutbound, opening, previousQuestion, name, phoneReceived } = input;
  if (!latestOutbound || decliningRegistration.test(previousQuestion)) return;
  const lastCustomerSignal = appointmentConsentSignal(previousQuestion);
  if (lastCustomerSignal === "decline" || lastCustomerSignal === "tentative") return;
  if (latestOutbound.opening) return name && phoneReceived ? undefined : registrationQuestion;
  const previousText = latestOutbound.text;
  // A delivered invitation without a specific slot starts registration only.
  // A reply about pay or a generic opening receipt cannot confirm attendance.
  if (acknowledgement === "affirmative" && !(name && phoneReceived)
      && /(?:^|[,。! ])(?:你)?(?:今天|明天|后天)?(?:方便|能|可以)(?:过来|来|到公司|到厂|去公司|去厂里)面试(?:入职)?吗\?$/u.test(previousText)
      && opening.some(item => item.kind === "text" && normalize(item.content ?? "") === previousText)) {
    return interviewRegistrationReply(name, phoneReceived, input.form);
  }
  if (ending.test(previousText) || isAppointmentConfirmationPrompt(previousText)) return;

  const clarified = previousText === normalize(clarifyRegistration);
  const askedInterest = !clarified && registrationPrompt.test(previousText);
  const missing = [!name && "姓名", !phoneReceived && "手机号"].filter(Boolean);
  if (askedInterest || clarified) {
    if (!missing.length) return acknowledgement === "affirmative" ? "你方便哪天来面试？" : undefined;
    if (acknowledgement !== "affirmative") return askedInterest ? clarifyRegistration : undefined;
    return interviewRegistrationReply(name, phoneReceived, input.form);
  }

  if (previousText.startsWith(reminderPrefix)) return;
  const isOpening = opening.some(item => item.kind === "text" && normalize(item.content ?? "") === previousText);
  if (isOpening) return name && phoneReceived ? undefined : registrationQuestion;
  if (requestsRegistrationDetails.test(previousText)) {
    if (missing.length && /报名|登记|面试/u.test(previousText)) {
      return reminderPrefix + missing.join("和") + "发给我，我帮你登记面试。";
    }
    return;
  }
  if (recruitmentTopic.test(previousText) && !(name && phoneReceived)) return registrationQuestion;
}
