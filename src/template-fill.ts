import type { DatabaseSync } from "node:sqlite";
import { normalizeFaqUtterance } from "./modules/agent/faq-media.js";

export type LocalAsset = { name: string; reference: string; sha256: string; kind: string; save: () => void };

function templateTarget(db: DatabaseSync, position: number) {
  // An intentionally disabled row also belongs to the operator.
  const counts = db.prepare(`SELECT
    (SELECT count(*) FROM position_opening WHERE position_id=:id) AS opening,
    EXISTS(SELECT 1 FROM agent_flow WHERE position_id=:id) AS flow,
    EXISTS(SELECT 1 FROM agent_persona WHERE position_id=:id) AS persona,
    EXISTS(SELECT 1 FROM recontact_opening_rules WHERE position_id=:id) AS reminder,
    EXISTS(SELECT 1 FROM agent_devices WHERE CAST(data_json->>'position_id' AS INTEGER)=:id
      OR CAST(data_json->>'agent_position_id' AS INTEGER)=:id) AS bound`).get({ ":id": position })!;
  const installation = db.prepare("SELECT * FROM template_installation WHERE position_id=?").get(position);
  const rules = db.prepare("SELECT stage FROM recontact_rules WHERE position_id=?").all(position);
  const manual = db.prepare("SELECT name FROM recontact_templates WHERE position_id=?").all(position);
  const faqs = db.prepare("SELECT question FROM kb_faq WHERE scope_position_id=? AND scope_level='position'").all(position);
  const used = Boolean(installation || Object.values(counts).some(Boolean) || rules.length || manual.length || faqs.length);
  return {
    used, installation, opening: Number(counts.opening), bound: Boolean(counts.bound),
    flow: Boolean(counts.flow), persona: Boolean(counts.persona), reminder: Boolean(counts.reminder),
    stages: new Set(rules.map(row => String(row.stage))),
    manual: new Set(manual.map(row => String(row.name).normalize("NFKC").trim())),
    questions: new Set(faqs.map(row => normalizeFaqUtterance(String(row.question)))),
  };
}

export function createFill(db: DatabaseSync, position: number, template: number, load: (key: string) => LocalAsset) {
  const target = templateTarget(db, position);
  const kept: string[] = [];
  const added: string[] = [];
  const skipped: string[] = [];
  const files = new Map<string, LocalAsset>();
  const links = db.prepare("SELECT item_key FROM template_item_link WHERE position_id=? AND template_id=?").all(position, template);
  const linked = new Set(links.map(row => String(row.item_key)));
  const insertLink = db.prepare("INSERT INTO template_item_link(position_id,template_id,item_key,faq_id,manual_id) VALUES (?,?,?,?,?)");
  if (target.bound) kept.push("企微账号、报名群及账号通知格式");
  if (target.opening) kept.push(`开场 ${target.opening} 条`);

  // Each unit owns its dependent assets. A rejected unit must leave neither
  // half a graph nor file references that point at rolled-back rows.
  let staged = new Map<string, LocalAsset>();
  function asset(key: string) {
    const existing = files.get(key) ?? staged.get(key);
    if (existing) return existing;
    const file = load(key);
    staged.set(key, file);
    return file;
  }
  function add(label: string, exists: unknown, write: () => void | false) {
    if (exists) {
      kept.push(label);
      return;
    }
    staged = new Map();
    db.exec("SAVEPOINT template_part");
    try {
      if (write() === false) {
        db.exec("ROLLBACK TO template_part");
        kept.push(label);
      } else {
        for (const [key, file] of staged) files.set(key, file);
        added.push(label);
      }
      db.exec("RELEASE template_part");
    } catch (error) {
      db.exec("ROLLBACK TO template_part");
      db.exec("RELEASE template_part");
      if (!target.used || !(error instanceof Error) || "code" in error || error instanceof TypeError || error instanceof ReferenceError) throw error;
      skipped.push(label + " · " + error.message);
    }
  }
  function record(key: string, id: number | bigint) {
    const faq = key.startsWith("faq:");
    insertLink.run(position, template, key, faq ? id : null, faq ? null : id);
  }
  return { target, kept, added, skipped, add, asset, files, linked, record };
}

export type Fill = ReturnType<typeof createFill>;
