import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { appointmentTime } from '../agent/appointment-consent.js';
import { renderTemplate, validNoticeTemplate } from '../agent/appointment-dispatch.js';

export const DEFAULT_REMINDER_TEMPLATE = '{姓名}你好，提醒你明天{面试时间}参加面试，地点是{面试地址}。请带好身份证，按时到达。';

export function interviewReminderRule(db: DatabaseSync, position: number) {
  const row = db.prepare('SELECT enabled,send_minute,template FROM interview_reminder_rules WHERE position_id=?').get(position);
  return {
    enabled: row?.enabled === 1,
    send_minute: Number(row?.send_minute ?? 1080),
    template: String(row?.template ?? DEFAULT_REMINDER_TEMPLATE),
  };
}

export function interviewReminderBooking(db: DatabaseSync, code: string, account: string, contact: string, position: number, now: number) {
  const rows = db.prepare(`SELECT session_key,name,phone,city,interview_date,interview_time,interview_point,interview_address
    FROM agent_archive WHERE position_id=? AND interview_confirmed=1 AND arrival_status='' AND
      ((dify_device_code=? AND dify_account_id=? AND dify_external_session=?) OR (dify_device_code='' AND session_key=?))`)
    .all(position, code, account, contact, contact);
  if (rows.length !== 1) return;
  const row = rows[0];
  const date = String(row.interview_date);
  const time = String(row.interview_time);
  const interview = appointmentTime(date, time);
  const rule = interviewReminderRule(db, position);
  if (!rule.enabled || !validNoticeTemplate(rule.template) || !row.name
      || !/^1\d{10}$/.test(String(row.phone)) || !(interview > now)) return;
  // Only the day before is eligible. Reconnection on interview day cannot send yesterday's reminder.
  const dayStart = appointmentTime(date, '00:00') - 86_400_000;
  const due = dayStart + rule.send_minute * 60_000;
  const expiry = dayStart + 21 * 3_600_000;
  const key = createHash('sha256').update(JSON.stringify([
    row.session_key, date, time, row.interview_point, row.interview_address,
  ])).digest('hex');
  const text = renderTemplate(rule.template, {
    姓名: String(row.name), 手机号: String(row.phone), 城市: String(row.city),
    面试日期: date, 面试时间: time,
    面试地址: String(row.interview_address || '请查看此前发送的面试定位卡'),
  });
  if ([...text].length > 500 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(text.replace(/\r?\n/g, ''))) return;
  return { key, text, due, expiry };
}
