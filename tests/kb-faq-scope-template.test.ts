import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";

// 编辑问答的两个残留：
// 1) 改分类后 scope_level 必须跟着实际岗位走，不能沿用旧的限定范围；
// 2) template_item_id 只在题目/答案/分类真的和模板项不一致时才断开，且要留审计。
describe("kb faq edits keep scope and template links honest", () => {
  let app: FastifyInstance;
  let admin: Record<string, string>;
  let factoryId: number;
  let subwayId: number;
  let positionId: number;
  let templateItemId: number;
  const saved = { ...process.env };

  const put = (id: number | string, payload: object) =>
    app.inject({ method: "PUT", url: `/api/v1/kb-faqs/${id}`, headers: admin, payload });
  const stored = (id: number) => app.db.prepare("SELECT * FROM kb_faq WHERE id=?").get(id) as Record<string, unknown>;
  const audits = (id: number) =>
    app.db.prepare("SELECT action,summary_json FROM admin_audit_logs WHERE resource_type='kb_faq' AND resource_id=?").all(String(id)) as
      Array<{ action: string; summary_json: string }>;

  /** 挂到模板项上的问答：题目和答案与模板项完全一致。 */
  const insertLinkedFaq = (question: string, answer: string, verticalId: number | null): number =>
    Number(
      app.db
        .prepare(
          `INSERT INTO kb_faq(tenant_id,vertical_id,scope_level,question,answer,keywords,media,template_item_id)
           VALUES(1,?,'global',?,?,'[]','[]',?) RETURNING id`,
        )
        .get(verticalId, question, answer, templateItemId).id,
    );

  beforeEach(async () => {
    Object.assign(process.env, {
      REA_DATABASE_PATH: ":memory:",
      REA_MESSAGE_CHANNEL_PROVIDER: "bridge",
      REA_DIFY_PROVIDER: "mock",
    });
    app = buildServer();
    await app.ready();
    const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "local-admin", password: "local-demo-only" } });
    admin = { authorization: `Bearer ${login.json().access_token}` };

    const verticals = app.db.prepare("SELECT id,code FROM vertical WHERE tenant_id=1").all() as Array<{ id: number; code: string }>;
    factoryId = verticals.find((row) => row.code === "factory")!.id;
    subwayId = verticals.find((row) => row.code === "subway")!.id;
    positionId = Number(app.db.prepare("INSERT INTO service_positions(position_name,status) VALUES('测试岗位','enabled') RETURNING id").get()!.id);
    const templateId = Number(app.db.prepare("INSERT INTO kb_template(code,name,vertical_code) VALUES('scope-pack','作用域模板','factory') RETURNING id").get()!.id);
    templateItemId = Number(
      app.db.prepare("INSERT INTO kb_template_item(template_id,question,answer,keywords) VALUES(?,?,?,'[]') RETURNING id")
        .get(templateId, "模板问题", "{wage}")!.id,
    );
  });

  afterEach(async () => {
    await app?.close();
    for (const key of ["REA_DATABASE_PATH", "REA_MESSAGE_CHANNEL_PROVIDER", "REA_DIFY_PROVIDER"]) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
  });

  it("keeps a global row global when only the classification changes", async () => {
    const id = insertLinkedFaq("模板问题", "{wage}", factoryId);
    const res = await put(id, { vertical_id: subwayId });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ scope_level: "global", vertical_id: subwayId, scope_position_id: null });
    expect(stored(id)).toMatchObject({ scope_level: "global", vertical_id: subwayId });
  });

  it("keeps a position row on its own position when the classification changes", async () => {
    const id = Number(
      app.db
        .prepare("INSERT INTO kb_faq(tenant_id,vertical_id,scope_level,scope_position_id,question,answer,keywords,media) VALUES(1,?,'position',?,'本岗工资多少','本岗25元/小时','[]','[]') RETURNING id")
        .get(factoryId, positionId).id,
    );
    const res = await put(id, { vertical_id: subwayId });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ scope_level: "position", scope_position_id: positionId, vertical_id: subwayId });
  });

  it("rejects illegal scope combinations with a Chinese reason and keeps the stored row intact", async () => {
    const id = insertLinkedFaq("模板问题", "{wage}", factoryId);

    const noPosition = await put(id, { scope_level: "position", scope_position_id: null });
    expect(noPosition.statusCode).toBe(422);
    expect(stored(id)).toMatchObject({ scope_level: "global", template_item_id: templateItemId });

    const stalePosition = await put(id, { scope_level: "position", scope_position_id: 999999 });
    expect(stalePosition.statusCode).toBe(422);
    expect(String(stalePosition.json().detail)).toContain("岗位 #999999");

    const staleVertical = await put(id, { vertical_id: 999999 });
    expect(staleVertical.statusCode).toBe(422);
    expect(String(staleVertical.json().detail)).toContain("分类不存在");
    expect(stored(id)).toMatchObject({ vertical_id: factoryId, scope_level: "global" });
  });

  it("keeps the template link when only keywords, priority or status change", async () => {
    const id = insertLinkedFaq("模板问题", "{wage}", factoryId);
    const res = await put(id, { keywords: ["通勤", "坐车"], priority: 4, status: "disabled" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ template_item_id: templateItemId, priority: 4, status: "disabled" });
    expect(JSON.parse(res.json().keywords)).toEqual(["通勤", "坐车"]);
    expect(audits(id)).toHaveLength(0);
  });

  it("unlinks the template only when the answer no longer matches, and records why", async () => {
    const id = insertLinkedFaq("模板问题", "{wage}", factoryId);
    const res = await put(id, { answer: "{wage_text}" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ template_item_id: null, answer: "{wage_text}" });
    const rows = audits(id);
    expect(rows).toHaveLength(1);
    expect(rows[0].action).toBe("kb_faq.template_unlink");
    expect(JSON.parse(rows[0].summary_json)).toMatchObject({ template_item_id: templateItemId });
    expect(String(JSON.parse(rows[0].summary_json).reason)).toContain("答案");
  });

  it("unlinks when the classification no longer matches the template pack", async () => {
    const id = insertLinkedFaq("模板问题", "{wage}", factoryId);
    const res = await put(id, { vertical_id: subwayId });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ template_item_id: null, vertical_id: subwayId });
    const rows = audits(id);
    expect(rows).toHaveLength(1);
    expect(String(JSON.parse(rows[0].summary_json).reason)).toContain("分类");
  });

  it("still honours the explicit keep_template_link switch", async () => {
    const id = insertLinkedFaq("模板问题", "{wage}", factoryId);
    const res = await put(id, { answer: "{wage_text}", keep_template_link: true });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ template_item_id: templateItemId });
    expect(audits(id)).toHaveLength(0);
  });
});
