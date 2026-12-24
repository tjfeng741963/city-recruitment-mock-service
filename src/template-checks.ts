import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { parseDeviceData, resolveDevicePosition } from "./shared/device-factories.js";
import { resolveDeviceInviteGroup } from "./shared/invite-group.js";
import { interviewLocation } from "./shared/interview-location.js";
import { mediaAbsolutePath } from "./shared/media-assets.js";
import { normalizePositionFacts } from "./shared/position-facts.js";

export type Check = { key: string; ok: boolean; detail: string };
export function readAsset(source: string | null, asset: { sha256: string }) {
  if (!source || !existsSync(source))
    throw Object.assign(new Error("公共素材已变更，请重新选择模板"), { statusCode: 409 });
  const bytes = readFileSync(source);
  if (createHash("sha256").update(bytes).digest("hex") !== asset.sha256) {
    throw Object.assign(new Error("公共素材校验失败"), { statusCode: 409 });
  }
  return bytes;
}

export function recruitmentChecks(db: DatabaseSync, position: number, device?: string, pending?: Record<string, unknown>): Check[] {
  const row = db.prepare("SELECT data_json FROM service_positions WHERE id=? AND status='enabled'").get(position);
  const data = normalizePositionFacts(parseDeviceData(row?.data_json));
  const points = data.interview_points;
  const location = Array.isArray(points) && points.length === 1 && interviewLocation(points[0]);
  const wage = Boolean(String(data.wage_text ?? "").trim());
  const devices = pending ? [pending] : db.prepare("SELECT data_json FROM agent_devices WHERE status='enabled'").all()
    .map(row => parseDeviceData(row.data_json));
  const accounts = devices
    .filter(account => account.reply_provider !== "dify" && account.device_code && (!device || account.device_code === device)
      && resolveDevicePosition(db, account, "agent") === position);
  const bound = accounts.length > 0 && accounts.every(account =>
    db.prepare("SELECT 1 FROM bridge_devices WHERE device_code=? AND trim(account_id)<>''").get(String(account.device_code)));
  const groups = bound && accounts.every(account => {
    const group = String(account.group_chat ?? "");
    return group.startsWith("R:") && resolveDeviceInviteGroup(db, String(account.device_code), group);
  });
  return [
    { key: "wage", ok: wage, detail: wage ? "已填写工资" : "请填写岗位工资" },
    { key: "location", ok: Boolean(location), detail: location ? "面试点地址和坐标完整" : "请配置一个带详细地址和有效坐标的面试点" },
    { key: "wecom", ok: bound, detail: bound ? "已关联企微账号" : "请绑定岗位并登录企微账号" },
    { key: "group", ok: groups, detail: groups ? "已核对报名群" : "请为对应企微账号选择已同步的报名群" },
  ];
}

export function activationIssues(db: DatabaseSync, position: number, device?: string, pending?: Record<string, unknown>) {
  if (!position) return [];
  const install = db.prepare("SELECT asset_manifest FROM template_installation WHERE position_id=?").get(position);
  if (!install?.asset_manifest) return [];
  const checks = recruitmentChecks(db, position, device, pending);
  const files = JSON.parse(String(install.asset_manifest)) as {name: string; kind: string; sha256: string}[];
  for (const file of files) {
    const row = db.prepare("SELECT storage_path FROM media_assets WHERE name=? AND kind=? AND position_id=? AND status='enabled' AND sha256=?")
      .get(file.name, file.kind, position, file.sha256);
    try {
      readAsset(row ? mediaAbsolutePath(String(row.storage_path)) : null, file);
    } catch {
      checks.push({ key: "media", ok: false, detail: "请恢复已授权素材或检查文件内容 " + file.name });
    }
  }
  return checks.filter(check => !check.ok);
}
