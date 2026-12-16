import type { DatabaseSync } from "node:sqlite";
import { validFlowCoordinates } from "../../shared/flow-location.js";
import { devicePositionId } from "../../shared/device-factories.js";
import { parseOpeningLocation } from "../../shared/opening-location.js";
import { openingVersion } from "../../shared/opening-version.js";
import { deviceReplyProvider } from "../dify/dify-reply.js";

type OpeningRule = {
  position_id: number; device_code: string; account_id: string; opening_version: string;
  enabled_at: number; wait_minutes: number; message: string;
};

export function openingRecontactConfig(db: DatabaseSync, positionId: number) {
  const rule = db.prepare("SELECT * FROM recontact_opening_rules WHERE position_id=?").get(positionId) as OpeningRule | undefined;
  const rows = db.prepare(`SELECT seq,kind,content,media_name,delay_ms FROM position_opening
    WHERE position_id=? AND status='enabled' ORDER BY seq,id`).all(positionId);
  const version = openingVersion(positionId, rows);
  const text = rows[0], card = rows[1];
  const location = card?.kind === "location" ? parseOpeningLocation(card.content) : null;
  const eligible = rows.length === 2 && text?.kind === "text" && Boolean(String(text.content).trim())
    && location && Boolean(location.address || location.name) && validFlowCoordinates(location.lng,location.lat)
    && Number(text.seq) < Number(card.seq)
    && Boolean(db.prepare("SELECT 1 FROM service_positions WHERE id=? AND status='enabled'").get(positionId))
    && !db.prepare("SELECT 1 FROM agent_flow WHERE position_id=? AND status='enabled'").get(positionId);
  return { rule, version, eligible:Boolean(eligible), text: String(text?.content ?? ""), cardSeq: Number(card?.seq ?? 0) };
}

export function liveOpeningRecontact(db: DatabaseSync, positionId: number, device: string) {
  const config = openingRecontactConfig(db, positionId);
  const rule = config.rule;
  if (!rule || !config.eligible || rule.device_code !== device || config.version !== rule.opening_version
    || devicePositionId(db, device) !== positionId || deviceReplyProvider(db, device) !== "agent") return;
  const ready = db.prepare(`SELECT b.account_id FROM bridge_devices b JOIN recontact_devices r
    ON r.device_code=b.device_code AND r.account_id=b.account_id WHERE b.device_code=? AND r.account_id=?`)
    .get(device, rule.account_id);
  if (ready) return { ...rule, cardSeq: config.cardSeq, openingText: config.text };
}
