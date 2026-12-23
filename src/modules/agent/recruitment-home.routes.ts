import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { canAccessCity, canAccessDevice, getUserScope } from "../../auth/user-scopes.js";
import { enterpriseContext } from "../../enterprise-context.js";
import { devicePositionId, parseDeviceData } from "../../shared/device-factories.js";
import { activeInterviewExtraSlots } from "../../shared/interview-extra-slots.js";
import { archiveCandidates } from "./archive-candidates.js";
import { readReplyQueue } from "./client-reply-queue.js";
import { readStatusDashboard } from "./status-dashboard.js";

type Task = {
  id: string; device_code: string; name: string; label: string; at: number;
  customer_id?: number; registration?: string; warning?: boolean;
};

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
    const recordsBySession = new Map(records.map(row => [row.session_key, row]));
    const booked = records.filter(row => row.interview_state === "confirmed" && row.status !== "disqualified");
    const tasks: Task[] = [];
    let pending = 0;
    let group = 0;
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
      const commands = db.prepare(`SELECT id, customer_id, idempotency_key, kind, status, lease_until, created_at
        FROM bridge_commands WHERE device_code=? AND kind IN ('group-notify','appointment_notice','appointment_location')
          AND status IN ('queued','claimed','failed','unknown')
          AND NOT EXISTS (SELECT 1 FROM bridge_commands newer WHERE newer.device_code=bridge_commands.device_code
            AND newer.kind=bridge_commands.kind AND newer.customer_id=bridge_commands.customer_id
            AND bridge_commands.kind<>'group-notify' AND newer.created_at>bridge_commands.created_at AND newer.status='succeeded')
        ORDER BY created_at,id`).all(code);
      for (const cmd of commands) {
        const status = cmd.status === "claimed" && Number(cmd.lease_until) <= now.getTime() ? "unknown" : String(cmd.status);
        const suffix = ({ queued: "待发送", claimed: "发送中", failed: "发送失败", unknown: "结果待核对" } as Record<string, string>)[status];
        const isGroup = cmd.kind === "group-notify";
        const key = String(cmd.idempotency_key);
        const match = /^(?:dify-)?group-notify:(.+)$/.exec(key)?.[1];
        const direct = match ? recordsBySession.get(match) : undefined;
        const variants = !direct && match ? records.filter(row => row.device_code === code && match.startsWith(row.session_key + ":")) : [];
        const registration = direct?.device_code === code ? direct : variants.length === 1 ? variants[0] : undefined;
        const additional = isGroup ? db.prepare(`SELECT p.name,p.session_key
          FROM agent_multi_applicants p JOIN bridge_devices b ON b.device_code=p.device_code AND b.account_id=p.account_id
          WHERE p.device_code=? AND p.command_id=?`).get(code, cmd.id) : undefined;
        const parent = additional && recordsBySession.get(String(additional.session_key));
        const groupRecord = registration ?? (parent?.device_code === code ? parent : undefined);
        const chat = isGroup ? undefined : db.prepare(
          "SELECT nickname FROM agent_conversations WHERE device_code=? AND customer_id=?"
        ).get(code, cmd.customer_id);
        if (isGroup) group++;
        const title = isGroup ? "报名群名单" : cmd.kind === "appointment_location" ? "面试定位卡" : "面试通知";
        tasks.push({ id: String(cmd.id), device_code: code, name: String(additional?.name ?? registration?.name ?? chat?.nickname ?? ""),
          label: title + suffix, at: Number(cmd.created_at),
          customer_id: chat ? Number(cmd.customer_id) : undefined, registration: groupRecord?.session_key,
          warning: status === "unknown" || status === "failed" });
      }
      const unqueued = db.prepare(`SELECT p.id,p.name,p.session_key,p.admitted_at FROM agent_multi_applicants p
        JOIN bridge_devices b ON b.device_code=p.device_code AND b.account_id=p.account_id
        JOIN agent_archive a ON a.session_key=p.session_key AND a.position_id=p.position_id
          AND a.interview_confirmed=1 AND a.interview_date=p.interview_date AND a.interview_time=p.interview_time
        WHERE p.device_code=? AND p.command_id IS NULL AND p.interview_date>=?`).all(code,date);
      for (const applicant of unqueued) {
        if (recordsBySession.get(String(applicant.session_key))?.device_code !== code) continue;
        group++;
        tasks.push({ id: "applicant:" + applicant.id, device_code: code, name: String(applicant.name),
          label: "报名群名单未入队", at: Number(applicant.admitted_at), registration: String(applicant.session_key), warning: true });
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