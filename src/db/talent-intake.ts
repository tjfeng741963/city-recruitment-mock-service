import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

// Installed by migration 101. Use the same projection for upgrades and live writes.
// Watching only the registration fields keeps ordinary message and heartbeat updates out.
const sources = {
  agent_archive: ["session_key", "position_id", "name", "phone", "interview_date", "talent_device_code"],
  agent_multi_applicant_drafts: ["people_json", "accepted_date"],
  agent_multi_applicants: ["name", "phone", "position_id", "interview_date"],
  dify_recruitment_state: ["draft_json", "position_id", "talent_device_code"],
  agent_conversations: ["profile_json", "name", "phone", "factory_name", "interview_date"],
  candidate_events: ["name", "phone", "factory_name", "interview_date"],
};

function collect(where: string) {
  return `INSERT INTO talent_registrations(source_key,device_code,name,phone,factory,interview_date,collected_at)
    SELECT source_key,device_code,name,phone,factory,interview_date,collected_at FROM talent_ready WHERE ${where}
    ON CONFLICT(source_key,factory,interview_date) DO UPDATE SET
      device_code=excluded.device_code, name=excluded.name, phone=excluded.phone;`;
}

// Old Dify drafts only kept the conversation digest. Match the exact private
// conversation key used by generateDifyReply, never a nickname or a phone.
function linkLegacyDrafts(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM dify_recruitment_state WHERE draft_json<>'{}' LIMIT 1").get()) return;
  const link = db.prepare("UPDATE dify_recruitment_state SET talent_device_code=? WHERE identity=?");
  const conversations = db.prepare(`SELECT DISTINCT device_code,account_id,external_conversation_id
    FROM agent_conversations WHERE external_conversation_id LIKE 'S:%' AND device_code<>''`);
  for (const row of conversations.iterate()) {
    const identity = JSON.stringify([row.device_code, row.account_id, row.external_conversation_id]);
    link.run(row.device_code, createHash("sha256").update(identity).digest("hex"));
  }
}

export function installTalentIntake(db: DatabaseSync) {
  linkLegacyDrafts(db);
  db.exec(`
    CREATE TRIGGER talent_complete_date AFTER INSERT ON talent_registrations
    WHEN NEW.interview_date<>''
    BEGIN
      DELETE FROM talent_registrations WHERE source_key=NEW.source_key AND factory=NEW.factory AND interview_date='';
    END;
    ${collect("1")}
  `);
  for (const [table, columns] of Object.entries(sources)) {
    const statement = collect(`kind='${table}' AND source_row=NEW.rowid`);
    const changed = columns.map(column => `OLD.${column} IS NOT NEW.${column}`).join(" OR ");
    db.exec(`
      CREATE TRIGGER talent_${table}_insert AFTER INSERT ON ${table}
      BEGIN
        ${statement}
      END;
      CREATE TRIGGER talent_${table}_update AFTER UPDATE OF ${columns.join(",")} ON ${table}
      WHEN ${changed}
      BEGIN
        ${statement}
      END;
    `);
  }
  // A manager may finish linking the job after the applicant supplied their details.
  const missing = "NOT EXISTS (SELECT 1 FROM talent_registrations r WHERE r.source_key=talent_ready.source_key)";
  db.exec(`CREATE TRIGGER talent_position_completed AFTER UPDATE OF factory_id,data_json ON service_positions
    WHEN OLD.factory_id IS NOT NEW.factory_id OR OLD.data_json IS NOT NEW.data_json
    BEGIN
      ${collect("position_id=NEW.id AND " + missing)}
    END;
    CREATE TRIGGER talent_factory_completed AFTER UPDATE OF factory_name ON factories
    WHEN OLD.factory_name IS NOT NEW.factory_name
    BEGIN
      ${collect("position_id IN (SELECT id FROM service_positions WHERE factory_id=NEW.id) AND " + missing)}
    END;`);
}
