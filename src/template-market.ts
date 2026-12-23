import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { rolePreHandler } from "./auth/rbac.js";
import type { EnterpriseContext } from "./enterprise-context.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { normalizePositionFacts } from "./shared/position-facts.js";
import { mediaAbsolutePath, mediaDir } from "./shared/media-assets.js";
import { enterpriseContext } from "./enterprise-context.js";
import { validGroupTemplate, validNoticeTemplate } from "./modules/agent/appointment-dispatch.js";
import { sharedOpeningParts, validateSharedOpening } from "./modules/agent/shared-opening.js";
import { interviewLocation } from "./shared/interview-location.js";

type Asset = { name: string; kind: string; sha256: string };
type Draft = {
  notice: string;
  group_format: string;
  media?: Asset;
  persona: string;
  opening: string;
  followup: string;
  question: string;
  answer: string;
};
type Published = { id: number; name: string; version: number; content: string; published: number };
type Body = Record<string, unknown>;
const admin = { preHandler: rolePreHandler("admin") };
const base = "/api/v1/templates";

// A public template is deliberately authored separately from private job and conversation records.
function publicText(value: unknown) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > 2000 ||
    /(?:1[3-9]\d{9}|https?:\/\/|【(?:图片|视频):|sk-[a-z0-9]{8})/i.test(value)
  )
    return "";
  return value.trim();
}

function copyMedia(db: DatabaseSync, platform: DatabaseSync, asset: Asset, position: number) {
  const row = platform
    .prepare(
      `SELECT storage_path FROM media_assets WHERE name=? AND kind=? AND sha256=?
    AND status='enabled' AND position_id=0`,
    )
    .get(asset.name, asset.kind, asset.sha256);
  const source = row && enterpriseContext.exit(() => mediaAbsolutePath(String(row.storage_path)));
  if (!source || !existsSync(source))
    throw Object.assign(new Error("公共素材已变更，请重新选择模板"), { statusCode: 409 });
  const bytes = readFileSync(source);
  if (createHash("sha256").update(bytes).digest("hex") !== asset.sha256) {
    throw Object.assign(new Error("公共素材校验失败"), { statusCode: 409 });
  }
  const name = "模板-" + position + "-" + asset.name;
  if (db.prepare("SELECT 1 FROM media_assets WHERE name=?").get(name)) {
    throw Object.assign(new Error("素材库已存在同名文件"), { statusCode: 409 });
  }
  const filename = path.basename(source);
  mkdirSync(mediaDir(), { recursive: true });
  const destination = path.join(mediaDir(), filename);
  if (!existsSync(destination)) writeFileSync(destination, bytes, { flag: "wx" });
  db.prepare(
    `INSERT INTO media_assets(name,kind,sha256,storage_path,bytes,status,position_id)
    VALUES (?,?,?,?,?,'enabled',?)`,
  ).run(name, asset.kind, asset.sha256, "media/" + filename, bytes.length, position);
  db.prepare("INSERT INTO position_opening(position_id,seq,kind,media_name,delay_ms) VALUES (?,3,?,?,0)").run(
    position,
    asset.kind,
    name,
  );
}

function install(db: DatabaseSync, platform: DatabaseSync, template: Published, position: number) {
  const job = db
    .prepare("SELECT position_name,data_json FROM service_positions WHERE id=? AND status='enabled'")
    .get(position);
  if (!job) throw Object.assign(new Error("请先选择本企业的有效岗位"), { statusCode: 422 });
  const raw = JSON.parse(String(job.data_json));
  const data = normalizePositionFacts(raw);
  const point =
    Array.isArray(data.interview_points) &&
    data.interview_points.length === 1 &&
    interviewLocation(data.interview_points[0]);
  if (!point || !String(data.wage_text ?? "").trim()) {
    throw Object.assign(new Error("请先在招聘岗位填写工资和一个带详细地址、坐标的面试点"), { statusCode: 422 });
  }
  const draft = JSON.parse(template.content) as Draft;
  const opening = draft.opening.replace(/\{岗位\}|\{工资\}/g, (key) =>
    String(key === "{岗位}" ? job.position_name : data.wage_text),
  );
  if (opening.length > 2000) throw Object.assign(new Error("替换后的开场超过 2000 字"), { statusCode: 422 });
  db.exec("BEGIN IMMEDIATE");
  try {
    const used = db
      .prepare(
        `SELECT 1 FROM agent_persona WHERE position_id=:position
      UNION ALL SELECT 1 FROM position_opening WHERE position_id=:position
      UNION ALL SELECT 1 FROM agent_flow WHERE position_id=:position
      UNION ALL SELECT 1 FROM recontact_rules WHERE position_id=:position
      UNION ALL SELECT 1 FROM template_installation WHERE position_id=:position
      UNION ALL SELECT 1 FROM kb_faq WHERE scope_position_id=:position
      UNION ALL SELECT 1 FROM agent_devices WHERE CAST(data_json->>'position_id' AS INTEGER)=:position
        OR CAST(data_json->>'agent_position_id' AS INTEGER)=:position`,
      )
      .get({ ":position": position });
    if (used) throw Object.assign(new Error("岗位已绑定账号或已有接待配置，请选择空白岗位"), { statusCode: 409 });
    db.prepare(
      "INSERT INTO template_installation(template_id,position_id,notice,group_format) VALUES (?,?,?,?)",
    ).run(template.id, position, draft.notice, draft.group_format);
    if (raw.wage_text !== data.wage_text) {
      db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.wage_text',?) WHERE id=?").run(
        String(data.wage_text),
        position,
      );
    }
    db.prepare("INSERT INTO agent_persona(position_id,content) VALUES (?,?)").run(position, draft.persona);
    const addOpening = db.prepare(
      "INSERT INTO position_opening(position_id,seq,kind,content,delay_ms) VALUES (?,?,?,?,?)",
    );
    addOpening.run(position, 1, "text", opening, 5000);
    addOpening.run(position, 2, "location", JSON.stringify(point), 0);
    if (draft.media) copyMedia(db, platform, draft.media, position);
    const messages = sharedOpeningParts(db, position);
    try {
      validateSharedOpening(db, position, messages);
    } catch (error) {
      throw Object.assign(error as Error, { statusCode: 422 });
    }
    const canvas = { entry_key: "intro", opening_layout: [{ key: "intro", count: messages.length }] };
    const flow = db
      .prepare("INSERT INTO agent_flow(position_id,canvas_json,status) VALUES (?,?,'disabled')")
      .run(position, JSON.stringify(canvas)).lastInsertRowid;
    db.prepare(
      `INSERT INTO agent_flow_node(flow_id,node_key,node_type,title,x,y)
      VALUES (?,'intro','text','招聘信息和定位',60,80),(?,'end','end','继续 AI 接待',420,80)`,
    ).run(flow, flow);
    db.prepare(
      "INSERT INTO agent_flow_edge(flow_id,from_key,to_key,trigger) VALUES (?,'intro','end','default')",
    ).run(flow);
    db.prepare("INSERT INTO kb_faq(scope_level,scope_position_id,question,answer) VALUES ('position',?,?,?)").run(
      position,
      draft.question,
      draft.answer,
    );
    const parts = [{ kind: "text", value: draft.followup, delay_ms: 0 }];
    db.prepare(
      `INSERT INTO recontact_rules(position_id,stage,enabled,wait_minutes,start_minute,end_minute,parts_json,second_round_json)
      VALUES (?,'interview_invite',0,30,540,1260,?,?)`,
    ).run(position, JSON.stringify(parts), JSON.stringify({ wait_minutes: 1440, parts }));
    db.exec("COMMIT");
    return { position_id: position, version: template.version };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function registerMarket(app: FastifyInstance, db: DatabaseSync, company?: EnterpriseContext) {
  const platform = company?.platform ?? db;
  app.get(base, admin, async () => {
    const rows = platform
      .prepare("SELECT * FROM published_template WHERE published=1 OR ?=1 ORDER BY id DESC")
      .all(company ? 0 : 1) as Published[];
    return { items: rows.map((row) => ({ ...row, content: JSON.parse(row.content) })) };
  });
  app.post<{ Params: { id: string }; Body: { position_id: number } }>(
    base + "/:id/install",
    admin,
    async (request, reply) => {
      const row = platform
        .prepare("SELECT * FROM published_template WHERE id=? AND published=1")
        .get(Number(request.params.id)) as Published | undefined;
      if (!row) return reply.code(404).send({ detail: "模板未上架" });
      return install(db, platform, row, Number(request.body?.position_id));
    },
  );
  app.get<{ Params: { position: string } }>(base + "/installed/:position", admin, async (request) => {
    const row = db
      .prepare("SELECT notice,group_format FROM template_installation WHERE position_id=?")
      .get(Number(request.params.position));
    return { formats: row ?? null };
  });
  if (company) return;
  app.post<{ Body: Body }>(base, admin, async (request, reply) => {
    const body = request.body ?? {};
    const name = publicText(body.name);
    const draft: Draft = {
      notice: publicText(body.notice),
      group_format: publicText(body.group_format),
      persona: publicText(body.persona),
      opening: publicText(body.opening),
      followup: publicText(body.followup),
      question: publicText(body.question),
      answer: publicText(body.answer),
    };
    if (body.media_id) {
      const row = db
        .prepare("SELECT name,kind,sha256 FROM media_assets WHERE id=? AND position_id=0 AND status='enabled'")
        .get(Number(body.media_id)) as Asset | undefined;
      if (!row || !publicText(row.name) || row.name.length > 170)
        return reply.code(422).send({ detail: "请选择已授权的通用素材" });
      draft.media = row;
    }
    if (
      !validNoticeTemplate(draft.notice) ||
      !validGroupTemplate(draft.group_format) ||
      !draft.group_format.includes("{手机号}")
    ) {
      return reply
        .code(422)
        .send({ detail: "请检查通知格式，私聊需包含 {姓名}，群名单需包含 {姓名} 和 {手机号}" });
    }
    if (
      !name ||
      name.length > 64 ||
      !Object.values(draft).every(Boolean) ||
      !draft.opening.includes("{工资}") ||
      !draft.opening.includes("{岗位}") ||
      body.reviewed !== true
    ) {
      return reply
        .code(422)
        .send({ detail: "请填写完整的脱敏模板，保留开场中的 {岗位} 和 {工资}，并确认可公开发布" });
    }
    return db
      .prepare(
        `INSERT INTO published_template(name,version,content)
      SELECT ?,coalesce(max(version),0)+1,? FROM published_template WHERE name=? RETURNING id,version`,
      )
      .get(name, JSON.stringify(draft), name);
  });
  app.put<{ Params: { id: string }; Body: { published: boolean } }>(
    base + "/:id",
    admin,
    async (request, reply) => {
      if (typeof request.body?.published !== "boolean")
        return reply.code(422).send({ detail: "请选择上下架状态" });
      const result = db
        .prepare("UPDATE published_template SET published=? WHERE id=?")
        .run(Number(request.body.published), Number(request.params.id));
      if (!result.changes) return reply.code(404).send({ detail: "模板不存在" });
      return { success: true };
    },
  );
}
