import type { DatabaseSync } from "node:sqlite";
import { pointToMinutes } from "./interview-time-guard.js";

export interface ArchiveNoticeInput {
  name: string;
  phone: string;
  positionId?: number;
  interviewDate: string;
  interviewTime: string;
}

/** "2026-11-24" → "11/24"；解析不了就原样返回。 */
export function monthDayOf(interviewDate: string): string {
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(String(interviewDate ?? "").trim());
  return match ? `${Number(match[2])}/${Number(match[3])}` : String(interviewDate ?? "").trim();
}

export function archiveNoticeCompany(db: DatabaseSync, positionId = 0): string {
  if (!Number.isFinite(positionId) || positionId <= 0) return "";
  const row = db.prepare(`SELECT f.factory_name
    FROM service_positions sp JOIN factories f ON f.id=sp.factory_id WHERE sp.id=?`).get(positionId);
  return String(row?.factory_name ?? "").trim();
}

export const DEFAULT_GROUP_TEMPLATE = "{姓名}{手机号}{公司}{面试日期} {面试时间}";
const LEGACY_GROUP_TEMPLATE = "【已约面试】{姓名} {面试日期} {面试时间} {面试地址}";

export function currentGroupTemplate(template: string): string {
  return template === LEGACY_GROUP_TEMPLATE ? DEFAULT_GROUP_TEMPLATE : template;
}

// Keep registration data on one line and prevent the sender from reading it as a media marker.
export function cleanGroupNoticeText(value: string): string {
  return value.replace(/\s+/g, " ").replace(/【(图片|视频):/g, "〔$1:").trim();
}

export function buildArchiveNoticeLine(db: DatabaseSync, input: ArchiveNoticeInput): string {
  const name = input.name.trim() || "（待补）";
  const company = archiveNoticeCompany(db, input.positionId);
  const rawTime = input.interviewTime.trim();
  const minutes = pointToMinutes(rawTime);
  const time = minutes === null || minutes >= 1440 ? rawTime
    : `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  const dateTime = [monthDayOf(input.interviewDate), time].filter(Boolean).join(" ");
  return cleanGroupNoticeText(name + input.phone.trim() + company + dateTime);
}

export function reformatQueuedRegistrationNotices(db: DatabaseSync): void {
  const rows = db.prepare(`SELECT c.id, a.name, a.phone, a.position_id, a.interview_date, a.interview_time,
      (SELECT json_extract(t.config_json,'$.groupTemplate') FROM appointment_dispatch t
        WHERE c.kind='group-notify' AND t.device_code=c.device_code AND t.archive_key=a.session_key
          AND t.notice_command_id IS NOT NULL ORDER BY t.created_at DESC LIMIT 1) AS template
    FROM bridge_commands c JOIN agent_archive a ON a.session_key=substr(c.idempotency_key,instr(c.idempotency_key,':')+1)
    WHERE c.status='queued' AND c.lease_token='' AND c.receipt_at IS NULL AND c.contact_id LIKE 'R:%' AND a.phone<>''
      AND (c.idempotency_key LIKE 'group-notify:%' OR
        (c.idempotency_key LIKE 'dify-group-notify:%' AND a.dify_device_code=c.device_code))`).all() as Array<{
    id: string; name: string; phone: string; position_id: number; interview_date: string; interview_time: string; template: string | null;
  }>;
  const update = db.prepare("UPDATE bridge_commands SET content=? WHERE id=?");
  for (const row of rows) {
    if (row.template && currentGroupTemplate(row.template) !== DEFAULT_GROUP_TEMPLATE) continue;
    update.run(buildArchiveNoticeLine(db, {
      name: row.name, phone: row.phone, positionId: row.position_id,
      interviewDate: row.interview_date, interviewTime: row.interview_time,
    }), row.id);
  }
}
