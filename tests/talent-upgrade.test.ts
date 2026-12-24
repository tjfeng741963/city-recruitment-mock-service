import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { migrateDatabase } from "../src/db/migrate.js";

it("upgrades legacy registrations once, including paired companions and attributable drafts", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY)");
    for (const file of readdirSync("src/db/migrations").sort()) {
      const version = Number(file.split("_")[0]);
      if (!file.endsWith(".sql") || !(version < 101)) continue;
      db.exec(readFileSync("src/db/migrations/" + file, "utf8"));
      db.prepare("INSERT INTO schema_migrations(version) VALUES (?)").run(version);
    }
    db.exec(`INSERT INTO service_positions(id,position_name,data_json) VALUES (7001,'普工','{"factory_name":"甲厂"}');
      INSERT INTO agent_conversations(device_code,account_id,customer_id,external_conversation_id,profile_json)
        VALUES ('pc','11',1,'S:11_22','{}'),('pc','11',2,'S:11_33','{"name":"同名","phone":"13800000002","factory_name":"乙厂"}');
      INSERT INTO agent_archive(session_key,position_id,name,phone) VALUES
        ('S:11_22',7001,'同名','13800000001'),('manual:pc:manual:1',7001,'人工','13800000003'),
        ('S:11_99',7001,'未关联','13800000004'),('S:11_88',7001,'无效','123');
      INSERT INTO agent_multi_applicant_drafts(device_code,account_id,session_key,position_id,people_json,last_turn_id,updated_at)
        VALUES ('pc','11','S:11_22',7001,'[{"name":"同行","phone":"13800000005"},"bad",null]','1',1767225600000),
          ('pc','11','S:11_33',7001,'{broken','2',1767225600000);`);
    const identity = createHash("sha256").update(JSON.stringify(["pc","11","S:11_22"])).digest("hex");
    db.prepare(`INSERT INTO dify_recruitment_state(identity,position_id,draft_json)
      VALUES (?,7001,'{"name":"草稿","phone":"13800000006"}'),('preview',7001,'{"name":"模拟","phone":"13800000007"}')`).run(identity);
    migrateDatabase(db);
    migrateDatabase(db);
    const rows = db.prepare("SELECT name,device_code,factory,collected_at FROM talent_registrations ORDER BY phone").all();
    expect(rows).toMatchObject([
      {name:"同名",device_code:"pc",factory:"甲厂"}, {name:"同名",device_code:"pc",factory:"乙厂"},
      {name:"人工",device_code:"pc"}, {name:"未关联",device_code:""},
      {name:"同行",device_code:"pc",collected_at:"2026-01-01 00:00:00"}, {name:"草稿",device_code:"pc"},
    ]);
    db.exec(`UPDATE agent_archive SET interview_date='2027-01-02' WHERE session_key='S:11_22';
      UPDATE agent_archive SET interview_date='2027-01-03' WHERE session_key='S:11_22';
      UPDATE agent_archive SET interview_date='2027-01-03' WHERE session_key='S:11_22';
      UPDATE dify_recruitment_state SET draft_json='broken';
      UPDATE agent_conversations SET profile_json='broken';`);
    expect(db.prepare("SELECT interview_date FROM talent_registrations WHERE phone='13800000001' ORDER BY 1").all())
      .toEqual([{interview_date:"2027-01-02"},{interview_date:"2027-01-03"}]);
  } finally {
    db.close();
  }
});
