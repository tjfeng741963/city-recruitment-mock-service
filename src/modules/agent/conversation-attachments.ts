import type { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { parseOpeningLocation, type OpeningLocation } from "../../shared/opening-location.js";
import { deviceFactoryIds, devicePositionId } from "../../shared/device-factories.js";
import { difyMediaName, mediaAbsolutePath } from "../../shared/media-assets.js";
import { isDirectRecipient } from "../messaging/recipient-binding.js";

export const MANUAL_ATTACHMENT_ABANDONED = "素材已过期、账号已切换或前一条文字未确认发送";
export const MANUAL_ATTACHMENT_NOT_DISPATCHED = "发送前会话已变化，素材未发送";

export type AttachmentChoice = { kind: "location" | "image"; id: number };
type Attachment = AttachmentChoice & { name: string; address?: string; position_name?: string } & (
  { kind: "location"; location: OpeningLocation } | { kind: "image"; media: string }
);

export function conversationAttachments(db: DatabaseSync, device: string): Attachment[] {
  const primary = devicePositionId(db, device);
  const factories = deviceFactoryIds(db, device);
  const provider = db.prepare("SELECT json_extract(data_json,'$.reply_provider') AS provider FROM agent_devices WHERE json_extract(data_json,'$.device_code')=?").get(device)?.provider;
  const positions = [primary].filter(Boolean);
  if (provider === "dify" && factories.length) {
    positions.push(...db.prepare(`SELECT id FROM service_positions WHERE status='enabled' AND factory_id IN (${factories.map(() => "?").join(",")})`)
      .all(...factories).map(row => Number(row.id)));
  }
  const ids = [...new Set(positions)];
  const locations = ids.length ? db.prepare(`SELECT o.id,o.content,p.position_name FROM position_opening o
    JOIN service_positions p ON p.id=o.position_id WHERE p.status='enabled' AND o.kind='location' AND o.status='enabled'
    AND o.position_id IN (${ids.map(() => "?").join(",")}) ORDER BY p.position_name,o.seq,o.id`).all(...ids).flatMap((row): Attachment[] => {
      const card = parseOpeningLocation(row.content);
      if (!card?.name || !card.address || !(card.lat >= 17 && card.lat <= 55 && card.lng >= 72 && card.lng <= 136)) return [];
      return [{ id: Number(row.id), kind: "location", name: card.name, address: card.address, location: card, position_name: String(row.position_name) }];
    }) : [];
  const imagePools = [0, ...ids];
  const images = db.prepare(`SELECT m.id,m.name,m.storage_path,m.sha256,p.position_name FROM media_assets m
    LEFT JOIN service_positions p ON p.id=m.position_id WHERE m.status='enabled' AND m.kind='image'
    AND m.position_id IN (${imagePools.map(() => "?").join(",")}) ORDER BY m.name,m.id`).all(...imagePools).flatMap((row): Attachment[] => {
      const storage_path = String(row.storage_path);
      const id = Number(row.id);
      const media = difyMediaName({ id, storage_path, sha256: String(row.sha256), kind: "image" });
      const file = mediaAbsolutePath(storage_path);
      if (!media || !file || !existsSync(file)) return [];
      return [{ id, kind: "image", name: String(row.name), media, position_name: String(row.position_name ?? "通用") }];
    });
  return [...locations, ...images];
}

export function manualAttachmentCurrent(db: DatabaseSync, code: string, id: string): boolean {
  const row = db.prepare(`SELECT c.attachment_json,c.contact_id,c.content,d.account_id
    FROM bridge_commands c JOIN bridge_devices d ON d.device_code=c.device_code
    JOIN bridge_contacts b ON b.device_code=c.device_code AND b.customer_id=c.customer_id AND b.contact_id=c.contact_id
    JOIN agent_conversations chat ON chat.device_code=c.device_code AND chat.customer_id=c.customer_id
      AND chat.external_conversation_id=c.contact_id
    WHERE c.id=? AND c.device_code=? AND c.message_id='' AND c.simulated=0
    AND (c.after_command_id IS NULL OR EXISTS (
      SELECT 1 FROM bridge_commands p WHERE p.id=c.after_command_id AND p.device_code=c.device_code
      AND p.customer_id=c.customer_id AND p.contact_id=c.contact_id
      AND p.status='succeeded' AND p.simulated=0 AND substr(p.message_id,1,length(c.contact_id)+1)=c.contact_id||':'
      AND length(p.message_id)>length(c.contact_id)+1))`).get(id, code);
  if (!row || !isDirectRecipient(String(row.account_id ?? ""), String(row.contact_id ?? ""))) return false;
  try {
    const attachment = JSON.parse(String(row.attachment_json ?? ""));
    if (attachment?.account_id !== row.account_id) return false;
    if (attachment.kind === "text") return Boolean(String(row.content ?? "").trim());
    const current = conversationAttachments(db, code).find(asset => asset.id === attachment.id && asset.kind === attachment.kind);
    if (current?.kind === "image") return current.media === attachment.media;
    if (current?.kind === "location") {
      const point = attachment.location;
      return Boolean(point && current.location.name === point.name && current.location.address === point.address
        && current.location.lat === point.lat && current.location.lng === point.lng);
    }
    return false;
  } catch {
    return false;
  }
}
