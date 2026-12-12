import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";

// 「未知问题 → 转知识库」：分类不能再是死字段。
// 8090 的话术校验要求明确归属，4222 只负责把分类（可选岗位）随条目透传过去。
describe("unknown question convert forwards the classification", () => {
  let app: FastifyInstance;
  let admin: Record<string, string>;
  let calls: Array<{ url: string; body: any; headers: any }>;
  let brainStatus: number;
  let brainDetail: string;
  let factoryId: number;
  let positionId: number;
  const saved = { ...process.env };
  const keys = ["REA_DATABASE_PATH", "REA_MESSAGE_CHANNEL_PROVIDER", "REA_DIFY_PROVIDER", "REA_BRAIN_URL", "REA_PROFILE_TOKEN"];

  const newQuestion = (question: string): number =>
    Number(app.db.prepare("INSERT INTO unknown_questions(question,status,data_json) VALUES(?,'pending','{}') RETURNING id").get(question)!.id);
  const convert = (id: number, payload: object) =>
    app.inject({ method: "POST", url: `/api/v1/unknown-questions/${id}/convert`, headers: admin, payload });

  beforeEach(async () => {
    Object.assign(process.env, {
      REA_DATABASE_PATH: ":memory:",
      REA_MESSAGE_CHANNEL_PROVIDER: "bridge",
      REA_DIFY_PROVIDER: "mock",
      REA_BRAIN_URL: "http://real-brain:8090",
      REA_PROFILE_TOKEN: "test-profile-key",
    });
    app = buildServer();
    await app.ready();
    const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "local-admin", password: "local-demo-only" } });
    admin = { authorization: `Bearer ${login.json().access_token}` };
    factoryId = Number((app.db.prepare("SELECT id FROM vertical WHERE tenant_id=1 AND code='factory'").get() as { id: number }).id);
    // 岗位挂到一家厂上：回复服务按厂名校验工价/厂规话术，转库时必须带过去。
    const testFactory = Number(app.db.prepare("INSERT INTO factories(factory_name,status) VALUES('测试工厂','enabled') RETURNING id").get()!.id);
    positionId = Number(app.db.prepare("INSERT INTO service_positions(position_name,factory_id,status) VALUES('测试岗位',?,'enabled') RETURNING id").get(testFactory)!.id);

    brainStatus = 201;
    brainDetail = "";
    calls = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: any) => {
      calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null, headers: init?.headers });
      if (brainStatus === 201) return Response.json({ id: 11, title: "已创建" }, { status: 201 });
      return Response.json(brainDetail ? { detail: brainDetail } : {}, { status: brainStatus });
    }));
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await app?.close();
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
  });

  it("sends the chosen classification to 8090 and only then marks it resolved", async () => {
    const id = newQuestion("体检要花钱吗");
    const res = await convert(id, { answer: "厂里统一安排体检", vertical_id: factoryId });
    expect(res.statusCode).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://real-brain:8090/api/v1/kb/entries");
    expect(calls[0].headers).toMatchObject({ "X-Profile-Token": "test-profile-key" });
    expect(calls[0].body).toMatchObject({ kind: "script", body: "厂里统一安排体检", status: "enabled", vertical_id: factoryId });
    expect(app.db.prepare("SELECT status FROM unknown_questions WHERE id=?").get(id)).toMatchObject({ status: "resolved" });
  });

  it("also forwards an optional position", async () => {
    const id = newQuestion("这个岗位夜班多吗");
    const res = await convert(id, { answer: "这个岗位两班倒", vertical_id: factoryId, scope_position_id: positionId });
    expect(res.statusCode).toBe(200);
    // 顺带把岗位所属工厂的厂名带上，否则 8090 会把带工价的答案打回。
    expect(calls[0].body).toMatchObject({ vertical_id: factoryId, scope_position_id: positionId, factory_name: "测试工厂" });
  });

  it("rejects an unknown or malformed classification before calling 8090", async () => {
    const id = newQuestion("住宿扣钱吗");
    const unknown = await convert(id, { answer: "住宿免费", vertical_id: 999999 });
    expect(unknown.statusCode).toBe(422);
    expect(String(unknown.json().detail)).toContain("分类不存在");

    const malformed = await convert(id, { answer: "住宿免费", vertical_id: "abc" });
    expect(malformed.statusCode).toBe(422);
    expect(String(malformed.json().detail)).toContain("分类编号无效");

    expect(calls).toHaveLength(0);
    expect(app.db.prepare("SELECT status FROM unknown_questions WHERE id=?").get(id)).toMatchObject({ status: "pending" });
  });

  it("turns a rejection from 8090 into an actionable Chinese hint", async () => {
    brainStatus = 422;
    brainDetail = "旧知识库中的工资、厂规话术必须填写真实工厂归属";
    const id = newQuestion("工价多少");
    const res = await convert(id, { answer: "22元/小时", vertical_id: factoryId });
    expect(res.statusCode).toBe(422);
    const detail = String(res.json().detail);
    expect(detail).toContain("请选择分类后重试");
    expect(detail).not.toContain("请在知识库配置中明确工厂或岗位归属");
    expect(app.db.prepare("SELECT status FROM unknown_questions WHERE id=?").get(id)).toMatchObject({ status: "pending" });
  });

  it("keeps working without a classification so older callers are not blocked", async () => {
    const id = newQuestion("几点上班");
    const res = await convert(id, { answer: "早八点上班" });
    expect(res.statusCode).toBe(200);
    expect(calls[0].body).not.toHaveProperty("vertical_id");
    expect(calls[0].body).not.toHaveProperty("scope_position_id");
  });

  it("asks the operator to pick a classification in the dialog before submitting", () => {
    const view = readFileSync(new URL("../frontend-vue/src/views/UnknownQuestionView.vue", import.meta.url), "utf8");
    expect(view).toContain("placeholder=\"请选择分类\"");
    expect(view).toContain("ElMessage.warning('请选择分类')");
  });
});
