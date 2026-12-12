import type { DatabaseSync } from "node:sqlite";
import {
  DIFY_GROUP_NOTIFICATION_PREFIX, deviceInviteGroupBinding, ensureGroupConversation, resolveDeviceInviteGroup,
} from "../../shared/invite-group.js";
import { DeviceBridgeStore } from "../messaging/device-bridge.js";
import { appointmentSettings, queueAppointmentDispatch } from "../agent/appointment-dispatch.js";
import { buildArchiveNoticeLine, groupNoticeAlreadyQueued, markGroupNoticeQueued } from "../agent/archive-notify.js";

const notificationKey = (archiveKey: string) => DIFY_GROUP_NOTIFICATION_PREFIX + archiveKey;

export function difyGroupNotificationState(db: DatabaseSync, deviceCode: string, archiveKey: string, binding: string) {
  const command = db.prepare(`SELECT c.status, c.simulated, c.lease_until, COALESCE(NULLIF(b.nickname,''),c.contact_id) AS target
    FROM bridge_commands c LEFT JOIN bridge_contacts b ON b.device_code=c.device_code AND b.contact_id=c.contact_id
    WHERE c.device_code=? AND c.idempotency_key=?`).get(deviceCode, notificationKey(archiveKey)) as
    { status: string; simulated: number; lease_until: number; target: string } | undefined;
  if (command) {
    let status = command.status;
    if (status === "succeeded") status = command.simulated ? "unknown" : "sent";
    else if (status === "claimed" && command.lease_until <= Date.now()) status = "unknown";
    return { status, target: command.target };
  }
  const pending = db.prepare("SELECT dify_notify_binding FROM agent_archive WHERE session_key=?").get(archiveKey) as
    { dify_notify_binding: string } | undefined;
  const target = pending?.dify_notify_binding || binding.trim();
  if (!target) return { status: "no-group", target };
  const group = target === binding.trim() && resolveDeviceInviteGroup(db, deviceCode, target);
  return { status: group ? "pending" : "group-unavailable", target: group ? group.name : target };
}

export function queueDifyGroupNotification(db: DatabaseSync, deviceCode: string, archiveKey: string) {
  if (queueAppointmentDispatch(db, deviceCode, archiveKey)) return;
  const idempotencyKey = notificationKey(archiveKey);
  if (db.prepare("SELECT 1 FROM bridge_commands WHERE device_code=? AND idempotency_key=?").get(deviceCode, idempotencyKey)) return;

  const binding = deviceInviteGroupBinding(db, deviceCode);
  if (!binding) return;

  const archive = db.prepare(`SELECT name, phone, position_id, interview_date, interview_time, interview_address, dify_notify_binding
    FROM agent_archive WHERE session_key=? AND dify_device_code=? AND interview_confirmed=1`)
    .get(archiveKey, deviceCode) as (Registration & { dify_notify_binding: string }) | undefined;
  if (!archive || (archive.dify_notify_binding && archive.dify_notify_binding !== binding)) return;
  if (groupNoticeAlreadyQueued(db, deviceCode, archiveKey, archive.interview_date)) return;
  const content = registrationNotice(db, archive);
  if (!content) return;
  const group = resolveDeviceInviteGroup(db, deviceCode, binding);
  if (group) {
    enqueueDifyNotice(db, deviceCode, archiveKey, archive.interview_date, content, group);
  } else {
    db.prepare("UPDATE agent_archive SET dify_notify_binding=?,dify_notify_content=? WHERE session_key=?")
      .run(binding, content, archiveKey);
  }
}

type Registration = {
  name: string; phone: string; position_id: number;
  interview_date: string; interview_time: string; interview_address: string;
};

function registrationNotice(db: DatabaseSync, row: Registration): string {
  if (!row.name.trim() || !/^1[3-9]\d{9}$/.test(row.phone.trim()) || !row.interview_date) return "";
  return buildArchiveNoticeLine(db, {
    name: row.name, phone: row.phone, positionId: row.position_id,
    interviewDate: row.interview_date, interviewTime: row.interview_time,
    interviewAddress: row.interview_address,
  });
}

function enqueueDifyNotice(db: DatabaseSync, deviceCode: string, archiveKey: string, interviewDate: string, content: string, group: {
  conv_id: string; name: string;
}) {
  const customerId = ensureGroupConversation(db, deviceCode, group.conv_id, group.name);
  new DeviceBridgeStore(db).enqueue({
    deviceCode, customerId, content, idempotencyKey: notificationKey(archiveKey),
  }, { queueWhileOffline: true });
  markGroupNoticeQueued(db, deviceCode, archiveKey, interviewDate, content);
  db.prepare("UPDATE agent_archive SET dify_notify_content='' WHERE session_key=? AND dify_notify_content<>''").run(archiveKey);
}

export function queuePendingDifyGroupNotifications(db: DatabaseSync, deviceCode: string, accountId: string) {
  if (appointmentSettings(db, deviceCode).enabled) return;
  if (!accountId) return;
  const binding = deviceInviteGroupBinding(db, deviceCode);
  if (!binding) return;
  const readPending = db.prepare(`SELECT session_key, name, phone, position_id, interview_date, interview_time, interview_address FROM agent_archive
    WHERE dify_device_code=? AND dify_account_id=? AND dify_notify_binding=? AND interview_confirmed=1
      AND dify_notify_content<>'' AND trim(name)<>'' AND interview_date<>''
      AND length(trim(phone))=11 AND trim(phone) GLOB '1[3-9]*' AND trim(phone) NOT GLOB '*[^0-9]*'
    ORDER BY updated_at,session_key LIMIT 25`);
  if (!readPending.get(deviceCode, accountId, binding)) return;
  const group = resolveDeviceInviteGroup(db, deviceCode, binding);
  if (!group) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    const pending = readPending.all(deviceCode, accountId, binding) as (Registration & { session_key: string })[];
    for (const row of pending) {
      if (groupNoticeAlreadyQueued(db, deviceCode, row.session_key, row.interview_date)) continue;
      const content = registrationNotice(db, row);
      if (content) enqueueDifyNotice(db, deviceCode, row.session_key, row.interview_date, content, group);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
