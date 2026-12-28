import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { withTransaction, writeAdminAudit } from "./auth/admin-users.js";
import { rolePreHandler } from "./auth/rbac.js";
import type { EnterpriseContext } from "./enterprise-context.js";
import { fullImport, openingSequence, type Snapshot } from "./template-snapshot.js";
import { importResponse, inspectImport, noticeText } from "./template-review.js";
import { applySnapshot } from "./template-install.js";
import { readAsset, recruitmentChecks } from "./template-checks.js";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { normalizePositionFacts } from "./shared/position-facts.js";
import { mediaAbsolutePath, mediaDir, mimeOfName } from "./shared/media-assets.js";
import { enterpriseContext } from "./enterprise-context.js";
import { validGroupTemplate, validNoticeTemplate } from "./modules/agent/appointment-dispatch.js";
import { createHash } from "node:crypto";
import { createFill, type LocalAsset } from "./template-fill.js";
import { importPosition, publicText } from "./template-import.js";

type Asset = { name: string; kind: string; sha256: string };
type Draft = {
  notice: string;
  group_format: string;
  media?: Asset;
  snapshot?: Snapshot;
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

function assetsOf(draft: Draft) {
  return draft.snapshot?.assets ?? (draft.media ? [draft.media] : []);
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
  if (template.publisher_enterprise_id !== null || template.media_snapshot) {
    const saved = template.media_snapshot;
    const file: string | undefined = saved?.startsWith("{") ? JSON.parse(saved)[asset.name] : saved;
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

function copyMedia(db: DatabaseSync, platform: DatabaseSync, template: Published, asset: Asset, position: number): LocalAsset {
  const source = enterpriseContext.exit(() => publicSource(platform, template, asset));
  if (!source) throw Object.assign(new Error("公共素材不可用，请重新选择模板"), { statusCode: 409 });
  const bytes = readAsset(source, asset);
  const filename = path.basename(source);
  const suffix = "category" in asset ? asset.category + "-" + asset.name + path.extname(filename) : asset.name;
  const name = "模板-" + position + "-" + suffix;
  const prior = db.prepare("SELECT id,kind,sha256,position_id,status,storage_path FROM media_assets WHERE name=?").get(name);
  if (prior && (prior.position_id !== position || prior.status !== "enabled" || prior.kind !== asset.kind ||
      prior.sha256 !== asset.sha256 || prior.storage_path !== "media/" + filename)) {
    throw new Error("素材库已存在同名文件或素材已停用");
  }
  const id = prior?.id ?? db.prepare(
    "INSERT INTO media_assets(name,kind,sha256,storage_path,bytes,status,position_id) VALUES (?,?,?,?,?,'enabled',?)",
  ).run(name, asset.kind, asset.sha256, "media/" + filename, bytes.length, position).lastInsertRowid;
  const destination = path.join(mediaDir(), filename);
  if (existsSync(destination)) readAsset(destination, asset);
  function save() {
    mkdirSync(mediaDir(), { recursive: true });
    if (!existsSync(destination)) writeFileSync(destination, bytes, { flag: "wx" });
  }
  return { name, kind: asset.kind, sha256: asset.sha256, reference: "asset:" + id + ":" + asset.sha256, save };
}

function classicSnapshot(draft: Draft): Snapshot {
  const parts: Snapshot["graph"]["opening"] = [
    { kind: "text", body: draft.opening, delay_ms: 5000, media_name: "" },
    { kind: "location", body: "", delay_ms: 0, media_name: "", interview_point: "{面试地址}" },
  ];
  if (draft.media) parts.push({ kind: draft.media.kind, body: "", delay_ms: 0, media_name: draft.media.name });
  const defaults = { y: 80, delay_ms: 2000, await_reply: false, wait_minutes: 15, max_times: 1, status: "enabled" };
  const message = (value: string) => [{ kind: "text", value, delay_ms: 0 }];
  return {
    graph: {
      entry_key: "intro", shared: ["intro"], viewport: {}, opening: [],
      nodes: [
        { ...defaults, node_key: "intro", node_type: "text", title: "招聘信息和定位", x: 60, parts },
        { ...defaults, node_key: "end", node_type: "end", title: "继续 AI 接待", x: 420, parts: [] },
      ],
      edges: [{ from_key: "intro", to_key: "end", trigger: "default", condition_value: "", priority: 0 }],
    },
    faqs: [{ question: draft.question, answer: draft.answer, keywords: [], media: [], priority: 0, issue: "" }],
    rules: [{
      stage: "interview_invite", enabled: false, wait_minutes: 30, start_minute: 540, end_minute: 1260,
      parts: message(draft.followup), schedule: null,
      second: { wait_minutes: 1440, parts: message(draft.followup_second || draft.followup) },
    }],
    manual: [], reminder: null, assets: [],
  };
}

function install(db: DatabaseSync, platform: DatabaseSync, template: Published, position: number, dryRun: boolean, revision?: string) {
  const draft = JSON.parse(template.content) as Draft;
  const assets = new Map(assetsOf(draft).map(asset => [asset.name, asset]));
  db.exec("BEGIN IMMEDIATE");
  let commit = false;
  try {
    const row = db.prepare("SELECT position_name,data_json FROM service_positions WHERE id=? AND status='enabled'").get(position);
    const checks = recruitmentChecks(db, position);
    const fill = createFill(db, position, template.id, key => {
      const asset = assets.get(key);
      if (!asset) throw new Error("缺少流程、问答或复聊依赖的素材");
      return copyMedia(db, platform, template, asset, position);
    });
    const { target, kept, added, skipped } = fill;
    const mode = target.used ? "fill" : "copy";
    checks.unshift({ key: "position", ok: Boolean(row), detail: !row ? "请先选择本企业的有效岗位"
      : target.used ? "已有岗位，仅补齐缺失项" : "空白岗位" });
    const blocking = checks.filter(check => !check.ok && !["wecom", "group"].includes(check.key));
    const report = (detail: string, conflict = false, stamp = "") => ({
      checks, mode, kept, added, skipped, revision: stamp, conflict, ok: !detail,
      ready: !detail && !skipped.length && checks.every(check => check.ok),
      detail, position_id: position, version: template.version,
    });
    if (!row || blocking.length) {
      try {
        for (const asset of assets.values()) readAsset(enterpriseContext.exit(() => publicSource(platform, template, asset)), asset);
        checks.push({ key: "media", ok: true, detail: "已核对素材" });
      } catch {
        checks.push({ key: "media", ok: false, detail: "模板素材缺失或已变更" });
      }
      return report(blocking.map(check => check.detail).join("。"));
    }

    const raw = JSON.parse(String(row.data_json));
    const data = normalizePositionFacts(raw);
    if (!target.used && raw.wage_text !== data.wage_text) {
      db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.wage_text',?) WHERE id=?")
        .run(String(data.wage_text), position);
    }
    try {
      // A fresh copy includes every approved attachment, even standalone files.
      if (!target.used) {
        for (const key of assets.keys()) fill.files.set(key, fill.asset(key));
      }
      const render = applySnapshot(db, position, draft.snapshot ?? classicSnapshot(draft), fill);
      fill.add("接待人设", target.persona, () => {
        const persona = render(draft.persona);
        if (persona.length > 20000) throw new Error("替换后的人设超出长度限制");
        db.prepare("INSERT INTO agent_persona(position_id,content) VALUES (?,?)").run(position, persona);
      });
      const manifest: Asset[] = JSON.parse(String(target.installation?.asset_manifest ?? "[]"));
      for (const {name, kind, sha256} of fill.files.values()) {
        if (!manifest.some(item => item.name === name)) manifest.push({ name, kind, sha256 });
      }
      const saved = JSON.stringify(manifest);
      fill.add("岗位通知和群名单格式草稿", target.installation, () => {
        const notice = render(draft.notice, true);
        const group = render(draft.group_format, true);
        if (!validNoticeTemplate(notice) || !validGroupTemplate(group)) throw new Error("替换后的通知或群名单格式无效");
        db.prepare("INSERT INTO template_installation(template_id,position_id,notice,group_format,asset_manifest) VALUES (?,?,?,?,?)")
          .run(template.id, position, notice, group, draft.snapshot ? saved : null);
      });
      if (target.installation && fill.files.size) {
        db.prepare("UPDATE template_installation SET asset_manifest=? WHERE position_id=?").run(saved, position);
      }
    } catch (error) {
      if (!(error instanceof Error) || "code" in error || error instanceof ReferenceError || error instanceof TypeError) throw error;
      checks.push({ key: "flow", ok: false, detail: error.message });
      added.length = 0;
      return report(error.message);
    }
    checks.push({ key: "media", ok: true, detail: "本次引用素材 " + fill.files.size + " 份" });
    if (!added.length) return report("当前没有可补齐的内容", true);
    const opening = db.prepare("SELECT seq,kind,content,media_name,delay_ms,status FROM position_opening WHERE position_id=? ORDER BY seq,id")
      .all(position);
    const stamp = createHash("sha256").update(JSON.stringify([template.id, position, row, opening, mode, kept, added, skipped])).digest("hex");
    if (revision !== undefined && revision !== stamp) return report("岗位内容已变动，请核对最新检查结果后重试", true, stamp);
    if (!dryRun) {
      for (const file of fill.files.values()) file.save();
      commit = true;
    }
    return report("", false, stamp);
  } finally {
    db.exec(commit ? "COMMIT" : "ROLLBACK");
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

  app.get(base, admin, async (request) => {
    const allowed = canPublish();
    const rows = platform
      .prepare(`SELECT *, (${available}) AS can_install FROM published_template
        WHERE (${available}) OR ?=1 OR publisher_enterprise_id=? ORDER BY id DESC`)
      .all(company ? 0 : 1, allowed ? owner : null) as (Published & { can_install: number })[];
    return {
      can_publish: allowed,
      draft_scope: allowed ? JSON.stringify([owner,request.auth!.id,request.auth!.username]) : null,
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
  for (const action of ["check","install"]) app.post<{ Params: { id: string }; Body: { position_id: number; revision?: string } }>(
    base + "/:id/" + action,
    admin,
    async (request, reply) => {
      const row = platform
        .prepare(`SELECT * FROM published_template WHERE id=? AND ${available}`)
        .get(Number(request.params.id)) as Published | undefined;
      if (!row) return reply.code(404).send({ detail: "模板未上架" });
      const position = Number(request.body?.position_id);
      if (!Number.isSafeInteger(position) || position <= 0) return reply.code(422).send({ detail: "请选择岗位" });
      const result = install(db, platform, row, position, action === "check", request.body.revision);
      if (!result.ok && action === "install") {
        return reply.code(result.conflict ? 409 : 422).send(result);
      }
      return result;
    },
  );
  app.get<{ Params: { position: string } }>(base + "/installed/:position", admin, async (request) => {
    const row = db
      .prepare("SELECT notice,group_format FROM template_installation WHERE position_id=?")
      .get(Number(request.params.position));
    return { formats: row ?? null };
  });
  app.get<{ Params: { position: string }; Querystring: { full?: string } }>(base + "/import/:position", admin, async (request, reply) => {
    if (!canPublish()) return reply.code(403).send({ detail: "未授权发布模板" });
    const position = Number(request.params.position);
    if (!Number.isSafeInteger(position) || position <= 0) return reply.code(404).send({ detail: "岗位不存在或已停用" });
    const result = request.query.full === "1" ? fullImport(db, position) : importPosition(db, position);
    if (!result) return reply.code(404).send({ detail: "岗位不存在或已停用" });
    return reply.header("Cache-Control", "private, no-store").send("snapshot" in result ? importResponse(result) : result);
  });
  app.post<{ Body: Body }>(base + "/inspect", admin, async (request, reply) => {
    if (!canPublish()) return reply.code(403).send({ detail: "未授权发布模板" });
    const result = inspectImport(db,request.body ?? {});
    return reply.header("Cache-Control","private, no-store").code(result.status === 409 ? 409 : 200).send(result);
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
    let previous: Published | undefined;
    if (body.source_position !== undefined) {
      const result = inspectImport(db,body);
      if ("code" in result) return reply.code(409).send(result);
      if (!result.snapshot || result.status !== 200)
        return reply.code(422).send({detail:result.detail,issues:result.issues});
      draft.snapshot = result.snapshot;
    } else if (body.previous_version !== undefined) {
      previous = platform.prepare("SELECT * FROM published_template WHERE id=? AND publisher_enterprise_id IS ?")
        .get(Number(body.previous_version), owner) as Published | undefined;
      draft.snapshot = previous && (JSON.parse(previous.content) as Draft).snapshot;
      if (!draft.snapshot) return reply.code(404).send({ detail: "找不到原版本" });
    }
    if (draft.snapshot) {
      draft.opening = openingSequence(draft.snapshot.graph).filter(part => part.kind === "text").map(part => part.body).join("\n");
      draft.question = draft.answer = draft.followup = "";
      delete draft.followup_second;
    } else if (body.media_id) {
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
    const format = (value: string) => draft.snapshot ? noticeText(value) : value;
    if (
      !validNoticeTemplate(format(draft.notice)) ||
      !validGroupTemplate(format(draft.group_format)) ||
      !draft.group_format.includes("{手机号}")
    ) {
      return reply
        .code(422)
        .send({ detail: "请检查通知格式，私聊需包含 {姓名}，群名单需包含 {姓名} 和 {手机号}" });
    }
    if (
      !name ||
      name.length > 64 ||
      !draft.persona || (!draft.snapshot && !Object.values(draft).every(Boolean)) ||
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
      let snapshot = company && draft.media ? snapshotMedia(storagePath, draft.media) : null;
      if (draft.snapshot && previous) {
        for (const file of draft.snapshot.assets) readAsset(enterpriseContext.exit(() => publicSource(platform, previous!, file)), file);
        snapshot = previous.media_snapshot;
      } else if (draft.snapshot) {
        const pool = db.prepare("SELECT storage_path,kind,sha256 FROM media_assets WHERE position_id=0 AND status='enabled' AND id=?");
        snapshot = JSON.stringify(Object.fromEntries(draft.snapshot.assets.map(file => {
          const local = pool.get(Number(file.name.slice(1)));
          if (!local || local.kind !== file.kind || local.sha256 !== file.sha256)
            throw Object.assign(new Error("素材已变更，请重新导入"), { statusCode: 409 });
          return [file.name, snapshotMedia(String(local.storage_path), file)];
        })));
      }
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
  app.get<{ Params: { id: string }; Querystring: { index?: string } }>(base + "/:id/review-media", admin, async (request, reply) => {
    if (company) return reply.code(403).send({ detail: "仅平台可审核模板" });
    const row = platform.prepare("SELECT * FROM published_template WHERE id=? AND review_status='pending'")
      .get(Number(request.params.id)) as Published | undefined;
    const media = row && assetsOf(JSON.parse(row.content))[Number(request.query.index ?? 0)];
    if (!row || !media) return reply.code(404).send({ detail: "未找到待审素材" });
    const source = publicSource(platform, row, media);
    const bytes = readAsset(source, media);
    return reply.header("Cache-Control", "private, no-store").header("X-Content-Type-Options", "nosniff")
      .type(mimeOfName(source ?? media.name)).send(bytes);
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
      if (decision === "approved") {
        for (const media of assetsOf(JSON.parse(row.content))) readAsset(publicSource(platform, row, media), media);
      }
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
