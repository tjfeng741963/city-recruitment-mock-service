import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { withTransaction, writeAdminAudit } from "./auth/admin-users.js";
import { rolePreHandler } from "./auth/rbac.js";
import type { EnterpriseContext } from "./enterprise-context.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { normalizePositionFacts } from "./shared/position-facts.js";
import { mediaAbsolutePath, mediaDir, mimeOfName } from "./shared/media-assets.js";
import { enterpriseContext } from "./enterprise-context.js";
import { validGroupTemplate, validNoticeTemplate } from "./modules/agent/appointment-dispatch.js";
import { sharedOpeningParts, validateSharedOpening } from "./modules/agent/shared-opening.js";
import { interviewLocation } from "./shared/interview-location.js";
import { importPosition, publicText } from "./template-import.js";

type Asset = { name: string; kind: string; sha256: string };
type Draft = {
  notice: string;
  group_format: string;
  media?: Asset;
  persona: string;
  opening: string;
  followup: string;
  followup_second?: string;
  question: string;
  answer: string;
};
type Published = {
  id: number;
  name: string;
  version: number;
  content: string;
  published: number;
  review_status: "approved" | "pending" | "returned";
  created_at: string;
  publisher_enterprise_id: number | null;
  media_snapshot: string | null;
};
type Body = Record<string, unknown>;
const admin = { preHandler: rolePreHandler("admin") };
const base = "/api/v1/templates";

function readAsset(source: string | null, asset: Asset) {
  if (!source || !existsSync(source))
    throw Object.assign(new Error("公共素材已变更，请重新选择模板"), { statusCode: 409 });
  const bytes = readFileSync(source);
  if (createHash("sha256").update(bytes).digest("hex") !== asset.sha256) {
    throw Object.assign(new Error("公共素材校验失败"), { statusCode: 409 });
  }
  return bytes;
}

function snapshotMedia(storagePath: string, asset: Asset) {
  const bytes = readAsset(mediaAbsolutePath(storagePath), asset);
  const filename = path.basename(storagePath);
  if (!/^[a-f0-9]{64}\.[a-z0-9]+$/.test(filename) || !filename.startsWith(asset.sha256 + ".")) {
    throw Object.assign(new Error("素材文件名无效，请重新上传"), { statusCode: 422 });
  }
  const folder = enterpriseContext.exit(() => path.join(mediaDir(), "template-assets"));
  mkdirSync(folder, { recursive: true });
  const target = path.join(folder, filename);
  if (existsSync(target)) readAsset(target, asset);
  else writeFileSync(target, bytes, { flag: "wx" });
  return filename;
}

function publicSource(platform: DatabaseSync, template: Published, asset: Asset) {
  if (template.publisher_enterprise_id !== null) {
    const file = template.media_snapshot;
    if (!file || path.basename(file) !== file || !file.startsWith(asset.sha256 + ".")) return null;
    return mediaAbsolutePath("template-assets/" + file);
  }
  const row = platform
    .prepare(
      `SELECT storage_path FROM media_assets WHERE name=? AND kind=? AND sha256=?
    AND status='enabled' AND position_id=0`,
    )
    .get(asset.name, asset.kind, asset.sha256);
  return row ? mediaAbsolutePath(String(row.storage_path)) : null;
}

function copyMedia(db: DatabaseSync, platform: DatabaseSync, template: Published, asset: Asset, position: number) {
  const source = enterpriseContext.exit(() => publicSource(platform, template, asset));
  if (!source) throw Object.assign(new Error("公共素材不可用，请重新选择模板"), { statusCode: 409 });
  const bytes = readAsset(source, asset);
  const name = "模板-" + position + "-" + asset.name;
  if (db.prepare("SELECT 1 FROM media_assets WHERE name=?").get(name)) {
    throw Object.assign(new Error("素材库已存在同名文件"), { statusCode: 409 });
  }
  const filename = path.basename(source);
  mkdirSync(mediaDir(), { recursive: true });
  const destination = path.join(mediaDir(), filename);
  if (existsSync(destination)) readAsset(destination, asset);
  else writeFileSync(destination, bytes, { flag: "wx" });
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
    if (draft.media) copyMedia(db, platform, template, draft.media, position);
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
    const secondParts = [{ kind: "text", value: draft.followup_second || draft.followup, delay_ms: 0 }];
    db.prepare(
      `INSERT INTO recontact_rules(position_id,stage,enabled,wait_minutes,start_minute,end_minute,parts_json,second_round_json)
      VALUES (?,'interview_invite',0,30,540,1260,?,?)`,
    ).run(position, JSON.stringify(parts), JSON.stringify({ wait_minutes: 1440, parts: secondParts }));
    db.exec("COMMIT");
    return { position_id: position, version: template.version };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function registerMarket(app: FastifyInstance, db: DatabaseSync, company?: EnterpriseContext) {
  const platform = company?.platform ?? db;
  const owner = company?.id ?? null;
  const available = `review_status='approved' AND published=1 AND (publisher_enterprise_id IS NULL OR publisher_enterprise_id IN (
    SELECT id FROM enterprise WHERE active=1 AND can_publish_templates=1
  ))`;
  function directPublish() {
    return !company || Boolean(platform.prepare("SELECT direct_publish FROM enterprise WHERE id=?").get(owner)?.direct_publish);
  }
  function canPublish() {
    return !company || !!platform
      .prepare("SELECT 1 FROM enterprise WHERE id=? AND active=1 AND can_publish_templates=1")
      .get(company.id);
  }

  app.get(base, admin, async () => {
    const allowed = canPublish();
    const rows = platform
      .prepare(`SELECT *, (${available}) AS can_install FROM published_template
        WHERE (${available}) OR ?=1 OR publisher_enterprise_id=? ORDER BY id DESC`)
      .all(company ? 0 : 1, allowed ? owner : null) as (Published & { can_install: number })[];
    return {
      can_publish: allowed,
      direct_publish: allowed && directPublish(),
      can_review: !company,
      items: rows.map((row) => ({
        id: row.id,
        name: row.name,
        version: row.version,
        published: row.published,
        can_install: Boolean(row.can_install),
        review_status: row.review_status,
        ...(!company && row.publisher_enterprise_id !== null && {
          publisher: platform.prepare("SELECT name FROM enterprise WHERE id=?").get(row.publisher_enterprise_id)?.name,
        }),
        created_at: row.created_at,
        content: JSON.parse(row.content),
        can_version: allowed && row.publisher_enterprise_id === owner,
        can_manage: row.review_status === "approved" && (!company || (allowed && row.publisher_enterprise_id === owner)),
      })),
    };
  });
  app.post<{ Params: { id: string }; Body: { position_id: number } }>(
    base + "/:id/install",
    admin,
    async (request, reply) => {
      const row = platform
        .prepare(`SELECT * FROM published_template WHERE id=? AND ${available}`)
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
  app.get<{ Params: { position: string } }>(base + "/import/:position", admin, async (request, reply) => {
    if (!canPublish()) return reply.code(403).send({ detail: "未授权发布模板" });
    const position = Number(request.params.position);
    const result = Number.isSafeInteger(position) && position > 0 && importPosition(db, position);
    if (!result) return reply.code(404).send({ detail: "岗位不存在或已停用" });
    return reply.header("Cache-Control", "private, no-store").send(result);
  });
  app.post<{ Body: Body }>(base, admin, async (request, reply) => {
    if (!canPublish()) return reply.code(403).send({ detail: "未授权发布模板" });
    const body = request.body ?? {};
    const name = publicText(body.name);
    const draft: Draft = {
      notice: publicText(body.notice),
      group_format: publicText(body.group_format),
      persona: publicText(body.persona, 20_000),
      opening: publicText(body.opening),
      followup: publicText(body.followup),
      ...(Boolean(body.followup_second) && { followup_second: publicText(body.followup_second) }),
      question: publicText(body.question),
      answer: publicText(body.answer),
    };
    let storagePath = "";
    if (body.media_id) {
      const row = db
        .prepare("SELECT name,kind,sha256,storage_path FROM media_assets WHERE id=? AND position_id=0 AND status='enabled'")
        .get(Number(body.media_id)) as (Asset & { storage_path: string }) | undefined;
      if (!row || !publicText(row.name) || row.name.length > 170)
        return reply.code(422).send({ detail: "请选择已授权的通用素材" });
      if ((company || body.media_sha256 !== undefined) && body.media_sha256 !== row.sha256)
        return reply.code(409).send({ detail: "所选素材已变更，请重新打开模板核对后发布" });
      storagePath = row.storage_path;
      draft.media = { name: row.name, kind: row.kind, sha256: row.sha256 };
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
    platform.exec("BEGIN IMMEDIATE");
    try {
      const last = platform
        .prepare("SELECT publisher_enterprise_id,version FROM published_template WHERE name=? ORDER BY version DESC LIMIT 1")
        .get(name);
      if (last && last.publisher_enterprise_id !== owner) {
        throw Object.assign(new Error("模板名称已被使用，请更换名称"), { statusCode: 409 });
      }
      const snapshot = company && draft.media ? snapshotMedia(storagePath, draft.media) : null;
      const direct = directPublish();
      const created = platform
        .prepare(`INSERT INTO published_template(name,version,content,publisher_enterprise_id,media_snapshot,published,review_status)
          VALUES (?,?,?,?,?,?,?) RETURNING id,version,review_status`)
        .get(name, Number(last?.version ?? 0) + 1, JSON.stringify(draft), owner, snapshot, Number(direct), direct ? "approved" : "pending");
      platform.exec("COMMIT");
      return created;
    } catch (error) {
      platform.exec("ROLLBACK");
      throw error;
    }
  });
  app.get<{ Params: { id: string } }>(base + "/:id/review-media", admin, async (request, reply) => {
    if (company) return reply.code(403).send({ detail: "仅平台可审核模板" });
    const row = platform.prepare("SELECT * FROM published_template WHERE id=? AND review_status='pending'")
      .get(Number(request.params.id)) as Published | undefined;
    const media = row && (JSON.parse(row.content) as Draft).media;
    if (!row || !media) return reply.code(404).send({ detail: "未找到待审素材" });
    const bytes = readAsset(publicSource(platform, row, media), media);
    return reply.header("Cache-Control", "private, no-store").header("X-Content-Type-Options", "nosniff")
      .type(mimeOfName(row.media_snapshot ?? media.name)).send(bytes);
  });
  app.put<{ Params: { id: string }; Body: { decision: string } }>(base + "/:id/review", admin, async (request, reply) => {
    if (company) return reply.code(403).send({ detail: "仅平台可审核模板" });
    const decision = request.body?.decision;
    if (decision !== "approved" && decision !== "returned") return reply.code(422).send({ detail: "请选择通过或退回" });
    const id = Number(request.params.id);
    return withTransaction(platform, () => {
      const row = platform.prepare(`SELECT * FROM published_template WHERE id=? AND review_status='pending'
        AND publisher_enterprise_id IN (SELECT id FROM enterprise WHERE active=1 AND can_publish_templates=1)`)
        .get(id) as Published | undefined;
      if (!row) throw Object.assign(new Error("状态或发布权限已变化，请刷新"), { statusCode: 409 });
      const media = (JSON.parse(row.content) as Draft).media;
      if (decision === "approved" && media) readAsset(publicSource(platform, row, media), media);
      platform.prepare("UPDATE published_template SET published=?,review_status=? WHERE id=?")
        .run(Number(decision === "approved"), decision, id);
      writeAdminAudit(platform, request.auth!.id, "template.reviewed", "template", String(id), {
        decision, enterprise_id: row.publisher_enterprise_id, version: row.version,
      });
      return { review_status: decision };
    });
  });

  app.put<{ Params: { id: string }; Body: { published: boolean } }>(
    base + "/:id",
    admin,
    async (request, reply) => {
      if (!canPublish()) return reply.code(403).send({ detail: "未授权管理模板" });
      if (typeof request.body?.published !== "boolean")
        return reply.code(422).send({ detail: "请选择上下架状态" });
      const result = platform
        .prepare("UPDATE published_template SET published=? WHERE id=? AND review_status='approved' AND (?=1 OR publisher_enterprise_id=?)")
        .run(Number(request.body.published), Number(request.params.id), company ? 0 : 1, owner);
      if (!result.changes) return reply.code(404).send({ detail: "模板不存在" });
      return { success: true };
    },
  );
}
