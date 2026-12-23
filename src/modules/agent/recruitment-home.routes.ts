import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { canAccessCity, canAccessDevice, getUserScope } from "../../auth/user-scopes.js";
import { enterpriseContext } from "../../enterprise-context.js";
import { devicePositionId, parseDeviceData } from "../../shared/device-factories.js";
import { activeInterviewExtraSlots } from "../../shared/interview-extra-slots.js";
import { monthDayOf } from "./archive-notify.js";
import { APPLICANT_GROUP_PREFIX } from "./multi-applicant-registration.js";
import { archiveCandidates } from "./archive-candidates.js";
import { readReplyQueue } from "./client-reply-queue.js";
import { readStatusDashboard } from "./status-dashboard.js";

type Task = {
  id: string; device_code: string; name: string; label: string; at: number;
  customer_id?: number; registration?: string; warning?: boolean;
};

const deliveryLabels: Record<string, string> = {
  absent: "未入队", queued: "待发送", claimed: "发送中", failed: "发送失败", unknown: "结果待核对",
};

function deliveryState(command: Record<string, unknown>, now: number) {
  if (command.status === "claimed" && Number(command.lease_until) <= now) return "unknown";
  return String(command.status);
}

type Booking = ReturnType<typeof archiveCandidates>[number];

// Legacy Agent and Dify notifications may have kind=message. Only exact keys
// identify the registrant. A simulated or unrelated group receipt proves nothing.
function groupStatus(commands: Record<string, unknown>[], booking: Booking, now: number, expectedGroup: string) {
  for (const cmd of commands) {
    if (cmd.status !== "succeeded" || cmd.simulated || !cmd.receipt_at) continue;
    if (expectedGroup.startsWith("R:") && expectedGroup !== cmd.contact_id) continue;
    const prefix = String(cmd.contact_id) + ":";
    const message = String(cmd.message_id);
    if (!prefix.startsWith("R:") || !message.startsWith(prefix) || !message.slice(prefix.length).trim()) continue;
    const content = String(cmd.content);
    const slot = content.match(/\b(\d{1,2}\/\d{1,2})\s+(\d{2}:\d{2})\b/);
    if (slot && (slot[1] !== monthDayOf(booking.interview_date) || slot[2] !== booking.interview_time.padStart(5, "0"))) continue;
    if (/1[3-9]\d{9}/.test(content) && !content.includes(booking.phone)) continue;
    return "sent";
  }
  if (!commands.length) return "absent";
  const status = deliveryState(commands[0], now);
  return status === "succeeded" ? "unknown" : status;
}

function registrationSummary(db: DatabaseSync, records: Booking[], date: string, now: number) {
  const booked: Booking[] = [];
  const tasks: Task[] = [];
  const companions = db.prepare(`SELECT p.id,p.name,p.phone,p.admitted_at,p.command_id
    FROM agent_multi_applicants p JOIN bridge_devices b ON b.device_code=p.device_code AND b.account_id=p.account_id
    WHERE p.device_code=? AND p.session_key=? AND p.position_id=? AND p.interview_date=? AND p.interview_time=?
      AND p.phone<>? AND p.phone<>'' AND p.name<>''`);
  const currentChat = db.prepare(`SELECT 1 FROM agent_conversations c JOIN bridge_devices b
    ON c.device_code=b.device_code AND c.account_id=b.account_id
    WHERE c.device_code=? AND c.customer_id=? AND b.account_id<>''`);
  const dispatch = db.prepare(`SELECT a.created_at, a.group_id, a.source_json, n.id notice_id,
      CASE WHEN json_valid(n.attachment_json) THEN n.attachment_json->>'location_card' END card,
      l.id location_id
    FROM appointment_dispatch a JOIN bridge_devices b ON b.device_code=a.device_code AND b.account_id=a.account_id
    LEFT JOIN bridge_commands n ON n.device_code=a.device_code AND n.id=a.notice_command_id AND n.kind='appointment_notice'
    LEFT JOIN bridge_commands l ON l.device_code=n.device_code AND l.after_command_id=n.id AND l.kind='appointment_location'
    WHERE a.device_code=? AND a.archive_key=? AND a.verified_at IS NOT NULL`);
  const notifications = db.prepare(`SELECT status,lease_until,simulated,receipt_at,message_id,contact_id,content,created_at
    FROM bridge_commands WHERE device_code=? AND idempotency_key IN (?,?) AND (? IS NULL OR id=?)
    ORDER BY created_at DESC,id DESC`);
  const missingPrivate: Task[] = [];
  for (const row of records) {
    if (row.interview_state !== "confirmed" || row.status === "disqualified" || row.interview_date < date) continue;
    if (row.has_conversation && !currentChat.get(row.device_code, row.customer_id)) continue;
    booked.push(row);
    if (!row.has_conversation) continue;
    const session = row.session_key;
    const attempt = dispatch.get(row.device_code, session);
    const source = parseDeviceData(attempt?.source_json);
    const current = !attempt || (source.date === row.interview_date && source.time === row.interview_time
      && source.phone === row.phone && source.position === row.position_id);
    if (attempt && row.status !== "checked_in") {
      if (!current || !attempt.notice_id || (attempt.card && !attempt.location_id)) {
        const label = !current ? "面试安排有变，待核对" : !attempt.notice_id ? "面试通知未入队" : "面试定位卡未入队";
        missingPrivate.push({ id: "dispatch:" + session, device_code: row.device_code, name: row.name,
          registration: session, at: Number(attempt.created_at), warning: true, label });
      }
    }
    const addTask = (person: Booking, keys: [string, string], id: string, at: number, commandId: string | null) => {
      if (row.status === "checked_in") return;
      const commands = notifications.all(row.device_code, keys[0], keys[1], commandId, commandId);
      const status = current ? groupStatus(commands, person, now, String(attempt?.group_id ?? "")) : "unknown";
      if (status === "sent") return;
      tasks.push({ id, device_code: row.device_code, name: person.name, registration: session,
        label: "报名群名单" + deliveryLabels[status], at: Number(commands[0]?.created_at ?? at),
        warning: ["unknown", "failed", "absent"].includes(status) });
    };
    addTask(row, ["group-notify:" + session, "dify-group-notify:" + session], "primary:" + session,
      Date.parse(row.event_at.replace(" ", "T") + (row.event_at.endsWith("Z") ? "" : "Z")), null);
    for (const extra of companions.all(row.device_code, session, row.position_id, row.interview_date, row.interview_time, row.phone)) {
      const person = { ...row, name: String(extra.name), phone: String(extra.phone) };
      booked.push(person);
      const key = APPLICANT_GROUP_PREFIX + extra.id;
      addTask(person, [key, key], "applicant:" + extra.id, Number(extra.admitted_at), extra.command_id ? String(extra.command_id) : null);
    }
  }
  return { booked, group: tasks.length, tasks: tasks.concat(missingPrivate) };
}

export function registerRecruitmentHomeRoutes(app: FastifyInstance, db: DatabaseSync) {
  app.get<{ Querystring: { device_code?: string } }>("/api/v1/agent/recruitment-home", {
    schema: { querystring: { type: "object", properties: { device_code: { type: "string", maxLength: 200 } } } },
  }, async (request, reply) => {
    const scope = getUserScope(db, request.auth!);
    const now = new Date();
    const date = new Date(now.getTime() + 28_800_000).toISOString().slice(0, 10);
    const through = new Date(Date.parse(date) + 13 * 86_400_000).toISOString().slice(0, 10);
    const enterprise = enterpriseContext.getStore();
    const bindings = enterprise ? new Set(enterprise.platform.prepare(
      "SELECT account_code FROM enterprise_account WHERE enterprise_id=?"
    ).all(enterprise.id).map(row => row.account_code)) : undefined;
    const accounts = db.prepare("SELECT device_name AS name, data_json->>'device_code' AS code FROM agent_devices WHERE status='enabled' ORDER BY device_name,id")
      .all().map(row => ({ code: String(row.code ?? ""), name: String(row.name ?? "") }))
      .filter(row => row.code && (!bindings || bindings.has(row.code)) && canAccessDevice(scope, row.code))
      .filter((row, index, all) => all.findIndex(item => item.code === row.code) === index);
    const requested = request.query.device_code;
    if (requested && !accounts.some(account => account.code === requested)) {
      return reply.code(403).send({ detail: "该企微账号不可访问" });
    }
    const selected = requested ? accounts.filter(account => account.code === requested) : accounts;
    const devices = new Set(selected.map(account => account.code));
    const positions = new Set(selected.flatMap(account => [devicePositionId(db, account.code, "agent"), devicePositionId(db, account.code, "dify")]));
    const records = archiveCandidates(db).filter(row => devices.has(row.device_code) || (!requested && scope.isAdmin && !row.device_code));
    const { booked, tasks, group } = registrationSummary(db, records, date, now.getTime());
    let pending = 0;
    let incomplete = 0;
    const replyLabels: Record<string, string> = {
      pending: "等待回复", failed: "回复发送失败", waiting: "等待恢复",
      generating: "AI 正在生成", sending: "回复发送中", held: "会话待核对",
      unknown: "回复结果待核对", paused: "本轮已暂停",
    };
    for (const account of selected) {
      const code = account.code;
      const queue = readReplyQueue(db, code, now.getTime());
      if (queue.stale || queue.truncated) incomplete++;
      if (!queue.stale) {
        for (const item of queue.items) {
          const chat = item.customer_id === null ? undefined : db.prepare(
            "SELECT takeover FROM agent_conversations WHERE device_code=? AND customer_id=? AND account_id=?"
          ).get(code, item.customer_id, queue.account_id);
          const label = chat?.takeover ? "人工已接手" : replyLabels[item.state];
          if (!label) continue;
          if (!chat?.takeover && item.state !== "paused") pending++;
          tasks.push({ id: code + ":" + item.conv_id, device_code: code, name: item.nickname, label,
            at: item.queued_at, customer_id: chat ? item.customer_id! : undefined,
            warning: ["held", "unknown", "failed"].includes(item.state) });
        }
      }
      const commands = db.prepare(`SELECT id, customer_id, kind, status, lease_until, created_at
        FROM bridge_commands WHERE device_code=? AND kind IN ('appointment_notice','appointment_location')
          AND status IN ('queued','claimed','failed','unknown')
          AND NOT EXISTS (SELECT 1 FROM bridge_commands newer WHERE newer.device_code=bridge_commands.device_code
            AND newer.kind=bridge_commands.kind AND newer.customer_id=bridge_commands.customer_id
            AND newer.created_at>bridge_commands.created_at AND newer.status='succeeded' AND newer.simulated=0
            AND newer.receipt_at IS NOT NULL AND newer.message_id<>'')
        ORDER BY created_at,id`).all(code);
      for (const cmd of commands) {
        const status = deliveryState(cmd, now.getTime());
        const chat = db.prepare("SELECT nickname FROM agent_conversations WHERE device_code=? AND customer_id=?")
          .get(code, cmd.customer_id);
        const title = cmd.kind === "appointment_location" ? "面试定位卡" : "面试通知";
        tasks.push({ id: String(cmd.id), device_code: code, name: String(chat?.nickname ?? ""),
          label: title + deliveryLabels[status], at: Number(cmd.created_at),
          customer_id: chat ? Number(cmd.customer_id) : undefined,
          warning: status === "unknown" || status === "failed" });
      }
      const openings = db.prepare(`SELECT log.id,log.kind,log.created_at,c.customer_id,c.nickname
        FROM opening_log log JOIN agent_conversations c ON c.device_code=log.device_code AND c.external_conversation_id=log.session_key
        JOIN bridge_devices b ON b.device_code=c.device_code AND b.account_id=c.account_id
        WHERE log.device_code=? AND log.status='failed' AND log.kind IN ('location','text')
          AND log.id=(SELECT MAX(recent.id) FROM opening_log recent WHERE recent.device_code=log.device_code
            AND recent.session_key=log.session_key AND recent.seq=log.seq AND recent.kind=log.kind)
          AND (SELECT COUNT(*) FROM agent_conversations matches WHERE matches.device_code=c.device_code
            AND matches.external_conversation_id=c.external_conversation_id)=1`).all(code);
      for (const log of openings) {
        tasks.push({ id: "opening:" + log.id, device_code: code, name: String(log.nickname),
          label: log.kind === "location" ? "开场定位卡待核对" : "招聘正文待核对",
          at: Date.parse(String(log.created_at).replace(" ", "T") + "Z"), customer_id: Number(log.customer_id), warning: true });
      }
    }
    for (const row of records) {
      if (row.interview_date < date || row.interview_state !== "incomplete" || !devices.has(row.device_code)) continue;
      tasks.push({ id: "info:" + row.session_key, device_code: row.device_code, name: row.name || row.nickname,
        label: "报名资料待补", at: Date.parse(row.event_at.replace(" ", "T") + (row.event_at.endsWith("Z") ? "" : "Z")),
        registration: row.session_key, warning: true });
    }
    const appointments = db.prepare("SELECT id,city_id,position_name,data_json FROM service_positions WHERE status='enabled'")
      .all().filter(row => (requested ? positions.has(Number(row.id)) : scope.isAdmin || positions.has(Number(row.id)))
        && canAccessCity(scope, Number(row.city_id)));
    const names = new Map(appointments.map(row => [Number(row.id), String(row.position_name)]));
    const slots = appointments.flatMap(row => activeInterviewExtraSlots(parseDeviceData(row.data_json), now.getTime())
      .filter(slot => slot.date <= through).map(slot => ({ ...slot, position_id: Number(row.id),
        position: String(row.position_name), extra: true, count: 0 })));
    const normal = new Map<string, typeof slots[number]>();
    for (const row of booked) {
      if (row.interview_date < date || row.interview_date > through) continue;
      const slot = slots.find(slot => slot.position_id === row.position_id && slot.date === row.interview_date
        && slot.point === row.interview_point && row.interview_time >= slot.start && row.interview_time <= slot.end);
      if (slot) { slot.count++; continue; }
      const key = JSON.stringify([row.position_id, row.interview_date, row.interview_time, row.interview_point]);
      const existing = normal.get(key);
      if (existing) { existing.count++; continue; }
      normal.set(key, { date: row.interview_date, start: row.interview_time, end: "", point: row.interview_point || row.interview_address,
        position_id: row.position_id, position: names.get(row.position_id) || row.factory_name || "未关联岗位",
        extra: false, count: 1 });
    }
    const trend = readStatusDashboard(db, { ...scope, isAdmin: false, deviceCodes: [...devices] }, now).recent_trend;
    return { date, updated_at: now.toISOString(), accounts, pending, group, incomplete,
      interviews_today: booked.filter(row => row.interview_date === date).length,
      new_today: trend.find(point => point.date === date)?.total ?? 0, trend,
      tasks: tasks.sort((a, b) => Number(Boolean(b.warning)) - Number(Boolean(a.warning)) || a.at - b.at).slice(0, 24),
      slots: [...slots, ...normal.values()].sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start)).slice(0, 16) };
  });
}