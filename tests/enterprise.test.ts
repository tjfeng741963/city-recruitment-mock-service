import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildServer } from "../src/server.js";
import { DeviceBridgeStore } from "../src/modules/messaging/device-bridge.js";

import { providerRequest } from "../src/modules/agent/agent-model-transport.js";

vi.mock("../src/modules/agent/agent-model-transport.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/modules/agent/agent-model-transport.js")>()),
  providerRequest: vi.fn(),
}));

let app: ReturnType<typeof buildServer>;
let root: string;
let platform: string;
const password = "local-demo-only";

async function call(
  token: string,
  route: string,
  method: "POST" | "PUT" | "GET" = "GET",
  payload?: Record<string, unknown>,
  status = 200,
) {
  const reply = await app.inject({
    method,
    url: "/api/v1/" + route,
    payload,
    headers: token ? { authorization: "Bearer " + token } : {},
  });
  expect(reply.statusCode, route + (reply.statusCode >= 400 ? reply.body : "")).toBe(status);
  return reply.json();
}
const login = async (username: string) =>
  (await call("", "auth/login", "POST", { username, password })).access_token;
async function company(slug: string) {
  const result = await call(platform, "enterprises", "POST", {
    slug,
    name: slug + "公司",
    username: "owner",
    password,
  });
  const token = await login(result.login);
  return { id: result.id, token };
}
function business(id: number) {
  const row = app.db.prepare("SELECT directory FROM enterprise WHERE id=?").get(id)!;
  return new DatabaseSync(path.join(root, "enterprises", String(row.directory), "business.sqlite"));
}
beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "enterprise-"));
  vi.stubEnv("AGENT_LLM_CONFIG_SECRET", "test-enterprise-synthetic-config-secret");
  vi.stubEnv("AGENT_LLM_API_KEY", "");
  vi.mocked(providerRequest).mockReset();
  vi.stubEnv("REA_DATABASE_PATH", path.join(root, "app.sqlite"));
  app = buildServer();
  platform = await login("local-admin");
});
afterEach(async () => {
  await app.close();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("isolates logins, users, platform functions and data even with the same local IDs across restarts", async () => {
  const alpha = await company("alpha");
  const beta = await company("beta");
  expect((await call(alpha.token, "auth/me")).enterprise.slug).toBe("alpha");
  await call(alpha.token, "auth/users", "POST", { username: "unique", password, role: "admin" });
  expect(JSON.stringify(await call(beta.token, "auth/users"))).not.toContain("unique");
  expect(JSON.stringify(await call(platform, "auth/users"))).not.toContain("unique");
  for (const route of ["enterprises", "settings/agent/model", "debug/routes"]) {
    await call(alpha.token, route, "GET", undefined, 403);
  }
  await call(platform, "enterprises/" + alpha.id, "PUT", { active: false });
  const audits = app.db.prepare("SELECT action,summary_json FROM admin_audit_logs WHERE resource_type='enterprise' AND resource_id=? ORDER BY id").all(String(alpha.id));
  expect(audits.map(row => row.action)).toEqual(["enterprise.created","enterprise.updated"]);
  expect(JSON.stringify(audits)).not.toContain(password);
  await call(alpha.token, "auth/me", "GET", undefined, 403);
  await call("", "auth/login", "POST", { username: "alpha/owner", password }, 401);
  await call(platform, "enterprises/" + alpha.id, "PUT", { active: true });
  await app.close();
  execFileSync(process.execPath, [
    "scripts/backup-sqlite.mjs",
    path.join(root, "app.sqlite"),
    path.join(root, "app.sqlite.pre-test.bak"),
  ]);
  const snapshot = new DatabaseSync(path.join(root, "app.sqlite.pre-test.bak"), { readOnly: true });
  const folder = snapshot.prepare("SELECT directory FROM enterprise WHERE id=?").get(alpha.id)!.directory;
  snapshot.close();
  const copy = new DatabaseSync(path.join(root, "enterprises", String(folder), "business.sqlite.pre-test.bak"), {
    readOnly: true,
  });
  expect(copy.prepare("SELECT username FROM users WHERE username='unique'").get()?.username).toBe("unique");
  copy.close();
  app = buildServer();
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  const result = await fetch(url + "/api/v1/auth/users", { headers: { authorization: "Bearer " + alpha.token } });
  expect(await result.text()).toContain("unique");
  expect((await call(beta.token, "auth/me")).enterprise.slug).toBe("beta");
});

it("keeps other enterprises usable when one registered database is missing", async () => {
  const good = await company("good");
  app.db.prepare("INSERT INTO enterprise(name,slug,directory) VALUES (?,?,?)").run("缺失库","missing","a".repeat(36));
  const list = await call(platform, "enterprises");
  expect(list.items).toContainEqual(expect.objectContaining({ slug: "missing", available: false, usage: null, service: null }));
  expect(list.items).toContainEqual(expect.objectContaining({ id: good.id, available: true }));
  expect((await call(good.token, "auth/me")).enterprise.slug).toBe("good");
});

it("routes paired accounts and enforces Beijing expiry and renewal", async () => {
  const alpha = await company("alpha");
  const beta = await company("beta");
  const code = "TEST-PC-01";
  app.db
    .prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES (?,'enabled',?)")
    .run(code, JSON.stringify({ device_code: code, observe_only: true }));
  const device = new DeviceBridgeStore(app.db).pair(code);
  const account = { device_code: code, name: "招聘一号" };
  for (const invalid of [false, null, "2099-02-30", " "]) {
    await call(platform, "enterprises/" + alpha.id + "/accounts", "POST", { ...account, expires_on: invalid }, 422);
  }
  await call(platform, "enterprises/" + alpha.id + "/accounts", "POST", account);
  await call(platform, "enterprises/" + beta.id + "/accounts", "POST", account, 409);
  const route = "bridge/devices/" + code + "/config";
  await call(device, route);
  const devices = await call(alpha.token, "agent/devices");
  expect(devices.items[0]).toMatchObject({ expires_on: "", expired: false, paused: true });
  expect(devices.server_commit).toBeUndefined();
  expect(JSON.stringify(devices)).not.toContain(code);
  const alias = devices.items[0].device_code;
  expect((await call(alpha.token, "agent/devices/" + alias + "/ai-control")).paused).toBe(true);
  await call(device, "bridge/devices/other/config", "GET", undefined, 403);
  await call(beta.token, "agent/devices/" + alias + "/login-qr", "GET", undefined, 403);
  const bridge = "bridge/devices/" + code;
  await call(device, bridge + "/login-qr", "POST", { image_b64: "ZmFrZQ==" });
  const image = await call(alpha.token, "agent/devices/" + alias + "/login-qr");
  expect(image.image).toBe("data:image/png;base64,ZmFrZQ==");
  await call(device, bridge + "/heartbeat", "POST", {
    state: "online",
    account_id: "test-account",
    commit: "fixture-version",
  });
  expect(JSON.stringify(await call(alpha.token, "agent/devices"))).not.toContain("fixture-version");
  const inbound = { event_id: "one", contact_id: "S:123_456", nickname: "。", content: "企业私聊" };
  await call(device, bridge + "/inbound", "POST", inbound);
  const chat = "agent/conversations?device_code=" + alias;
  expect(JSON.stringify(await call(alpha.token, chat))).toContain(inbound.content);
  expect(JSON.stringify(await call(beta.token, chat))).not.toContain(inbound.content);
  expect(JSON.stringify(await call(platform, chat))).not.toContain(inbound.content);
  const blocked = await call(device, "agent/chat", "POST", { device_code: code, text: "你好" });
  expect(blocked.code).toBe("reply_mode_pending");
  await call(device, "agent/chat", "POST", { device_code: "other", text: "你好" }, 403);
  await call(platform, bridge + "/pair", "POST", {}, 409);
  const city = await call(alpha.token, "cities", "POST", { city_name: "广州", name: "广州", is_active: true });
  const position = await call(alpha.token, "service-positions", "POST", {
    city_id: city.id,
    position_name: "装配工",
    is_active: true,
    base_sections: { salary_detail: "每小时二十元" },
    interview_points: [{ name: "南门", address: "本企业南门", lng: 113, lat: 23 }],
  });
  const template = await call(platform, "templates", "POST", {
    name: "装配",
    persona: "招聘老师",
    opening: "{岗位}，{工资}",
    question: "怎么报名",
    answer: "姓名和电话",
    notice: "{姓名}请来面试",
    group_format: "{姓名} {手机号}",
    followup: "能来吗",
    reviewed: true,
  });
  await call(alpha.token, "templates/" + template.id + "/install", "POST", { position_id: position.id });
  await call(alpha.token, "agent/devices/" + devices.items[0].id, "PUT", {
    position_id: position.id,
    device_code: alias,
  });
  const opening = "agent/opening?device_code=" + code;
  expect((await call(device, opening)).items).toEqual([]);
  await call(alpha.token, "agent/devices/" + alias + "/ai-control", "PUT", { paused: false });
  expect((await call(device, opening)).items).toMatchObject([
    { kind: "text", content: "装配工，每小时二十元" },
    { kind: "location", location: { name: "南门", lng: 113, lat: 23 } },
  ]);
  const base = await app.listen({ port: 0, host: "127.0.0.1" });
  const stream = await fetch(base + "/api/v1/agent/stream?token=" + alpha.token + "&device_code=" + alias);
  expect(stream.status).toBe(200);
  const reader = stream.body!.getReader();
  const ready = await reader.read();
  expect(new TextDecoder().decode(ready.value)).toContain(alias);
  await reader.cancel();
  expect((await call(beta.token, "agent/devices")).items).toHaveLength(0);
  expect((await call(platform, "enterprises")).items).toHaveLength(2);
  app.db.exec("UPDATE enterprise_account SET expires_on='2000-01-01'");
  await call(device, route, "GET", undefined, 403);
  await call(alpha.token, "agent/devices/" + alias + "/ai-control", "PUT", { paused: false }, 403);
  const renewal = "enterprises/" + alpha.id + "/accounts/" + code;
  await call(platform, renewal, "PUT", {}, 422);
  await call(platform, renewal, "PUT", { expires_on: "2099-01-01" });
  await call(device, route);
  expect((await call(alpha.token, "agent/devices")).items[0].expires_on).toBe("2099-01-01");
  await call(platform, renewal, "PUT", { expires_on: "" });
  await app.close();
  app = buildServer();
  await call(device, route);
  expect((await call(alpha.token, "agent/devices")).items[0].expired).toBe(false);
});

it("uses the centrally configured AI while attributing usage to the calling enterprise", async () => {
  const alpha = await company("alpha");
  const beta = await company("beta");
  const content = JSON.stringify({
    messages: [{ type: "text", content: "好的，麻烦提供一下姓名和手机号，方便我帮您登记。" }],
  });
  const transport = vi.mocked(providerRequest);
  transport.mockResolvedValue({
    choices: [{ message: { content } }],
    usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
  });
  const draft = {
    base_url: "https://models.example/v1",
    model: "test-model",
    api_key: "synthetic-test-provider",
    revision: 0,
  };
  const endpoint = "settings/agent/model";
  const checked = await call(platform, endpoint + "/test", "POST", draft);
  await call(platform, endpoint, "PUT", { ...draft, test_id: checked.test_id });
  const db = business(alpha.id);
  const id = db
    .prepare("INSERT INTO service_positions(position_name,status,data_json) VALUES ('装配员','enabled','{}')")
    .run().lastInsertRowid;
  db.close();
  const result = await call(alpha.token, "agent/chat", "POST", { position_id: id, text: "你好", preview: true });
  expect(result.ok).toBe(true);
  expect(result.usage).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain(draft.model);
  const companies = (await call(platform, "enterprises")).items;
  expect(companies.find((row: { id: number }) => row.id === alpha.id).usage.tokens).toBe(18);
  expect(companies.find((row: { id: number }) => row.id === beta.id).usage.requests).toBeNull();
  expect(transport).toHaveBeenCalledTimes(2);
});

it("keeps same-name uploads separate and grants only the explicitly published public asset", async () => {
  const alpha = await company("alpha");
  const beta = await company("beta");
  const upload = async (token: string, value: string) =>
    call(token, "media", "POST", {
      name: "work.jpg",
      kind: "image",
      data_base64: Buffer.from(value).toString("base64"),
    });
  const media = await upload(platform, "authorized photo");
  const download = async (token: string, name = "work.jpg") =>
    app.inject({
      url: "/api/v1/agent/media/" + encodeURIComponent(name),
      headers: { authorization: "Bearer " + token },
    });
  expect((await download(alpha.token)).statusCode).toBe(404);
  await Promise.all([upload(alpha.token, "alpha photo"), upload(beta.token, "beta photo")]);
  expect((await download(alpha.token)).body).toBe("alpha photo");
  expect((await download(beta.token)).body).toBe("beta photo");
  const tpl = await call(platform, "templates", "POST", {
    name: "招聘",
    persona: "招聘老师",
    opening: "{岗位}，{工资}",
    question: "报名",
    answer: "请提供名字电话",
    notice: "{姓名}面试通知",
    group_format: "{姓名} {手机号}",
    followup: "方便来吗",
    reviewed: true,
    media_id: media.id,
  });
  const db = business(alpha.id);
  try {
    const data = {
      base_sections: { salary_ask: "每小时25元" },
      interview_points: [{ name: "门口", address: "广州", lat: 23, lng: 113 }],
    };
    const id = db
      .prepare("INSERT INTO service_positions(position_name,status,data_json) VALUES ('甲','enabled',?)")
      .run(JSON.stringify(data)).lastInsertRowid;
    await call(alpha.token, "templates/" + tpl.id + "/install", "POST", { position_id: id });
    const name = "模板-" + id + "-work.jpg";
    expect((await download(alpha.token, name)).body).toBe("authorized photo");
    expect((await download(beta.token, name)).statusCode).toBe(404);
    expect((await call(alpha.token, "agent/context?position_id=" + id)).llm).toBeUndefined();
    expect(db.prepare("SELECT count(*) n FROM kb_faq").get()?.n).toBe(1);
  } finally {
    db.close();
  }
});

it("grants publishing explicitly, snapshots only reviewed business media and enforces ownership on every request", async () => {
  const created = await call(platform, "enterprises", "POST", {
    name: "内部测试", slug: "test-owner", username: "admin", password, can_publish_templates: true,
  });
  app.db.prepare("UPDATE enterprise SET direct_publish=1 WHERE id=?").run(created.id);
  const author = await login(created.login);
  const reader = await company("yongcheng");
  const upload = (token: string, text: string) =>
    call(token, "media", "POST", {
      name: "work.jpg", kind: "image", data_base64: Buffer.from(text).toString("base64"),
    });
  await upload(platform, "platform-private");
  const asset = await upload(author, "reviewed");
  const draft = {
    name: "工厂", persona: "招聘老师", opening: "{岗位}，{工资}", question: "报名", answer: "请提供名字电话",
    notice: "{姓名}面试通知", group_format: "{姓名} {手机号}", followup: "方便来吗", reviewed: true,
  };
  const original = await call(platform, "templates", "POST", draft);
  await call(author, "templates", "POST", draft, 409);
  await call(author, "templates/" + original.id, "PUT", { published: false }, 404);
  const own = { ...draft, name: "流水线", media_id: asset.id, media_sha256: asset.sha256 };
  await call(author, "templates", "POST", { ...own, reviewed: false }, 422);
  const first = await call(author, "templates", "POST", own);
  expect((await call(author, "templates", "POST", own)).version).toBe(2);
  await upload(author, "later-private-replacement");
  await call(author, "templates", "POST", own, 409);
  await app.close();
  app = buildServer();
  const catalog = await call(reader.token, "templates");
  expect(catalog.can_publish).toBe(false);
  expect(catalog.items[0]).toMatchObject({ can_version: false, can_manage: false });
  expect(JSON.stringify(catalog)).not.toMatch(/publisher_enterprise_id|media_snapshot|storage_path|test-owner/);
  await call(reader.token, "templates", "POST", own, 403);
  const route = "templates/" + first.id;
  await call(reader.token, route, "PUT", { published: false }, 403);
  const db = business(reader.id);
  const id = db
    .prepare("INSERT INTO service_positions(position_name,status,data_json) VALUES ('甲岗','enabled',?)")
    .run(JSON.stringify({ wage_text: "20元", interview_points: [{ name: "南门", address: "南路", lat: 23, lng: 113 }] }))
    .lastInsertRowid;
  db.close();
  await call(reader.token, route + "/install", "POST", { position_id: id });
  const file = await app.inject({
    url: "/api/v1/agent/media/" + encodeURIComponent("模板-" + id + "-work.jpg"),
    headers: { authorization: "Bearer " + reader.token },
  });
  expect(file.body).toBe("reviewed");
  await call(author, route, "PUT", { published: false });
  expect((await call(reader.token, "templates")).items).toHaveLength(2);
  expect((await call(author, "templates")).items).toHaveLength(3);
  const setting = "enterprises/" + created.id;
  await call(author, setting, "PUT", { can_publish_templates: true }, 403);
  await call(platform, setting, "PUT", { can_publish_templates: false });
  expect((await call(author, "templates")).can_publish).toBe(false);
  expect((await call(author, "templates")).items).toHaveLength(1);
  await call(author, "templates", "POST", own, 403);
  await call(author, route, "PUT", { published: true }, 403);
  await call(platform, route, "PUT", { published: true });
  expect((await call(reader.token, "templates")).items).toHaveLength(1);
  expect((await call(platform, "templates")).items).toContainEqual(expect.objectContaining({ id: first.id, published: 1, can_install: false }));
  await call(reader.token, route + "/install", "POST", { position_id: id }, 404);
  await call(platform, setting, "PUT", { can_publish_templates: true });
  expect((await call(reader.token, "templates")).items).toHaveLength(3);
  await call(platform, setting, "PUT", { active: false });
  await call(reader.token, route + "/install", "POST", { position_id: id }, 404);
  expect((await call(reader.token, "templates/installed/" + id)).formats.notice).toBe(draft.notice);
  await call(platform, setting, "PUT", { active: true });
  expect((await call(author, "templates")).can_publish).toBe(true);
});

it("installs a reviewed public version once into a blank position and preserves local edits after delisting", async () => {
  const alpha = await company("alpha");
  const beta = await company("beta");
  const draft = {
    name: "工厂",
    notice: "{姓名}请来面试",
    group_format: "{姓名}{手机号}",
    persona: "招聘老师",
    opening: "{岗位}，{工资}",
    question: "怎么报名",
    answer: "请提供姓名和电话",
    followup: "方便来面试吗",
    reviewed: true,
  };
  await call(alpha.token, "templates", "POST", draft, 403);
  const tpl = await call(platform, "templates", "POST", draft);
  const db = business(alpha.id);
  try {
    const id = db
      .prepare("INSERT INTO service_positions(position_name,status,data_json) VALUES ('甲岗','enabled',?)")
      .run(
        JSON.stringify({
          wage_text: "20元",
          interview_points: [{ name: "北门", address: "区一号", lat: 23, lng: 113 }],
        }),
      ).lastInsertRowid;
    const route = "templates/" + tpl.id + "/install";
    await call(beta.token, route, "POST", { position_id: id }, 422);
    await call(alpha.token, route, "POST", { position_id: id });
    await call(alpha.token, route, "POST", { position_id: id }, 409);
    expect((await call(alpha.token, "templates/installed/" + id)).formats.notice).toBe(draft.notice);
    const flow = await call(alpha.token, "agent-flow?position_id=" + id);
    expect(flow.nodes[0].parts.map((part: { kind: string }) => part.kind)).toEqual(["text", "location"]);
    expect(
      db.prepare("SELECT kind,content FROM position_opening WHERE position_id=? ORDER BY seq").all(id),
    ).toMatchObject([{ kind: "text", content: "甲岗，20元" }, { kind: "location" }]);
    db.prepare("UPDATE agent_persona SET content='本地改动' WHERE position_id=?").run(id);
    await call(platform, "templates/" + tpl.id, "PUT", { published: false });
    expect((await call(alpha.token, "templates")).items).toHaveLength(0);
    expect(db.prepare("SELECT content FROM agent_persona WHERE position_id=?").get(id)?.content).toBe("本地改动");
  } finally {
    db.close();
  }
});

it("isolates the recruitment home, queue totals and archive links by enterprise and recruiter", async () => {
  const alpha = await company("alpha");
  const beta = await company("beta");
  const code = "WORKBENCH-ACCOUNT";
  app.db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES (?,'enabled',?)")
    .run("Test", JSON.stringify({ device_code: code, observe_only: true }));
  const device = new DeviceBridgeStore(app.db).pair(code);
  await call(platform, "enterprises/" + alpha.id + "/accounts", "POST",
    { device_code: code, name: "松下招聘", expires_on: "2099-01-01" });
  const alias = (await call(alpha.token, "agent/devices")).items[0].device_code;
  const bridge = "bridge/devices/" + code;
  await call(device, bridge + "/heartbeat", "POST", { state: "online", account_id: "123" });
  const session = "S:123_456";
  await call(device, bridge + "/inbound", "POST",
    { event_id: "workbench-inbound", contact_id: session, nickname: "。", content: "报名" });

  const endpoint = "agent/recruitment-home";
  const earlier = await call(alpha.token, endpoint);
  expect(earlier).toMatchObject({ incomplete: 1, pending: 0, new_today: 1 });
  expect(earlier.trend).toHaveLength(7);
  const now = Date.now();
  await call(device, bridge + "/reply-queue/sync", "POST", {
    account_id: "123", epoch: "workbench", sequence: 1, observed_at: now, total: 1, executable: 1,
    items: [{ conv_id: session, message_id: "x", version: "v1", state: "pending", queued_at: now, nickname: "。" }],
  });
  const alphaDb = business(alpha.id);
  try {
    alphaDb.prepare("INSERT INTO cities(id,city_name) VALUES(1,'测试城市')").run();
    alphaDb.prepare(`INSERT INTO service_positions(id,city_id,position_name,status,data_json)
      VALUES (500,1,'测试岗位','enabled',?)`).run(JSON.stringify({
        interview_points: [{ name: "正门", address: "正门地址" }],
        interview_extra_slots: [{ date: new Date(Date.parse(earlier.date) + 86_400_000).toISOString().slice(0, 10),
          start: "12:00", end: "12:30", point: "正门" }],
      }));
    alphaDb.prepare(`INSERT INTO agent_archive(session_key,position_id,name,phone,interview_date,interview_time,interview_confirmed)
      VALUES (?,500,'测试候选人','13800000000',?,'12:00',1)`).run(session, earlier.date);
    alphaDb.prepare(`INSERT INTO bridge_commands(id,device_code,customer_id,contact_id,content,idempotency_key,kind,created_at)
      VALUES ('workbench-group',?,1,'R:fixture','','group-notify:' || ?,'group-notify',?)`).run(alias,session,now);
    alphaDb.prepare(`INSERT INTO agent_multi_applicants(device_code,account_id,session_key,position_id,name,phone,
      interview_date,interview_time,admitted_at) VALUES (?,'123',?,500,'同行报名','13900000000',?,'12:00',?)`)
      .run(alias,session,earlier.date,now);
  } finally { alphaDb.close(); }

  const result = await call(alpha.token, endpoint);
  expect(result).toMatchObject({ incomplete: 0, pending: 1, group: 2, interviews_today: 2, new_today: 1 });
  expect(result.tasks).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "。", device_code: alias, customer_id: expect.any(Number), label: "等待回复" }),
    expect.objectContaining({ name: "测试候选人", registration: session, label: "报名群名单待发送" }),
    expect.objectContaining({ name: "同行报名", registration: session, label: "报名群名单未入队" }),
  ]));
  expect(result.slots).toEqual(expect.arrayContaining([expect.objectContaining({ extra: true, position_id: 500, count: 0 })]));
  expect(JSON.stringify(result)).not.toContain("13800000000");
  expect(await call(beta.token, endpoint)).toMatchObject({ accounts: [], tasks: [], slots: [], interviews_today: 0 });
  expect((await call(beta.token, "agent/archive/list")).items).toEqual([]);
  await call(beta.token, endpoint + "?device_code=" + alias, "GET", undefined, 403);
  expect((await call(platform, endpoint)).accounts.map((row: {code:string}) => row.code)).not.toContain(alias);
  const listing = await call(platform, "enterprises");
  expect(listing.items.find((row: {id:number}) => row.id === alpha.id)).toMatchObject({ available: true, service: { pending: 1, replies: 1, incomplete: 0 },
    accounts: [expect.objectContaining({ connection: "online", reception: "paused" })] });
  expect(JSON.stringify(listing)).not.toContain("测试候选人");
  expect(result.slots).toContainEqual(expect.objectContaining({ date: earlier.date, count: 2 }));
  const ledger = business(alpha.id);
  try {
    const customer = ledger.prepare("SELECT customer_id FROM agent_conversations WHERE device_code=?").get(alias)!.customer_id;
    const control = "agent/conversations/" + customer + "/reset-disqualified?device_code=";
    await call(device, control + code, "PUT");
    await call(device, control + alias, "PUT", undefined, 403);
    await call(beta.token, control + alias, "PUT", undefined, 403);
    ledger.exec("DELETE FROM bridge_commands WHERE id='workbench-group'");
    ledger.prepare(`INSERT INTO bridge_commands(id,device_code,customer_id,contact_id,content,idempotency_key,
      kind,created_at,status,message_id,receipt_at)
      SELECT 'companion',device_code,1,'R:fixture','','applicant-group-notify:'||id,'group-notify',?,'succeeded','R:fixture:1',?
      FROM agent_multi_applicants`).run(now,now);
    ledger.exec("UPDATE agent_multi_applicants SET command_id='companion'");
    const missing = await call(alpha.token, endpoint);
    expect(missing).toMatchObject({ group: 1, interviews_today: 2 });
    expect(missing.tasks).toContainEqual(expect.objectContaining({ name: "测试候选人", label: "报名群名单未入队" }));
    ledger.prepare(`INSERT INTO bridge_commands(id,device_code,customer_id,contact_id,content,idempotency_key,created_at,status)
      VALUES ('legacy',?,1,'R:fixture','','group-notify:'||?,?,'failed')`).run(alias,session,now);
    expect((await call(alpha.token, endpoint)).tasks).toContainEqual(expect.objectContaining({ label: "报名群名单发送失败" }));
    ledger.exec("UPDATE bridge_commands SET status='succeeded',simulated=1,receipt_at=1,message_id='R:fixture:2' WHERE id='legacy'");
    expect((await call(alpha.token, endpoint)).group).toBe(1);
    ledger.exec("UPDATE bridge_commands SET simulated=0,message_id='R:other:2' WHERE id='legacy'");
    expect((await call(alpha.token, endpoint)).group).toBe(1);
    ledger.exec("UPDATE bridge_commands SET message_id='R:fixture:2' WHERE id='legacy'");
    expect((await call(alpha.token, endpoint)).group).toBe(0);
    ledger.prepare(`INSERT INTO appointment_dispatch(id,device_code,account_id,archive_key,conversation_id,group_id,remark,
      source_json,config_json,remark_command_id,verified_at,created_at)
      VALUES ('dispatch',?,'123',?,?,'R:fixture','',?,'{}','remark',?,?)`)
      .run(alias,session,session,JSON.stringify({ position: 500, date: earlier.date, time: "12:00", phone: "13800000000" }),now,now);
    expect((await call(alpha.token, endpoint)).tasks).toContainEqual(expect.objectContaining({ label: "面试通知未入队" }));
    ledger.prepare(`INSERT INTO bridge_commands(id,device_code,customer_id,contact_id,content,idempotency_key,kind,
      created_at,status,attachment_json,message_id,receipt_at)
      VALUES ('notice',?,?,?,'','appointment-notice:dispatch','appointment_notice',?,'succeeded',?,?,?)`)
      .run(alias,customer,session,now,JSON.stringify({location_card:"missing"}),session + ":1",now);
    ledger.exec("UPDATE appointment_dispatch SET notice_command_id='notice'");
    expect((await call(alpha.token, endpoint)).tasks).toContainEqual(expect.objectContaining({ label: "面试定位卡未入队" }));
    ledger.exec("UPDATE agent_archive SET interview_time='13:30'");
    expect(await call(alpha.token, endpoint)).toMatchObject({ group: 1, interviews_today: 1 });
    ledger.exec("UPDATE agent_archive SET interview_confirmed=0");
    expect(await call(alpha.token, endpoint)).toMatchObject({ group: 0, interviews_today: 0 });
  } finally { ledger.close(); }

  const recruiter = await call(alpha.token, "auth/users", "POST", {
    username: "worker", password, role: "recruiter", scopes: [{ type: "city", id: "1" }],
  });
  const worker = await login("alpha/worker");
  await call(worker, endpoint + "?device_code=" + alias, "GET", undefined, 403);
  expect((await call(worker, "agent/archive/list")).items).toEqual([]);
  const scoped = business(alpha.id);
  try {
    scoped.prepare("INSERT INTO user_scope_assignments(user_id,scope_type,scope_id) VALUES (?,'device',?)").run(recruiter.id,alias);
  } finally { scoped.close(); }
  expect((await call(worker, endpoint + "?device_code=" + alias)).pending).toBe(1);
  expect((await call(worker, "agent/archive/list")).items).toEqual([
    expect.objectContaining({ session_key: session, position_id: 500 }),
  ]);
});

it("rotates device credentials atomically, preserves the original chat and requires the original login", async () => {
  const alpha = await company("alpha");
  const beta = await company("beta");
  const pair = (code: string) => {
    app.db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES (?,'enabled',?)")
      .run(code, JSON.stringify({ device_code: code, observe_only: true }));
    return new DeviceBridgeStore(app.db).pair(code);
  };
  const old = pair("FIRST-PC");
  const fresh = pair("NEXT-PC");
  const oldPath = "bridge/devices/FIRST-PC/";
  const nextPath = "bridge/devices/NEXT-PC/";
  const base = "enterprises/" + alpha.id + "/accounts";
  await call(platform, base, "POST", { device_code: "FIRST-PC", name: "招聘一号" });
  const alias = (await call(alpha.token, "agent/devices")).items[0].device_code;
  const path = base + "/" + alias + "/handover";
  const online = { state: "online", account_id: "123" };
  await call(old, oldPath + "heartbeat", "POST", online);
  await call(old, oldPath + "inbound", "POST", { event_id: "first", contact_id: "S:123_456", nickname: "。", content: "我要报名" });
  const businessDb = business(alpha.id);
  businessDb.prepare(`INSERT INTO bridge_commands(id,device_code,customer_id,contact_id,content,idempotency_key,status,created_at)
    VALUES ('inflight',?,1,'S:123_456','test','inflight','claimed',?),('waiting',?,1,'S:123_456','test','waiting','queued',?)`)
    .run(alias, Date.now(), alias, Date.now());
  businessDb.close();
  const detach = { action: "detach", binding_version: 0 };
  const replace = { action: "replace", device_code: "NEXT-PC", binding_version: 1 };
  await call(alpha.token, path, "PUT", detach, 403);
  await call(platform, path.replace("enterprises/" + alpha.id, "enterprises/" + beta.id), "PUT", detach, 409);
  await call(platform, path, "PUT", { ...replace, device_code: "missing", binding_version: 0 }, 409);
  await call(old, oldPath + "config");
  expect(await call(platform, path, "PUT", detach)).toMatchObject({ paused: true, detached: true, stopped: 2 });
  await call(old, oldPath + "config", "GET", undefined, 401);
  await call(platform, path, "PUT", detach, 409);
  const ai = "agent/devices/" + alias + "/ai-control";
  await call(alpha.token, ai, "PUT", { paused: false }, 409);
  const snapshot = business(alpha.id);
  expect(snapshot.prepare("SELECT status FROM bridge_commands WHERE id='inflight'").get()?.status).toBe("unknown");
  expect(snapshot.prepare("SELECT status FROM bridge_commands WHERE id='waiting'").get()?.status).toBe("failed");
  snapshot.close();
  await call(platform, path, "PUT", replace);
  await call(platform, path, "PUT", replace, 409);
  expect(await call(fresh, "agent/devices/NEXT-PC/verify-code")).toEqual({ available: false });
  await app.close();
  app = buildServer();
  await call(old, oldPath + "config", "GET", undefined, 401);
  await call(fresh, nextPath + "config");
  await call(fresh, nextPath + "heartbeat", "POST", { state: "scanning" });
  await call(fresh, nextPath + "heartbeat", "POST", { state: "online" }, 409);
  await call(fresh, nextPath + "heartbeat", "POST", { state: "online", account_id: "456" }, 409);
  await call(fresh, nextPath + "claim", "POST", {}, 403);
  await call(alpha.token, ai, "PUT", { paused: false }, 409);
  await call(fresh, nextPath + "heartbeat", "POST", online);
  expect((await call(fresh, nextPath + "claim", "POST", {})).command).toBeNull();
  expect((await call(alpha.token, "agent/devices")).items).toMatchObject([{ device_code: alias, paused: true }]);
  expect(JSON.stringify(await call(alpha.token, "agent/conversations?device_code=" + alias))).toContain("我要报名");
  expect((await call(platform, "enterprises")).available).toHaveLength(0);
  const direct = pair("THIRD-PC");
  await call(platform, path, "PUT", { action: "replace", device_code: "THIRD-PC", binding_version: 2 });
  await call(fresh, nextPath + "config", "GET", undefined, 401);
  await call(direct, "bridge/devices/THIRD-PC/heartbeat", "POST", online);
  await call(alpha.token, ai, "PUT", { paused: false });
  await call(direct, "bridge/devices/THIRD-PC/heartbeat", "POST", { ...online, account_id: "456" }, 409);
  expect((await call(direct, "bridge/devices/THIRD-PC/config")).ai_paused).toBe(true);
});

it("grants direct publication only to the existing internal enterprise during upgrade", () => {
  const db = new DatabaseSync(":memory:");
  const apply = (file: string) => db.exec(readFileSync(path.join("src/db/migrations", file), "utf8"));
  try {
    apply("097_enterprises.sql");
    apply("098_template_publishers.sql");
    db.exec(`INSERT INTO enterprise(slug,name,directory,can_publish_templates)
      VALUES ('yongcheng','永城','first',1),('another','永城','second',1);
      INSERT INTO published_template(name,version,content,publisher_enterprise_id)
      VALUES ('internal',1,'{}',1),('external',1,'{}',2),('platform',1,'{}',NULL);`);
    apply("100_enterprise_handover_review.sql");
    expect(db.prepare("SELECT id FROM enterprise WHERE direct_publish=1").all()).toEqual([{ id: 1 }]);
    expect(db.prepare("SELECT published,review_status FROM published_template ORDER BY id").all()).toEqual([
      { published: 1, review_status: "approved" },
      { published: 0, review_status: "pending" },
      { published: 1, review_status: "approved" },
    ]);
  } finally {
    db.close();
  }
});

it("requires platform approval for external publishers and binds the decision to one immutable version", async () => {
  const author = await company("yongcheng");
  const reader = await company("reader");
  await call(platform, "enterprises/" + author.id, "PUT", { can_publish_templates: true });
  const media = await call(author.token, "media", "POST", {
    name: "demo.jpg", kind: "image", data_base64: Buffer.from("original").toString("base64"),
  });
  const draft = {
    name: "招聘示范", persona: "招聘老师", opening: "{岗位}，{工资}", question: "报名", answer: "姓名电话",
    notice: "{姓名}面试通知", group_format: "{姓名} {手机号}", followup: "方便来吗", reviewed: true,
    media_id: media.id, media_sha256: media.sha256, direct_publish: true, review_status: "approved",
  };
  const first = await call(author.token, "templates", "POST", draft);
  const route = "templates/" + first.id;
  expect(first.review_status).toBe("pending");
  expect((await call(reader.token, "templates")).items).toHaveLength(0);
  await call(author.token, route, "PUT", { published: true }, 404);
  await call(author.token, route + "/review", "PUT", { decision: "approved" }, 403);
  await call(reader.token, route + "/review-media", "GET", undefined, 403);
  const mediaResponse = await app.inject({ url: "/api/v1/" + route + "/review-media", headers: { authorization: "Bearer " + platform } });
  expect(mediaResponse.body).toBe("original");
  await call(reader.token, route + "/install", "POST", { position_id: 1 }, 404);
  await call(platform, route + "/review", "PUT", { decision: "returned" });
  await call(platform, route + "/review", "PUT", { decision: "approved" }, 409);
  expect((await call(author.token, "templates")).items[0].review_status).toBe("returned");
  const second = await call(author.token, "templates", "POST", draft);
  await call(platform, "templates/" + second.id + "/review", "PUT", { decision: "approved" });
  const catalog = await call(reader.token, "templates");
  expect(catalog.items).toMatchObject([{ id: second.id, can_install: true, review_status: "approved" }]);
  expect(catalog.items[0]).not.toHaveProperty("publisher");
  expect(app.db.prepare("SELECT count(*) n FROM admin_audit_logs WHERE action='template.reviewed'").get()?.n).toBe(2);
});

it("collects complete pairs before confirmation, preserves employers and scopes live platform totals", async () => {
  const alpha = await company("alpha");
  const beta = await company("beta");
  const endpoint = "agent/talent/search";
  const search = (token: string, body = {}) => call(token, endpoint, "POST", body);
  const first = business(alpha.id);
  const second = business(beta.id);
  try {
    first.exec("INSERT INTO cities(id,city_name) VALUES(1,'测试城市')");
    const worker = await call(alpha.token, "auth/users", "POST", {
      username: "worker", password, role: "recruiter", scopes: [{ type: "city", id: "1" }],
    });
    const workerToken = await login("alpha/worker");
    for (const db of [first, second]) {
      db.exec(`INSERT INTO factories(id,factory_name) VALUES (701,'南厂'),(702,'北厂');
        INSERT INTO service_positions(id,position_name,factory_id) VALUES (701,'普工',701),(702,'包装',702),(703,'未确定',NULL);
        INSERT INTO agent_conversations(device_code,customer_id,nickname,external_conversation_id)
          VALUES ('a',1,'。','S:11_22'),('b',2,'。','S:11_33');
        INSERT INTO agent_archive(session_key,name,position_id) VALUES ('S:11_22','测试甲',701);`);
    }
    first.prepare("INSERT INTO user_scope_assignments(user_id,scope_type,scope_id) VALUES (?,'device','a')").run(worker.id);
    expect((await search(alpha.token)).total).toBe(0);
    first.exec("UPDATE agent_archive SET phone='+86 138-0000-0001'");
    const one = await search(alpha.token);
    expect(one.items).toHaveLength(1);
    expect(one.items[0]).toMatchObject({ name: "测试甲", phone: "13800000001", history: [{factory:"南厂"}] });
    expect(one).not.toHaveProperty("sources");
    expect(one.items[0]).not.toHaveProperty("enterprise_id");
    expect((await search(beta.token)).items).toEqual([]);
    first.prepare(`INSERT INTO agent_multi_applicant_drafts
        (device_code,account_id,session_key,position_id,people_json,last_turn_id,updated_at)
        VALUES ('a','11','S:11_22',701,?,'1',?)`)
      .run(JSON.stringify([{name:"测试甲",phone:"13800000001"}, {name:"测试乙",phone:"13800000002"}, {name:"缺号码"}]),Date.now());
    expect((await search(workerToken)).total).toBe(2);
    first.exec(`UPDATE agent_archive SET position_id=702,interview_date='2027-02-02';
      INSERT INTO agent_archive(session_key,position_id,name,phone)
        VALUES ('S:11_33',703,'测试丙','13800000003'),('R:group',701,'群聊','13800000004');
      UPDATE agent_conversations SET name='测试乙',phone='13800000002',factory_name='北厂' WHERE device_code='b';`);
    expect((await search(alpha.token)).total).toBe(2);
    first.exec("UPDATE service_positions SET factory_id=702 WHERE id=703");
    expect((await search(alpha.token)).total).toBe(3);
    expect((await search(workerToken, {keyword:"测试乙",factory:"北厂"})).total).toBe(0);
    expect((await search(workerToken, {keyword:"0001"})).items[0].history).toHaveLength(2);
    second.exec("UPDATE agent_archive SET phone='13800000001'");
    await call(alpha.token, endpoint, "POST", {enterprise_id:beta.id}, 403);
    await call(workerToken, endpoint, "POST", {enterprise_id:0}, 403);
    const overview = await search(platform, {keyword:"测试甲"});
    expect(overview.total).toBe(2);
    expect(overview.items.map((person: {enterprise_id:number}) => person.enterprise_id)).toEqual([alpha.id,beta.id]);
    const next = await search(platform, {keyword:"测试甲",page_size:1,page:2});
    expect(next.items).toMatchObject([{enterprise_id:beta.id}]);
    expect((await search(platform, {enterprise_id:beta.id})).total).toBe(1);
    expect(app.db.prepare("SELECT count(*) n FROM talent_registrations WHERE name='测试甲'").get()?.n).toBe(0);
    second.exec("UPDATE agent_archive SET phone='13900000009'");
    expect((await search(platform, {enterprise_id:beta.id})).items[0].phone).toBe("13900000009");
    expect((await search(alpha.token, {keyword:"13900000009"})).total).toBe(0);
    await call("",endpoint,"POST",{},403);
    app.db.prepare("INSERT INTO enterprise(slug,name,directory) VALUES ('broken','异常测试',?)").run("a".repeat(36));
    expect(await search(platform, {keyword:"测试甲"})).toMatchObject({total:2,unavailable:["异常测试"]});
  } finally {
    first.close();
    second.close();
  }
  await app.close();
  app = buildServer();
  expect((await search(alpha.token)).total).toBe(3);
});

it("tracks manual and Dify entries and excludes test data", async () => {
  const endpoint = "agent/talent/search";
  const search = (keyword: string) => call(platform,endpoint,"POST",{keyword,enterprise_id:0});
  const db = app.db;
  db.exec(`INSERT INTO factories(id,factory_name) VALUES (81101,'示例工厂');
    INSERT INTO service_positions(id,position_name,factory_id) VALUES (81101,'验收岗位',81101);
    INSERT INTO agent_archive(session_key,name,phone,position_id,talent_device_code)
      VALUES ('S:1_2','验收模拟','13812345678',81101,''), ('S:1_3','验收信息不全','138****0000',81101,'test');
    INSERT INTO dify_recruitment_state(identity,position_id,draft_json,talent_device_code)
      VALUES ('live',81101,'{"name":"验收报名","phone":"13800000005"}','demo'),
        ('preview',81101,'{"name":"验收模拟","phone":"13800000006"}','');`);
  expect((await search("验收")).items).toMatchObject([{name:"验收报名"}]);
  db.exec("UPDATE dify_recruitment_state SET draft_json='{}' WHERE identity='live'");
  await call(platform, "agent/archive/manual", "POST", {
    name:"验收人工",phone:"13800000005",position_id:81101,interview_date:"2027-02-02",
  });
  expect((await search("验收")).total).toBe(2);
  expect((await search("验收模拟")).total).toBe(0);
});
