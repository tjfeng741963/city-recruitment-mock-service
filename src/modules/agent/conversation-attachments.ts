import type { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { parseOpeningLocation, type OpeningLocation } from "../../shared/opening-location.js";
import { deviceFactoryIds, devicePositionId } from "../../shared/device-factories.js";
import { difyMediaName, mediaAbsolutePath } from "../../shared/media-assets.js";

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
