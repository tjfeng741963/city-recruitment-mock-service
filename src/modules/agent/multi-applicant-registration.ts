import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { devicePositionId } from "../../shared/device-factories.js";
import { deviceInviteGroupBinding, ensureGroupConversation, resolveDeviceInviteGroup } from "../../shared/invite-group.js";
import { deviceReplyProvider } from "../dify/dify-reply.js";
import { isDirectRecipient } from "../messaging/recipient-binding.js";
import { appointmentConsentSignal, appointmentTime, asksBothToAttend, isUnrelatedAppointmentQuestion } from "./appointment-consent.js";
import { appointmentSettings, groupNoticeText } from "./appointment-dispatch.js";
import { archiveNoticeCompany, archiveNoticePosition, DEFAULT_GROUP_TEMPLATE } from "./archive-notify.js";
import { oldCustomerPolicy } from "./old-customers.js";
import { accountPaused } from "./reply-owner.js";
import { recruitmentAcknowledgement, registrationInvitation, registrationOfferPrefix } from "./recruitment-acknowledgement.js";

export const APPLICANT_GROUP_PREFIX = "applicant-group-notify:";

type Applicant = { name: string; phone: string };
type Slot = { date: string; time: string };
type Invite = Slot & { immediate: boolean; deliveredText: string; eventNumber?: bigint };
export type MultiApplicantScope = { code: string; account: string; session: string; position: number };
type Archive = Applicant & { city: string; interview_confirmed: boolean; interview_date: string; interview_time: string };
type DraftRow = { expected_count: number; people_json: string; accepted_date: string; accepted_time: string; last_turn_id: string };
type Prepared = {
  completeSubmission?: boolean;
  people: Applicant[]; expected?: number; primary?: Applicant; accepted?: Slot; message: string; ambiguous?: boolean; single?: boolean; obsolete?: boolean;
};

const phone = /(?<![0-9])1[3-9][0-9]{9}(?![0-9])/gu;
const namePattern = "[\\p{Script=Han}·]{2,5}";
const paired = new RegExp(`(?:^|[\\s,;、。])(?:(?:姓名|名字)[ \\t]*:[ \\t]*|(?:还有|我叫|我朋友叫|另一个叫)[ \\t]*)?(${namePattern}?)[ \\t,:=-]*(?:(?:的)?(?:手机号码|手机号|联系电话|电话号码|电话)[ \\t]*(?:是|为|:)?[ \\t]*)?(1[3-9][0-9]{9})(?![0-9])`, "gu");
const loneName = new RegExp(`^(?:(?:姓名|名字)\\s*:\\s*)?(${namePattern})$`, "u");
const namedOthers = /组团报名|一起报名|两个人|我们俩|我们两个|俩人|我们都|我和.{1,8}(?:一起|报名|来|去|参加)|我跟.{1,8}(?:一起|报名|来|去|参加)|还有(?:个|一个|一位|一人)|两位/u;
const pluralCommitment = /(?:我们(?:两个人|俩|两个)?|两(?:个人|位|人)|俩人)(?:也|都|一起|会|可以|能|确定|愿意|准时|要|想|一定|将|去|来|参加|到厂|面试|报名|[\s,，]){0,12}(?:来|去|到厂|参加)(?:面试|现场)?(?:[\s,，。.!！;；]|$)/u;
const uncertainty = /如果|要是|可能|不一定|再看看|还没确定|不去|不来|不能|不行|来不了|去不了|取消|改期|改时间|改到|改成|改天|换到|推迟|提前|吗|么|[?？]/u;
const changedPlans = /改期|改时间|改天|(?:面试|场次|到场|预约时间).{0,6}(?:改到|改成|换到|推迟|提前)|(?:推迟|提前).{0,6}(?:面试|场次|到场|预约时间)/u;
const limitedAttendance = /^(?:只有?|就)(?:我|他|她|[\p{Script=Han}·]{2,5})(?:能|会|可以)?(?:来|去|参加)(?:面试)?[。!]?$/u;
const singleAttendance = /(?:只有?|就)(?:我|他|她)(?:自己|一个人?|一人)|(?:只有?|就)(?:来|去|到|报名|参加)一(?:位|人|个)/u;
const sharedContact = /(?:共用|同用|同一个|一样的|都用).{0,10}(?:手机|电话|号码)|(?:手机|电话|号码).{0,10}(?:共用|同用|一样|通用)/u;
const rejectedName = /姓名|名字|家人|工友|同学|同伴|代报|三位|个人|组团|都能|都来|都去|面试|报名|电话|手机|我们|你们|可以|参加|一起|时间|同事|朋友|员工|联系|人员|本人|过来|一下|两位|好的/u;
export const timingFeedback = /^(?:还|好|太|很|有点|有些|比较|这么|那么|有点儿)(?:早|晚|迟)(?:了|呢|啊|吧|呀)?$/u;
export const validApplicantName = (value: string) => !rejectedName.test(value) && !timingFeedback.test(value);
// A scheduling question can be merged into the same turn as two registration lines.
const scheduleQuestion = /^(?:今[天早晚]|明[天早晚]|后天|(?:周|星期)[一二三四五六日天]|几点|哪天|什么时候)(?:可以|能来|能去|有|有?面试|行)?(?:呢|吗|么|呀|啊)?\??$/u;
const sameSlot = (a: Slot | undefined, b: Slot | undefined) => Boolean(a && b && a.date === b.date && a.time === b.time);
const scopeParams = (scope: MultiApplicantScope) => [scope.code, scope.account, scope.session, scope.position] as const;
export const countLabel = (count: number) => count === 2 ? "两位" : count + "位";
const confirmGroup = (slot: Slot, label: string) =>
  `${label}的报名资料已收到。面试安排是${slot.date} ${slot.time}。${label}都能来面试吗？`;

const groupSizePattern = /(?<!\d)([1-9]\d{0,3}|[两二三四五六七八九十])(?:个人|人|位|个)(?=(?:都|来|去|一起|组团|要|想|报名|参加|登记|面试|同行|[\s,。;]|$))/u;
function groupSize(input: string) {
  const value = groupSizePattern.exec(input)?.[1];
  if (value === "两" || /我们俩|俩人/u.test(input)) return 2;
  if (!value) return 0;
  return Number(value) || "零一二三四五六七八九十".indexOf(value);
}

function jointAnswer(input: string, count: number) {
  const reply = /^(?:我们)?(?:(?:[1-9]\d*|[两二三四五六七八九十])(?:个人|人|位|个)|俩)?都(?:(?:能|可以|行|没问题|确定|会|准时|一起)(?:来|去|到|参加)?|来|去|到|参加)(?:面试)?[。!]?$/u;
  const size = groupSize(input);
  return (!size || size === count) && reply.test(input);
}

const selectAttendees = "请只发确定能参加面试的姓名，多人用顿号隔开。";
const requestPhone = (name: string) => `请再发一下${name}的手机号。`;

// Only join complete alternating name/number blocks. Lists with names first
// and loose numbers afterwards must never be zipped by position.
function registrationLines(input: string) {
  const normalized = input.normalize("NFKC").trim()
    .replace(/^(?:名字|姓名)[ \t]*:[ \t]*([\p{Script=Han}·]{2,5})[ \t]*\r?\n(?:[ \t]*年龄[ \t]*:[ \t]*\d{0,2}岁?[ \t]*\r?\n)?[ \t]*(?:电话|手机号码?|手机号)[ \t]*:[ \t]*(1[3-9]\d{9})[ \t]*(?=\r?$)/gmu, "$1 $2");
  const lines = normalized.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  const header = lines.length > 1 && /报名|登记/u.test(lines[0]) && !/\d{7}/u.test(lines[0])
    && (namedOthers.test(lines[0]) || groupSize(lines[0]) > 1);
  const body = header ? lines.slice(1) : lines;
  const alternating = body.every((line, index) => {
    if (index % 2) return /^1[3-9]\d{9}$/u.test(line);
    const name = loneName.exec(line)?.[1];
    return name && validApplicantName(name) && !scheduleQuestion.test(name) && !recruitmentAcknowledgement(name);
  });
  if (body.length % 2 || !alternating) return lines.join("\n");
  const pairs = body.filter((_, i) => i % 2 === 0).map((name, i) => name + " " + body[2 * i + 1]);
  return (header ? [lines[0], ...pairs] : pairs).join("\n");
}

function readDraft(db: DatabaseSync, scope: MultiApplicantScope) {
  const row = db.prepare(`SELECT expected_count,people_json,accepted_date,accepted_time,last_turn_id FROM agent_multi_applicant_drafts
    WHERE device_code=? AND account_id=? AND session_key=? AND position_id=? AND updated_at>=?`)
    .get(...scopeParams(scope), Date.now() - 86_400_000) as DraftRow | undefined;
  if (!row) return undefined;
  const people = JSON.parse(row.people_json) as Applicant[];
  return { people, expected: row.expected_count, turnId: row.last_turn_id, accepted: row.accepted_date ? { date: row.accepted_date, time: row.accepted_time } : undefined };
}

/** Recheck the actual two submitted pairs before restoring an older, unaccepted draft. */
export function submittedPair(db: DatabaseSync, scope: MultiApplicantScope, original: string, primary: Applicant) {
  const draft = readDraft(db, scope);
  const text = registrationLines(original);
  const matches = [...text.matchAll(paired)];
  if (!draft || draft.accepted || !Array.isArray(draft.people) || draft.expected > 2 || draft.people.length !== 2 || matches.length !== 2
      || text.match(phone)?.length !== 2 || sharedContact.test(text)
      || !draft.people.every(person => person?.name && validApplicantName(person.name)
        && matches.some(match => person.name === match[1] && person.phone === match[2]))
      || !draft.people.some(person => person.name === primary.name && person.phone === primary.phone)) return;
  const other = draft.people.find(person => person.phone !== primary.phone && person.name !== primary.name);
  if (other) return { people: draft.people, other };
}

/** A bare 嗯 answers only an explicit question about both applicants attending. */
export function attendanceReply(text: string, prompt: string, count = 2) {
  if (/^嗯{1,2}[。.!！]?$/u.test(text.trim()) && asksBothToAttend(prompt, count)) return "affirmative";
  return recruitmentAcknowledgement(text);
}

/** Exact submitted pairs only. Never assign two loose phone numbers by line/list order. */
export function prepareMultiApplicantRegistration(db: DatabaseSync, scope: MultiApplicantScope, input: string, turnId: string,
  prior: (Applicant & { interview_date: unknown; interview_time: unknown; interview_confirmed: unknown }) | undefined,
  currentInvite: Invite | undefined,
  context: { facts: Record<string, unknown>; delivered: string; previousQuestion: string; bareName?: string }): Prepared | undefined {
  const { facts, delivered, previousQuestion, bareName } = context;
  const draft = readDraft(db, scope);
  if (draft && BigInt(turnId) < BigInt(draft.turnId)) return { people: [], message: "", obsolete: true };
  // Only an explicit response to the attendance-list question can narrow a pending group.
  if (draft && !draft.accepted && !prior?.interview_confirmed && delivered === selectAttendees.normalize("NFKC")) {
    const names = input.trim().split(/[、，,\s]+/u);
    const selected = draft.people.filter(person => person.phone && names.includes(person.name));
    if (selected.length && selected.length === names.length) {
      const single = selected.length === 1;
      const subject = single ? selected[0].name : countLabel(selected.length) + "都";
      const offer = registrationInvitation(db, scope.position, facts, Date.now(), subject);
      if (offer) return { people: selected, primary: selected[0], single, expected: selected.length, message: offer };
    }
    if (recruitmentAcknowledgement(input) || names.some(name => draft.people.some(person => person.name === name))) {
      return { people: draft.people, expected: draft.expected, ambiguous: true, message: selectAttendees };
    }
  }
  const pendingNames = draft?.people.filter(person => !person.phone) ?? [];
  let normalized = registrationLines(input);
  // A bare number answers only the observed, unambiguous request for this person.
  if (pendingNames.length === 1 && delivered === requestPhone(pendingNames[0].name)
      && /^1[3-9]\d{9}$/u.test(normalized)) normalized = pendingNames[0].name + " " + normalized;
  const numbers = normalized.match(phone) ?? [];
  const matches = [...normalized.matchAll(paired)].filter(match => validApplicantName(match[1]));
  const lines = normalized.split(/[\n;]/u).map(line => line.trim());
  const asksSchedule = lines.some(line => scheduleQuestion.test(line));
  const arrivingNow = /^(?:那)?(?:我|我们)?(?:等下|等会儿?|待会儿?|马上|一会儿?)(?:就)?(?:过来|过去)(?:联系你|找你|面试)?[。.!！]?$/u;
  const lone = lines.filter(line => !jointAnswer(line, draft?.people.length ?? 0) && !arrivingNow.test(line) && !scheduleQuestion.test(line) && !recruitmentAcknowledgement(line))
    .map(line => loneName.exec(line)?.[1] || "").filter(name => name && validApplicantName(name) && !groupSize(name));
  const size = groupSize(normalized);
  const collective = namedOthers.test(normalized) || size > 1;
  // A first unsolicited pair can have just the number in the single-applicant archive.
  // Recover its name only from the immediately preceding complete pair with that exact number.
  const previousText = prior?.phone && !prior.name && matches.length ? registrationLines(previousQuestion) : "";
  const previousPair = [...previousText.matchAll(paired)][0];
  const previousName = previousPair && previousPair[0] === previousText && previousPair[2] === prior?.phone && validApplicantName(previousPair[1])
    ? previousPair[1] : "";
  const knownName = prior?.name || previousName, knownPhone = prior?.phone || "";
  const previous = knownName && knownPhone ? { name: knownName, phone: knownPhone } : undefined;
  const detailLines = lines.filter(line => !/^面试入职日期\s*:/u.test(line));
  const splitCompanion = previous && matches.length > 0 && detailLines.length === matches.length
    && matches.every((match, index) => match[1] !== knownName && detailLines[index] === match[0].trim());
  const count = draft?.people.length ?? 0;
  const fewerAttendees = size > 0 && size < count && !numbers.length && /(?:都|能|可以|来|去|参加)/u.test(normalized);
  const multiple = splitCompanion || numbers.length > 1 || (collective
    && (matches.length > 0 || lone.length > 0 || /面试|报名|登记|同行/u.test(normalized)));
  const cancelsDraft = draft && (fewerAttendees || limitedAttendance.test(normalized) || singleAttendance.test(normalized) || (!isUnrelatedAppointmentQuestion(normalized)
    && (changedPlans.test(normalized) || ["decline", "tentative"].includes(appointmentConsentSignal(normalized)))));
  const reply = count >= 2 && currentInvite?.immediate
    ? attendanceReply(normalized, currentInvite.deliveredText, count) : undefined;
  const expected = Math.max(2, draft?.expected ?? 0, size);
  const joint = Boolean(draft && jointAnswer(normalized, count));
  const acceptsPrompt = (reply === "affirmative" || joint) && draft && currentInvite?.immediate && asksBothToAttend(currentInvite.deliveredText, count)
    && currentInvite.eventNumber !== undefined && currentInvite.eventNumber > BigInt(draft.turnId)
    && currentInvite.eventNumber < BigInt(turnId)
    && (!prior?.interview_confirmed || (prior.interview_date === currentInvite.date && prior.interview_time === currentInvite.time));
  const addingName = draft && count < expected && bareName && lone.length === 1 && lone[0] === bareName;
  const attendance = joint || /^(?:我|他|她)(?:能|可以|会)?(?:来|去|参加)(?:面试)?[。!]?$/u.test(normalized)
    || recruitmentAcknowledgement(normalized) || appointmentConsentSignal(normalized) === "accept"
    || /^(?:我们)?(?:[两二三四五六七八九十\d]+个?人?|俩)?都(?:能|可以)/u.test(normalized);
  const continuesDraft = draft && (addingName || numbers.length || (!draft.accepted && attendance) || pluralCommitment.test(normalized));
  if (!multiple && !continuesDraft && !cancelsDraft) return;
  if (cancelsDraft) return {
    people: draft.people, expected, ambiguous: true,
    message: !prior?.interview_confirmed && draft.people.length && !changedPlans.test(normalized)
      ? selectAttendees : "收到，面试安排需要重新确认。确认后我再登记。",
  };
  if (!numbers.length && !prior && !currentInvite && !draft && !/面试|报名|登记/u.test(normalized)) return;
  const people = new Map<string, Applicant>((draft?.people ?? []).map(item => [item.name, { ...item }]));
  if (previous && (splitCompanion || (!draft && collective && matches.length === 0))) {
    people.set(previous.name, previous);
  }
  let conflict = sharedContact.test(normalized) || matches.length !== numbers.length;
  for (const match of matches) {
    const [, name, number] = match;
    if ((people.get(name)?.phone && people.get(name)?.phone !== number)
        || [...people.values()].some(item => item.phone === number && item.name !== name)) {
      conflict = true;
      break;
    }
    people.set(name, { name, phone: number });
  }
  if (!attendance || addingName || matches.length) {
    for (const name of lone) if (!people.has(name)) people.set(name, { name, phone: "" });
  }
  if (people.size > expected && [...people.values()].some(person => !person.phone)) conflict = true;
  const matchesArchive = [...people.values()].filter(item => item.phone
    && (!knownName || item.name === knownName) && (!knownPhone || item.phone === knownPhone));
  let primary = matchesArchive.length === 1 ? matchesArchive[0] : undefined;
  if (previous && people.get(previous.name)?.phone && !primary) conflict = true;
  if (previous && !primary && people.size === 1 && /还有|另一|同伴|朋友|同事/u.test(normalized)) {
    people.set(previous.name, previous);
    primary = previous;
  }
  if (!primary && (knownName || knownPhone) && people.size >= 2) conflict = true;
  if (!primary && !knownName && !knownPhone) primary = [...people.values()].find(candidate => candidate.phone);
  if (conflict) return {
    people: draft?.people ?? [], expected, ambiguous: true,
    message: "我还不能确认每位报名人对应的手机号，请按「姓名 手机号」一人一行发给我。",
  };
  const priorSlot = prior?.interview_confirmed && appointmentTime(String(prior.interview_date || ""), String(prior.interview_time || "")) > Date.now()
    ? { date: String(prior.interview_date), time: String(prior.interview_time) } : undefined;
  const slot = priorSlot || (currentInvite?.immediate || sameSlot(currentInvite, draft?.accepted) ? currentInvite : undefined);
  const unchanged = count === people.size && draft?.people.every(person =>
    people.has(person.name) && (!person.phone || people.get(person.name)?.phone === person.phone));
  // Two complete forms and an unqualified imminent visit in the same turn.
  const arrivingTogether = currentInvite?.immediate && currentInvite.date === new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" })
    && matches.length === 2 && people.size === 2 && lines.length === 3 && arrivingNow.test(lines[2])
    && matches.every((match, i) => match[0].trim() === lines[i]);
  const committed = arrivingTogether || (unchanged && acceptsPrompt)
    || (people.size === 2 && pluralCommitment.test(normalized) && !uncertainty.test(normalized)
      && (!draft || !currentInvite || (currentInvite.eventNumber !== undefined && currentInvite.eventNumber > BigInt(draft.turnId))));
  const accepted = people.size < expected || asksSchedule || uncertainty.test(normalized) ? undefined
    : committed ? slot : unchanged && sameSlot(slot, draft?.accepted) ? draft?.accepted : undefined;
  const list = [...people.values()];
  const label = countLabel(list.length);
  const missing = list.filter(item => !item.phone).map(item => item.name);
  const remaining = expected - list.length;
  let message: string;
  if (!list.length) message = `请把${countLabel(expected)}的姓名和对应手机号发给我，一人一行。`;
  else if (missing.length) message = requestPhone(missing.join("和"));
  else if (remaining > 0) message = `已收到${list.map(item => item.name).join("、")}的资料，请再发其余${remaining}位的姓名和手机号。`;
  else if (accepted) message = `${label}的报名资料已收到，按已确认的面试时间登记。`;
  else if (slot && (priorSlot || !currentInvite?.deliveredText.startsWith(registrationOfferPrefix))) {
    message = confirmGroup(slot, label);
  } else {
    message = registrationInvitation(db, scope.position, facts, Date.now(), label + "都")
      || `${label}的报名资料已收到。请问${label}打算哪天几点来面试？`;
  }
  const completeSubmission = !!primary && !missing.length && remaining <= 0 && !asksSchedule && !uncertainty.test(normalized)
    && !changedPlans.test(normalized) && !limitedAttendance.test(normalized) && matches.length > 0
    && (draft?.expected === list.length || size === list.length || matches.length === list.length)
    && lines.every(line => !/^面试入职日期\s*:/u.test(line)
      || /^面试入职日期\s*:\s*(?:今天|明天|后天|\d{1,2}号|[本这下](?:周|星期)[一二三四五六日天]|(?:\d{4}[-年/])?\d{1,2}[-月/]\d{1,2}[日号]?)?$/u.test(line))
    && detailLines.every(line => matches.some(match => match[0].trim() === line) || groupSize(line) === list.length && /报名/u.test(line));
  return { people: list, expected, primary, accepted, message, completeSubmission };
}

export function saveMultiApplicantRegistration(db: DatabaseSync, scope: MultiApplicantScope, turnId: string, prepared: Prepared, archive: Archive, address: string) {
  if (!prepared.people.length && !prepared.expected) return;
  const now = Date.now();
  const params = scopeParams(scope);
  if (prepared.single) {
    db.prepare(`DELETE FROM agent_multi_applicant_drafts WHERE device_code=? AND account_id=? AND session_key=?
      AND position_id=? AND accepted_date=''`).run(...params);
    return;
  }
  db.exec("SAVEPOINT multi_applicant_registration");
  try {
    db.prepare(`INSERT INTO agent_multi_applicant_drafts
      (device_code,account_id,session_key,position_id,people_json,accepted_date,accepted_time,last_turn_id,updated_at,expected_count) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(device_code,account_id,session_key,position_id) DO UPDATE SET people_json=excluded.people_json,expected_count=excluded.expected_count,
      accepted_date=excluded.accepted_date,accepted_time=excluded.accepted_time,last_turn_id=excluded.last_turn_id,updated_at=excluded.updated_at`)
      .run(...params, JSON.stringify(prepared.people), prepared.accepted?.date ?? "", prepared.accepted?.time ?? "", turnId, now, prepared.expected ?? 0);
    const date = archive.interview_date, time = archive.interview_time;
    const destination = deviceInviteGroupBinding(db, scope.code);
    const group = destination.startsWith("R:") ? resolveDeviceInviteGroup(db, scope.code, destination) : undefined;
    if (!prepared.ambiguous && archive.name && archive.phone && archive.interview_confirmed
      && sameSlot(prepared.accepted, { date, time }) && appointmentTime(date, time) > now) {
      for (const applicant of prepared.people) {
        if (!applicant.phone || applicant.phone === archive.phone || applicant.name === archive.name) continue;
        db.prepare(`INSERT INTO agent_multi_applicants
          (device_code,account_id,session_key,position_id,name,phone,interview_date,interview_time,admitted_at)
          VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`).run(...params, applicant.name, applicant.phone, date, time, now);
        const row = db.prepare(`SELECT id,command_id,name FROM agent_multi_applicants
          WHERE device_code=? AND account_id=? AND session_key=? AND position_id=? AND phone=? AND interview_date=? AND interview_time=?`)
          .get(...params, applicant.phone, date, time);
        if (!group || !row || row.command_id || row.name !== applicant.name) continue;
        const settings = appointmentSettings(db, scope.code);
        const template = settings.enabled ? settings.groupTemplate : DEFAULT_GROUP_TEMPLATE;
        const content = groupNoticeText(template, { 姓名: applicant.name, 手机号: applicant.phone, 面试日期: date,
          面试时间: time, 面试地址: address, 城市: archive.city, 公司: archiveNoticeCompany(db, scope.position), 岗位: archiveNoticePosition(db, scope.position) }, "confirmed");
        if (!content || [...content].length > 500) continue;
        const command = randomUUID();
        const groupCustomer = ensureGroupConversation(db, scope.code, group.conv_id, group.name);
        db.prepare(`INSERT INTO bridge_commands(id,device_code,customer_id,contact_id,content,idempotency_key,kind,created_at)
          VALUES (?,?,?,?,?,?,'group-notify',?)`).run(command, scope.code, groupCustomer, group.conv_id, content, APPLICANT_GROUP_PREFIX + row.id, now);
        db.prepare("UPDATE agent_multi_applicants SET command_id=? WHERE id=?").run(command, row.id);
      }
    }
    db.exec("RELEASE multi_applicant_registration");
  } catch (error) {
    db.exec("ROLLBACK TO multi_applicant_registration; RELEASE multi_applicant_registration");
    throw error;
  }
}

/** Claim only for the original account, group and still-confirmed appointment. */
export function applicantNoticeIsCurrent(db: DatabaseSync, code: string, account: string, command: string, now: number): boolean {
  const row = db.prepare(`SELECT p.session_key,p.interview_date,p.interview_time,p.position_id FROM agent_multi_applicants p
    JOIN agent_archive a ON a.session_key=p.session_key AND a.position_id=p.position_id
      AND a.interview_confirmed=1 AND a.interview_date=p.interview_date AND a.interview_time=p.interview_time
      AND COALESCE(a.arrival_status,'')=''
    JOIN agent_multi_applicant_drafts v ON v.device_code=p.device_code AND v.account_id=p.account_id
      AND v.session_key=p.session_key AND v.position_id=p.position_id
      AND v.accepted_date=p.interview_date AND v.accepted_time=p.interview_time
    JOIN agent_conversations c ON c.external_conversation_id=p.session_key AND c.device_code=p.device_code
      AND c.account_id=p.account_id AND c.takeover=0 AND c.state='active' AND c.recruit_status<>'disqualified'
    JOIN bridge_contacts b ON b.device_code=c.device_code AND b.customer_id=c.customer_id AND b.contact_id=p.session_key
    JOIN service_positions s ON s.id=p.position_id AND s.status='enabled'
    WHERE p.command_id=? AND p.device_code=? AND p.account_id=?
      AND EXISTS (SELECT 1 FROM json_each(v.people_json) person
        WHERE json_extract(person.value,'$.phone')=p.phone AND json_extract(person.value,'$.name')=p.name)`).get(command,code,account);
  return Boolean(row && appointmentTime(String(row.interview_date), String(row.interview_time)) > now
    && isDirectRecipient(account, String(row.session_key)) && devicePositionId(db,code) === row.position_id
    && deviceReplyProvider(db, code) === "agent" && oldCustomerPolicy(db, code, String(row.session_key)) !== "paused"
    && !accountPaused(db, code));
}
