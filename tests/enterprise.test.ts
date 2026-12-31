import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildServer } from "../src/server.js";
import { DeviceBridgeStore } from "../src/modules/messaging/device-bridge.js";
import { fullImport } from "../src/template-snapshot.js";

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
  await call(device, bridge + "/heartbeat", "POST", {state:"online", account_id:"12345231"}, 409);
  const conflict = (await call(alpha.token, "agent/devices")).items[0];
  expect(conflict).toMatchObject({online:false,paused:true,reply_ready:false,
    reception:{block:{reason:"identity_conflict",observed_tail:"5231"}}});
  expect(JSON.stringify(conflict)).not.toContain("12345231");
  expect(conflict.windows_runtime).toBeUndefined();
  expect((await call(device, route)).recipient_bindings_account_id).toBe("test-account");
  await call(device, bridge + "/heartbeat", "POST", {state:"online", account_id:"test-account"});
  expect((await call(alpha.token, "agent/devices")).items[0]).toMatchObject({paused:true,reception:{block:null}});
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

it("previews only local position text and public opening media, then installs the reviewed copy", async () => {
  const author = await company("importer");
  const reader = await company("recipient");
  const permission = "enterprises/" + author.id;
  const preview = "templates/import/98765";
  await call(author.token, preview, "GET", undefined, 403);
  await call(platform, permission, "PUT", { can_publish_templates: true });
  await call(platform, preview, "GET", undefined, 404);
  await call(await login("local-recruiter"), preview, "GET", undefined, 403);
  const media = await call(author.token, "media", "POST", {
    name: "车间.jpg", kind: "image", data_base64: Buffer.from("public").toString("base64"),
  });
  const db = business(author.id);
  try {
    db.prepare("INSERT INTO service_positions(id,position_name,status,data_json) VALUES (98765,'装配工','enabled',?)")
      .run(JSON.stringify({ base_sections: { salary_detail: "22元/时" }, contact_name: "张老师", private_key: "secret" }));
    db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES ('招聘专机','enabled',?)")
      .run(JSON.stringify({ device_code: "device-private", agent_position_id: 98765, group_chat: "R:12345",
        group_name: "南站内部群", appointment_notice_template: "{姓名}请到{面试地址}，联系张老师 138-1234-5678",
        appointment_group_template: "南站内部群 {姓名} {手机号} {岗位}" }));
    db.exec(`INSERT INTO agent_persona(position_id,content) VALUES (98765,'招聘顾问，企微：wxid_secret。device-private，加我微信是abcPRIVATE');
      INSERT INTO position_opening(position_id,seq,kind,content,media_name) VALUES
        (98765,1,'text','装配工，22元/时，微信：abc_123',''),
        (98765,2,'location','{}',''),
        (98765,3,'text','欢迎报名，https://example.org/private',''),
        (98765,4,'video','','私有.mp4'),
        (98765,5,'image','','车间.jpg');
      INSERT INTO kb_faq(scope_level,scope_position_id,question,answer,priority) VALUES
        ('position',98765,'宿舍在哪','错误问答',50),
        ('position',98765,'怎么报名','发姓名和手机号，a@secret.org',1);
      INSERT INTO recontact_rules(position_id,stage,enabled,wait_minutes,start_minute,end_minute,parts_json,second_round_json)
        VALUES (98765,'interview_invite',1,30,540,1260,'[{"kind":"text","value":"今天方便吗"}]',
          '{"parts":[{"kind":"text","value":"明天方便吗"}]}')`);
    db.prepare("INSERT INTO media_assets(name,kind,sha256,storage_path,bytes,status,position_id) VALUES ('私有.mp4','video',?,'private',1,'enabled',98765)")
      .run("a".repeat(64));
  } finally { db.close(); }
  const result = await call(author.token, preview);
  expect(result.name).toBe("装配工");
  expect(result.draft).toMatchObject({
    persona: expect.stringContaining("招聘顾问"), opening: expect.stringContaining("{岗位}，{工资}"),
    question: "怎么报名", answer: expect.stringContaining("发姓名和手机号"),
    notice: expect.stringContaining("{姓名}请到{面试地址}"), group_format: "{姓名} {手机号} {岗位}",
    followup: "今天方便吗", followup_second: "明天方便吗",
  });
  expect(result.draft.opening).toContain("欢迎报名");
  expect(result.media).toEqual({ id: media.id, name: media.name, sha256: media.sha256 });
  expect(JSON.stringify(result)).not.toMatch(/张老师|138|secret|device-private|内部群|招聘专机|12345|abc_123|abcPRIVATE|私有|example|错误问答|storage_path/);
  expect((await call(platform, "templates")).items).toHaveLength(0);
  const body = { name: result.name, ...result.draft, media_id: media.id, media_sha256: media.sha256, reviewed: true };
  await call(author.token, "templates", "POST", { ...body, followup_second: "微信号：secret" }, 422);
  await call(author.token, "templates", "POST", { ...body, answer: "1 3 8 0 0 0 0 0 0 0 0" }, 422);
  await call(author.token, "templates", "POST", { ...body, reviewed: false }, 422);
  const template = await call(author.token, "templates", "POST", body);
  expect(template.review_status).toBe("pending");
  expect((await call(reader.token, "templates")).items).toHaveLength(0);
  await call(platform, "templates/" + template.id + "/review", "PUT", { decision: "approved" });
  const destination = business(reader.id);
  try {
    destination.prepare("INSERT INTO service_positions(id,position_name,status,data_json) VALUES (98765,'新岗','enabled',?)")
      .run(JSON.stringify({ wage_text: "25元", interview_points: [{ name: "西门", address: "西路", lat: 23, lng: 113 }] }));
    await call(platform, "enterprises/" + reader.id, "PUT", { can_publish_templates: true });
    const empty = await call(reader.token, preview);
    expect(empty).toMatchObject({ name: "新岗", draft: { persona: "", opening: "" }, media: null });
    await call(reader.token, "templates/" + template.id + "/install", "POST", { position_id: 98765 });
    expect(destination.prepare("SELECT content FROM position_opening WHERE position_id=98765 AND seq=1").get()?.content).toContain("新岗，25元");
    expect(destination.prepare("SELECT second_round_json FROM recontact_rules WHERE position_id=98765").get()?.second_round_json).toContain("明天方便吗");
  } finally { destination.close(); }
  await call(platform, permission, "PUT", { can_publish_templates: false });
  await call(author.token, preview, "GET", undefined, 403);
  await call(author.token, "templates", "POST", body, 403);
});

it("flags conflicting account formats and reads only enabled scheduled interview text", async () => {
  const db = app.db;
  db.exec(`INSERT INTO service_positions(id,position_name,status,data_json) VALUES (98765,'检验员','enabled','{}');
    INSERT INTO recontact_rules(position_id,stage,enabled,wait_minutes,start_minute,end_minute,parts_json,schedule_json)
    VALUES (98765,'interview_invite',1,30,540,1260,'[]','{"rounds":[
      {"enabled":false,"mode":"after","wait_minutes":10,"text":"旧轮次"},
      {"enabled":true,"mode":"after","wait_minutes":30,"text":"还考虑吗"},
      {"enabled":true,"mode":"next_day","wait_minutes":1440,"text":"可以安排面试吗"}]}')`);
  for (const code of ["device-one", "device-two"]) {
    db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES (?,'enabled',?)").run(code,
      JSON.stringify({ device_code: code, position_id: 98765, appointment_notice_template: "{姓名}" + code,
        appointment_group_template: "{姓名} {手机号}" }));
  }
  const result = await call(platform, "templates/import/98765");
  expect(result.draft).toMatchObject({ notice: "", group_format: "{姓名} {手机号}", followup: "还考虑吗", followup_second: "可以安排面试吗" });
  expect(result.notes.join("")).toContain("多个账号");
  db.exec("UPDATE service_positions SET status='disabled' WHERE id=98765");
  await call(platform, "templates/import/98765", "GET", undefined, 404);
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
  expect(earlier.substantive_today).toBe(1);
  expect(earlier.sync_issues).toEqual([{ code: alias, reason: "missing" }]);
  await call(beta.token, "agent/status/dashboard?device_code=" + alias, "GET", undefined, 403);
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
    const seconds = Math.floor(now / 1000);
    const items = [
      { conv_id: session, state: "held", queued_at: seconds },
      { conv_id: "S:123_457", state: "unknown", queued_at: now - 86400000 },
      { conv_id: "S:123_458", state: "waiting", queued_at: now },
    ].map(item => ({ ...item, message_id: "x", version: "v2", nickname: "。" }));
    await call(device, bridge + "/reply-queue/sync", "POST", {
      account_id: "123", epoch: "workbench", sequence: 2, observed_at: now, total: 3, executable: 0, items,
    });
    ledger.prepare(`INSERT INTO agent_execution_trace(trace_id,device_code,session_key,status,delivery_status,reply_json)
      VALUES ('vid',?,?,'succeeded','unknown','{"messages":[{"type":"video"}]}')`).run(alias,session);
    const review = await call(alpha.token, endpoint + "?device_code=" + alias);
    expect(review).toMatchObject({ pending: 0, incomplete: 0, history_total: 1, sync_issues: [] });
    expect(review.history).toMatchObject([{ at: now - 86400000, label: "回复结果待核对" }]);
    expect(review.tasks).toEqual(expect.arrayContaining([
      expect.objectContaining({ at: seconds * 1000, label: "会话待核对" }),
      expect.objectContaining({ at: now, label: "等待恢复" }),
      expect.objectContaining({ label: "视频发送结果待核对" }),
      expect.objectContaining({ label: "面试安排待确认" }),
    ]));
    expect((await call(platform, "enterprises")).items.find((row: {id:number}) => row.id === alpha.id).service.replies).toBe(0);
    ledger.exec("UPDATE agent_conversations SET takeover=1");
    await call(device, bridge + "/reply-queue/sync", "POST", {
      account_id: "123", epoch: "workbench", sequence: 3, observed_at: now, total: 2, executable: 1,
      items: [{ ...items[0], state: "pending" }],
    });
    expect(await call(alpha.token, endpoint)).toMatchObject({
      pending: 0, incomplete: 1, sync_issues: [{ code: alias, reason: "truncated" }],
    });
    ledger.exec("UPDATE agent_conversations SET takeover=0");
    ledger.exec("UPDATE agent_messages SET wecom_inbound_id='x',created_at=datetime('now','-1 minute') WHERE direction='inbound'");
    ledger.prepare(`INSERT INTO agent_messages(device_code,customer_id,direction,status,source_event_id)
      VALUES (?,?,'outbound','sent','later')`).run(alias,customer);
    ledger.prepare(`INSERT INTO bridge_outbound(device_code,event_id,contact_id,content_hash,source_event_id)
      VALUES (?,'observed',?,'test','later')`).run(alias,session);
    const later = await call(alpha.token, endpoint);
    expect(later.pending).toBe(0);
    expect(later.tasks).toContainEqual(expect.objectContaining({ label: "已有后续发送，待核对" }));
    ledger.exec("DELETE FROM bridge_outbound WHERE event_id='observed'");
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

it("keeps incomplete sources distinct and computes conflicts inside the visible account scope before search", async () => {
  const tenant = await company("scope");
  const db = business(tenant.id);
  const endpoint = "agent/talent/search";
  const issues = (token: string, keyword = "") => call(token,endpoint,"POST",{view:"issues",keyword});
  try {
    db.exec(`INSERT INTO agent_devices(device_name,status,data_json) VALUES ('本账号','enabled','{"device_code":"a"}')`);
    await call(tenant.token, "auth/users", "POST", {
      username:"staff",password,role:"recruiter",scopes:[{type:"device",id:"a"}],
    });
    const staff = await login("scope/staff");
    db.exec(`INSERT INTO agent_conversations(device_code,account_id,customer_id,external_conversation_id,name,phone,factory_name)
        VALUES ('a','11',1,'S:11_1','测试甲','13691000001','甲厂'),
          ('a','11',2,'S:11_2','','',''),
          ('a','11',3,'S:11_3','','13800000003','甲厂'),
          ('a','11',4,'S:11_4','缺号','','甲厂'),
          ('a','11',5,'S:11_5','缺号','','甲厂'),
          ('a','11',6,'S:11_6','号码有误','123','甲厂'),
          ('b','22',1,'S:22_1','测试乙','13691000001','乙厂'),
          ('b','22',2,'S:22_2','测试甲','13800000008','乙厂');
      INSERT INTO agent_archive(session_key,position_id,name,phone,talent_device_code)
        VALUES ('S:11_2',98765,'缺工厂','13800000002','a'),('S:11_9',98765,'模拟','13800000009','');
      INSERT INTO candidate_events(device_code,customer_id,event_type,status) VALUES ('a','2','communicating','communicating');`);
    app.db.exec(`INSERT INTO agent_conversations(device_code,account_id,customer_id,external_conversation_id,name,phone,factory_name)
      VALUES ('a','11',1,'S:11_1','另一个库','13691000001','甲厂')`);
    expect((await issues(platform,"另一个库")).items).toEqual([]);
    expect((await issues(tenant.token,"0001")).items).toHaveLength(2);
    expect((await issues(tenant.token,"测试甲")).items.find((p:{phone:string}) => p.phone.endsWith("1")).issues)
      .toEqual(["同手机号多个姓名","同名不同手机号"]);
    expect((await issues(staff,"测试甲")).total).toBe(0);
    expect((await issues(staff)).total).toBe(5);
    db.exec(`INSERT INTO agent_archive(session_key,position_id,interview_date,interview_time,talent_device_code)
      VALUES ('S:11_55',98765,'2027-02-02','09:00','a')`);
    expect((await issues(staff)).total).toBe(5);
    db.exec("UPDATE agent_archive SET interview_confirmed=1 WHERE session_key='S:11_55'");
    expect((await issues(staff)).total).toBe(6);
    expect((await issues(staff,"缺号")).total).toBe(2);
    expect((await issues(staff,"0003")).items[0].issues).toEqual(["缺姓名"]);
    expect((await issues(staff,"号码有误")).items[0].issues).toEqual(["手机号无效"]);
    expect((await issues(staff,"缺工厂")).items[0].issues).toEqual(["缺面试工厂"]);
    expect((await issues(staff,"模拟")).total).toBe(0);
    db.exec("UPDATE agent_conversations SET name='补齐' WHERE device_code='a' AND customer_id=3");
    expect((await issues(staff,"0003")).total).toBe(0);
    expect((await call(staff,endpoint,"POST",{keyword:"0003"})).total).toBe(1);
    await call(staff,endpoint,"POST",{view:"issues",enterprise_id:0},403);
  } finally {
    db.close();
  }
});

it("credits private and group evidence per applicant, account and exact slot, without replaying old evidence", async () => {
  const db = app.db;
  db.exec(`INSERT INTO factories(id,factory_name) VALUES(91001,'验收厂');
    INSERT INTO service_positions(id,position_name,factory_id) VALUES(91001,'普工',91001);
    INSERT INTO agent_devices(device_name,status,data_json) VALUES('招聘','enabled','{"device_code":"pc","group_chat":"R:88"}');
    INSERT INTO agent_conversations(device_code,account_id,customer_id,external_conversation_id)
      VALUES('pc','11',1,'S:11_22');
    INSERT INTO agent_archive(session_key,position_id,name,phone,talent_device_code,interview_confirmed,interview_date,
      interview_time,group_notified,arrival_status) VALUES('S:11_22',91001,'示例甲','13800000001','pc',1,'2027-02-02','09:00',1,'arrived');
    INSERT INTO bridge_commands(id,device_code,customer_id,contact_id,content,idempotency_key,status,receipt_at,message_id,created_at)
      VALUES ('one','pc',8,'R:88','示例甲 13800000001 · 2/2 09:00','group-notify:S:11_22','succeeded',123,'R:88:1',100),
        ('two','pc',8,'R:88','示例乙 13800000002 · 2/2 09:00','applicant-group-notify:81','queued',NULL,'',100);
    INSERT INTO agent_multi_applicants(id,device_code,account_id,session_key,position_id,name,phone,interview_date,interview_time,admitted_at,command_id)
      VALUES(81,'pc','11','S:11_22',91001,'示例乙','13800000002','2027-02-02','09:00',1767225600000,'two');
    INSERT INTO agent_messages(device_code,customer_id,direction,status,content,source_event_id,wecom_inbound_id)
      VALUES ('pc',1,'inbound','received','示例甲 13800000001','in:1','1'),
        ('pc',1,'outbound','sent','示例甲面试通知','out:2',NULL),('pc',1,'outbound','sent','[位置]','out:3',NULL);
    INSERT INTO bridge_outbound(device_code,event_id,source_event_id,contact_id,content_hash)
      VALUES ('pc','S:11_22:2','out:2','S:11_22',''),('pc','S:11_22:3','out:3','S:11_22','');
    INSERT INTO bridge_inbound(device_code,event_id,content_hash) VALUES ('pc','S:11_22:1','');
    INSERT INTO agent_execution_trace(trace_id,device_code,session_key,position_id,status,delivery_status,delivery_message_id,reply_json)
      VALUES ('t','pc','S:11_22',91001,'succeeded','sent','S:11_22:3',
        '{"appointment_delivery":{"account_id":"11","turn_id":"1","date":"2027-02-02","time":"09:00","text":"示例甲面试通知"}}');`);
  const search = async (keyword: string) =>
    (await call(platform,"agent/talent/search","POST",{enterprise_id:0,keyword})).items[0].records;
  const [one] = await search("示例甲");
  expect(one).toMatchObject({source:"面试档案",account_id:"11",session:"S:11_22",
    progress:["已报名","已确认面试","已到场"],notice:{status:"sent",message_id:"S:11_22:2"},
    group:{status:"sent",message_id:"R:88:1"}});
  expect(one.references.name.id).toBe(one.references.phone.id);
  db.exec("UPDATE agent_archive SET interview_confirmed=0 WHERE session_key='S:11_22'");
  const [changed] = await search("示例甲");
  expect(changed.progress).not.toContain("已确认面试");
  expect(changed.notice.status).toBe("sent");
  expect(changed.group.status).toBe("sent");
  db.exec("UPDATE agent_archive SET interview_confirmed=1 WHERE session_key='S:11_22'");
  const [two] = await search("示例乙");
  expect(two).toMatchObject({source:"同行人报名",progress:["已报名","已确认面试"],group:{status:"queued"}});
  expect(two.notice).toBeUndefined();
  db.exec(`UPDATE bridge_commands SET status='succeeded',receipt_at=124,message_id='R:88:2',simulated=1 WHERE id='two';
    UPDATE agent_messages SET content='其他消息' WHERE source_event_id='out:2'`);
  expect((await search("示例乙"))[0].group.status).toBe("unknown");
  expect((await search("示例甲"))[0].notice.status).toBe("unknown");
  db.exec("UPDATE bridge_commands SET simulated=0,contact_id='R:99',message_id='R:99:2' WHERE id='two'");
  expect((await search("示例乙"))[0].group.status).toBe("unknown");
  db.exec("UPDATE bridge_commands SET contact_id='R:88',message_id='R:88:2' WHERE id='two'");
  expect((await search("示例乙"))[0].group.status).toBe("sent");
  db.exec("UPDATE agent_archive SET interview_date='2027-02-03',arrival_status='' WHERE session_key='S:11_22'");
  const records = await search("示例甲");
  expect(records).toHaveLength(2);
  expect(records.some((r:typeof one) => r.group?.status === "sent" || r.notice || r.progress.includes("已到场"))).toBe(false);
  expect(records.find((r:typeof one) => r.source==="历史收录").progress).toEqual([]);
  db.exec("UPDATE agent_conversations SET account_id='99' WHERE device_code='pc'");
  expect((await search("示例乙"))[0].group).toBeUndefined();
  expect(db.prepare("SELECT count(*) n FROM bridge_commands WHERE device_code='pc'").get()?.n).toBe(2);
});

it("requires a matching private dispatch receipt and never infers lost contact from disqualification", async () => {
  const db = app.db;
  db.exec(`INSERT INTO service_positions(id,position_name,data_json) VALUES (92001,'验收岗位','{"factory_name":"验收厂"}');
    INSERT INTO agent_conversations(device_code,account_id,customer_id,external_conversation_id,name,phone,factory_name,profile_json)
      VALUES ('demo','11',42,'S:11_42','验收丙','13900000003','验收厂','{}');
    INSERT INTO agent_archive(session_key,position_id,name,phone,talent_device_code,interview_confirmed,interview_date,
      interview_time,group_notified) VALUES ('S:11_42',92001,'验收丙','13900000003','demo',1,'2027-02-02','09:00',1);
    INSERT INTO appointment_dispatch(id,device_code,account_id,archive_key,conversation_id,group_id,remark,
      notice,source_json,config_json,remark_command_id,notice_command_id,verified_at,created_at)
      VALUES ('a','demo','11','S:11_42','S:11_42','R:7','','通知',
        '{"name":"验收丙","phone":"13900000003","date":"2027-02-02","time":"09:00","conversation":"S:11_42","position":92001,"confirmed":true}',
        '{}','r','p',10,10);
    INSERT INTO bridge_commands(id,device_code,customer_id,contact_id,content,idempotency_key,status,receipt_at,message_id,created_at,kind)
      VALUES ('p','demo',42,'S:11_42','通知','appointment-notice:a','succeeded',100,'S:11_42:1',20,'appointment_notice');`);
  const evidence = async (source:string) => (await call(platform,"agent/talent/search","POST",
    {enterprise_id:0,keyword:"验收丙"})).items[0].records.find((r:{source:string}) => r.source === source);
  expect((await evidence("面试档案")).notice.status).toBe("sent");
  expect((await evidence("面试档案")).group).toBeUndefined();
  db.exec(`UPDATE bridge_commands SET customer_id=41 WHERE id='p';
    UPDATE agent_conversations SET recruit_status='disqualified' WHERE device_code='demo'`);
  expect((await evidence("面试档案")).notice.status).toBe("unknown");
  expect((await evidence("会话档案")).progress).toEqual([]);
  db.exec(`UPDATE agent_conversations SET profile_json='{"stage":"gave_up"}' WHERE device_code='demo';
    UPDATE appointment_dispatch SET source_json=json_set(source_json,'$.phone','13900000004') WHERE id='a'`);
  expect((await evidence("会话档案")).progress).toEqual(["已放弃"]);
  expect((await evidence("面试档案")).notice).toBeUndefined();
});

it("prefills a missing or unusable persona only in the full template draft and accepts edits", async () => {
  const db = app.db;
  db.exec(`INSERT INTO service_positions(id,position_name,status,data_json)
    VALUES (98765,'装配岗','enabled','{"wage_text":"23元/小时"}');
    INSERT INTO position_opening(position_id,seq,kind,content) VALUES
      (98765,1,'text','装配岗，23元/小时'),(98765,2,'location','{}');
    INSERT INTO agent_devices(device_name,status,data_json) VALUES ('招聘老师','enabled',
      '{"device_code":"example-device","agent_position_id":98765,"appointment_notice_template":"{姓名}请到{面试地址}","appointment_group_template":"{姓名} {手机号}"}');`);
  const preview = () => call(platform, "templates/import/98765?full=1");
  const initial = await preview();
  const persona = initial.draft.persona;
  expect(persona).toContain("你是一名专业、热情、耐心的工厂招聘老师");
  expect(persona.match(/^\d+\. /gm)).toHaveLength(10);
  expect(persona).toContain("多人同行报名时，分别收集每个人的姓名和手机号。");
  expect(initial.draft).toMatchObject({notice: "{姓名}请到{面试地址}", group_format: "{姓名} {手机号}"});
  expect(db.prepare("SELECT 1 FROM agent_persona WHERE position_id=98765").get()).toBeUndefined();
  const body = { ...initial.draft, name: "工厂普工招聘（自到厂）", source_position: 98765,
    revision: initial.revision, reviewed: true, faq_indices: [], assets: [] };
  await call(platform, "templates", "POST", body);
  await call(platform, "templates", "POST", { ...body, persona: persona + "装配岗" }, 422);
  await call(platform, "templates", "POST", { ...body, name: "修改版", persona: "请先了解求职意向。" });
  const published = (await call(platform, "templates")).items;
  expect(published.find((item: {name: string}) => item.name === body.name).content.persona).toBe(persona);
  expect(published.find((item: {name: string}) => item.name === "修改版").content.persona).toBe("请先了解求职意向。");
  const save = db.prepare("INSERT OR REPLACE INTO agent_persona(position_id,status,content) VALUES (98765,?,?)");
  for (const [status, content] of [["disabled","停用文案"], ["enabled","  \n　"], ["enabled","电话：13800000000"]]) {
    save.run(status, content);
    expect((await preview()).draft.persona).toBe(persona);
  }
  save.run("enabled", "先问求职意向，再介绍班次。");
  expect((await preview()).draft.persona).toBe("先问求职意向，再介绍班次。");
});

it("reviews the selected texts, preserves source data and installs only target facts", async () => {
  const db = app.db;
  const author = await company("draft-author");
  await call(author.token,"templates/inspect","POST",{source_position:98765},403);
  await call(platform, "enterprises/" + author.id, "PUT", { can_publish_templates:true });
  expect((await call(author.token,"templates")).draft_scope).not.toEqual((await call(platform,"templates")).draft_scope);
  db.exec(`INSERT INTO service_positions(id,position_name,status,data_json) VALUES
    (98765,'装配岗','enabled','{"factory_name":"松下万宝空调有限公司","wage_text":"23元/小时","work_address":"旧路9号"}'),
    (98766,'包装岗','enabled','{"factory_name":"目标工厂","wage_text":"25元/小时","interview_address":"新街18号","interview_time":"下午两点","interview_points":[{"name":"西门","address":"新街18号","lng":113,"lat":23}]}');
    INSERT INTO position_opening(position_id,seq,kind,content) VALUES
    (98765,1,'text','松下，万宝集团，装配岗，高达23元，满月23元，100元入职红包，每周预支300–500元，中午12点至12点半面试，工作地址：旧路9号'),
    (98765,2,'location','{}');
    INSERT INTO kb_faq(scope_level,scope_position_id,question,answer) VALUES
      ('position',98765,'地址','松下，请到旧路9号'),('position',98765,'待核对','远方工业园路22号');
    INSERT INTO recontact_opening_rules(position_id,device_code,account_id,opening_version,enabled_at,wait_minutes,message)
      VALUES (98765,'','','',0,30,'松下还考虑吗？');`);
  const read = () => call(platform,"templates/import/98765?full=1");
  const initial = await read();
  expect(initial.opening).toBe("{公司}，{岗位}，{工资}，{福利}，{面试时间}面试，工作地址：{工作地址}");
  expect(JSON.stringify(initial)).not.toMatch(/松下|万宝|23元|旧路9号|红包|预支|12点/);
  const field = initial.texts.find((f:{label:string})=>f.label==="问答 2 · 答复").key;
  const body = { ...initial.draft, source_position:98765, revision:initial.revision, assets:[], reviewed:true,
    name:"通用招聘", notice:"{姓名}您好，请在{面试日期} {面试时间}前往{面试地址}", group_format:"{公司} {岗位} {姓名} {手机号}",
    faq_indices:[1], edits:{ [field]:"到{公司}面试", reminder:"还考虑{岗位}吗？", "node.intro.0":"欢迎来{公司}{岗位}，{工资}，{福利}，{面试时间}面试" } };
  const bad = {...body, name:"松下普工", persona:"万宝集团招聘老师", notice:"{姓名} 联系电话：13800000000",
    group_format:"{姓名}{手机号}{无效}",edits:{...body.edits,[field]:"万宝集团，满月23元",reminder:"{错误变量}"}};
  const check = await call(platform,"templates/inspect","POST",bad);
  expect(check.status).toBe(422);
  expect(check.issues.map((i:{key:string})=>i.key)).toEqual(["name","persona","notice","group_format",field,"reminder"]);
  expect(check.issues[4]).toMatchObject({suggestion:"{公司}，{工资}",label:"问答 2 · 答复"});
  const blocked=await call(platform,"templates","POST",bad,422);
  expect(blocked.issues).toEqual(check.issues);
  expect((await call(platform,"templates/inspect","POST",body)).issues).toEqual([]);
  const warn = await call(platform,"templates/inspect","POST",{...body,faq_indices:[0,1]});
  expect(warn).toMatchObject({status:200,issues:[{warning:true,label:"问答 1 · 答复",excerpt:"远方工业园路22号"}]});
  await call(platform,"templates","POST",{...body,edits:{"graph.nodes":""}},409);
  await call(platform,"media","POST",{name:"未引用的图片.jpg",kind:"image",data_base64:Buffer.from("image").toString("base64")});
  expect((await read()).revision).toBe(initial.revision);
  const result = await call(platform,"templates","POST",body);
  const published=(await call(author.token,"templates")).items[0].content;
  expect(published.snapshot.faqs).toHaveLength(1);
  expect(published.snapshot.faqs[0].answer).toBe("到{公司}面试");
  expect(published.snapshot.reminder.message).toBe("还考虑{岗位}吗？");
  expect((await read()).snapshot.reminder.message).toBe("{公司}还考虑吗？");
  const target={position_id:98766};
  const route="templates/"+result.id;
  expect((await call(platform,route+"/check","POST",target)).detail).toContain("{福利}");
  db.exec(`UPDATE service_positions SET data_json=json_set(data_json,'$.welfare_text','提供工作餐') WHERE id=98766`);
  await call(platform,route+"/install","POST",target);
  expect(db.prepare("SELECT content FROM position_opening WHERE position_id=98766 AND kind='text'").get()?.content)
    .toBe("欢迎来目标工厂包装岗，25元/小时，提供工作餐，下午两点面试");
  expect(db.prepare("SELECT notice FROM template_installation WHERE position_id=98766").get()?.notice).toBe(body.notice);
  db.exec("UPDATE position_opening SET content='新的开场' WHERE position_id=98765 AND seq=1");
  const changed = await call(platform,"templates","POST",body,409);
  expect(changed.code).toBe("source_changed");
  expect((await read()).index.versions["话术流程"]).not.toBe(initial.index.versions["话术流程"]);
});

it("accepts an unchanged legacy preview and replaces a disabled dependency only with a reviewed asset",async()=>{
  const db=app.db;
  db.exec(`INSERT INTO service_positions(id,position_name,status,data_json) VALUES(98765,'旧岗','enabled','{"wage_text":"23元"}');
    INSERT INTO position_opening(position_id,seq,kind,content) VALUES(98765,1,'text','旧岗，23元');`);
  const legacy=fullImport(db,98765,true)!;
  expect(legacy.previousRevision).toMatch(/^[a-f0-9]{64}$/);
  const body={...legacy.draft,source_position:98765,revision:legacy.revision,name:"测试旧草稿",notice:"{姓名}你好",group_format:"{姓名}{手机号}",faq_indices:[],assets:[],reviewed:true};
  await call(platform,"templates","POST",body);
  await call(platform,"templates","POST",{...body,revision:legacy.previousRevision,persona:"手动补充的人设"});
  db.exec(`INSERT INTO position_opening(position_id,seq,kind,content,media_name) VALUES(98765,2,'video','','失效视频.mp4')`);
  await call(platform,"templates","POST",body,409);
  for (const [name,kind] of [["替换视频.mp4","video"],["错误图片.jpg","image"]])
    await call(platform,"media","POST",{name,kind,data_base64:Buffer.from(name).toString("base64")});
  const data=await call(platform,"templates/import/98765?full=1");
  const [file,wrong]=data.snapshot.assets;
  const key=data.index.missing[0].key;
  const retry={...body,revision:data.revision,assets:[file]};
  await call(platform,"templates","POST",retry,422);
  await call(platform,"templates","POST",{...retry,assets:[wrong],replacements:{[key]:wrong.name}},422);
  const repaired={...retry,replacements:{[key]:file.name}};
  const preview=await call(platform,"templates/inspect","POST",repaired);
  expect(preview.snapshot.graph.nodes[0].parts[1].media_name).toBe(file.name);
  await call(platform,"templates","POST",repaired);
  db.exec(`INSERT INTO kb_faq(scope_level,scope_position_id,question,answer,media)
      VALUES ('position',98765,'看图','见图片','["asset:999:missing"]')`);
  const refreshed=await call(platform,"templates/import/98765?full=1");
  const faqKey=refreshed.index.missing.find((item:{faq?:number})=>item.faq===0).key;
  const withFaq={...repaired,revision:refreshed.revision,faq_indices:[0]};
  await call(platform,"templates","POST",withFaq,422);
  const replaced=await call(platform,"templates/inspect","POST",{...withFaq,assets:[file,wrong],replacements:{...repaired.replacements,[faqKey]:wrong.name}});
  expect(replaced.snapshot.faqs[0].media).toEqual([wrong.name]);
  await call(platform,"templates","POST",{...withFaq,faq_indices:[]});
  db.exec("UPDATE media_assets SET status='disabled' WHERE kind='video'");
  await call(platform,"templates","POST",{...withFaq,faq_indices:[]},409);
});

it("copies a reviewed graph, selected knowledge, media dependencies and timed followups into another tenant", async () => {
  const author = await company("snapshot-source");
  const recipient = await company("snapshot-target");
  await call(platform, "enterprises/" + author.id, "PUT", { can_publish_templates: true });
  const source = business(author.id);
  const db = business(recipient.id);
  const upload = (name: string, kind: string) => call(author.token, "media", "POST", {
    name, kind, data_base64: Buffer.from(name).toString("base64"),
  });
  try {
    const dorm = await upload("宿舍.jpg", "image");
    await upload("车间.mp4", "video");
    await upload("食堂.jpg", "image");
    const schedule = { min_gap_minutes: 90, expiry_minutes: 2800, rounds: [
      { enabled: true, mode: "after", wait_minutes: 40, text: "还考虑吗" },
      { enabled: false, mode: "after", wait_minutes: 150, text: "有空吗" },
      { enabled: true, mode: "next_day", wait_minutes: 1440, text: "明天方便吗" },
    ] };
    source.exec(`INSERT INTO service_positions(id,position_name,status,data_json) VALUES (98765,'装配岗','enabled',
      '{"factory_name":"源头工厂","wage_text":"32元/小时","interview_points":[{"name":"南门","address":"旧路18号","lat":23.12345,"lng":113.45678}]}');
      INSERT INTO agent_persona(position_id,content) VALUES (98765,'源头工厂顾问，电话：13800000000');
      INSERT INTO position_opening(position_id,seq,kind,content,media_name,delay_ms) VALUES
      (98765,1,'text','装配岗，32元/小时，旧路18号','',3100),
      (98765,2,'location','{"address":"旧路18号","lat":23.12345,"lng":113.45678}','',0),
      (98765,3,'video','','车间.mp4',600);
      INSERT INTO agent_flow(id,position_id,canvas_json) VALUES(98765,98765,
        '{"entry_key":"a","viewport":{"x":10,"zoom":1.2,"secret":"不可见"},"opening_layout":[{"key":"a","count":3}]}');
      INSERT INTO agent_flow_node(flow_id,node_key,node_type,parts_json,await_reply,x,y) VALUES
      (98765,'a','text','[]',1,45,80),(98765,'b','branch','[]',0,240,80),
      (98765,'c','text','[{"kind":"text","body":"源头工厂欢迎你","delay_ms":700},{"kind":"favorite_location","interview_point":"南门","delay_before_ms":900}]',0,400,80),
      (98765,'d','end','[]',0,600,80);
      INSERT INTO agent_flow_edge(flow_id,from_key,to_key,trigger,condition_value,priority) VALUES
      (98765,'a','b','any_reply','',0),(98765,'b','c','keyword','面试',12),
      (98765,'b','d','default','',0),(98765,'c','d','default','',0);
      INSERT INTO kb_faq(scope_level,scope_position_id,question,answer,keywords,media,priority) VALUES
      ('position',98765,'宿舍','看图','["住宿"]','["asset:${dorm.id}:${dorm.sha256}"]',8),
      ('position',98765,'工价','32元/小时','[]','[]',7),
      ('position',98765,'省略条目','东兴大道99号，示例有限公司，奖励500元','[]','[]',6);
      INSERT INTO recontact_rules(position_id,stage,enabled,wait_minutes,start_minute,end_minute,parts_json,schedule_json)
        VALUES(98765,'interview_invite',1,40,580,1200,'[]','${JSON.stringify(schedule)}'),
        (98765,'work_location',1,70,600,1100,'[{"kind":"image","value":"宿舍.jpg","delay_ms":800}]',NULL);
      INSERT INTO recontact_templates(position_id,name,parts_json) VALUES (98765,'提醒','[{"kind":"text","value":"旧路18号","delay_ms":0}]');`);
    const preview = await call(author.token, "templates/import/98765?full=1");
    expect(preview.errors).toEqual([]);
    expect(preview.warnings).toEqual(["疑似厂名","疑似具体地址或坐标"]);
    expect(preview.snapshot.faqs[2].answer).toContain("{福利}");
    expect(JSON.stringify(preview)).not.toMatch(/源头工厂|旧路18号|32元|138000|不可见|113\.45678|storage_path/);
    expect(preview.snapshot.faqs).toHaveLength(3);
    const body = { ...preview.draft, name: "普工流程", source_position: 98765, revision: preview.revision,
      notice: "{姓名}到{面试地址}", group_format: "{姓名}{手机号}", reviewed: true,
      faq_indices: [0,1], assets: preview.snapshot.assets };
    await call(author.token, "templates", "POST", { ...body, assets: [] }, 422);
    const tpl = await call(author.token, "templates", "POST", body);
    const route = "templates/" + tpl.id;
    const file = await app.inject({ url: "/api/v1/" + route + "/review-media?index=1", headers: {authorization: "Bearer " + platform} });
    expect(file.body).toBe("车间.mp4");
    await call(platform, route + "/review", "PUT", { decision: "approved" });
    await upload("车间.mp4", "image");
    await call(author.token, "templates", "POST", body, 409);
    const published = (await call(recipient.token, "templates")).items[0];
    expect(JSON.stringify(published)).not.toMatch(/源头工厂|旧路18号|32元|省略条目|asset:|storage_path/);
    db.exec(`INSERT INTO service_positions(id,position_name,status,data_json) VALUES(98765,'新岗','enabled','{}')`);
    const destination = { position_id: 98765 };
    const failed = await call(recipient.token, route + "/install", "POST", destination, 422);
    expect(failed.checks.filter((c: {ok:boolean}) => !c.ok).map((c: {key:string}) => c.key)).toEqual(["wage","location","wecom","group"]);
    db.prepare("UPDATE service_positions SET data_json=? WHERE id=98765").run(JSON.stringify({
      wage_text: "25元", factory_name: "新厂", interview_address: "新路22号",
      interview_points: [{ name: "西门", address: "新路22号", lat: 24, lng: 114 }],
    }));
    const checked = await call(recipient.token, route + "/check", "POST", destination);
    expect(checked).toMatchObject({ ok:true, ready:false });
    expect(db.prepare("SELECT * FROM media_assets WHERE position_id=98765").all()).toHaveLength(0);
    await call(recipient.token, route + "/install", "POST", destination);
    await call(recipient.token, route + "/install", "POST", destination, 409);
    const flow = await call(recipient.token, "agent-flow?position_id=98765");
    expect(flow.canvas.viewport).toEqual({ x:10, zoom:1.2 });
    expect(flow.nodes).toHaveLength(4);
    expect(flow.nodes[0].parts).toMatchObject([{body:"新岗，25元，新路22号",delay_ms:3100},{location:{name:"西门",lat:24}},{media_name:expect.stringContaining("车间"),delay_ms:600}]);
    expect(flow.nodes[2].parts).toMatchObject([{body:"新厂欢迎你"},{interview_point:"西门",delay_before_ms:900}]);
    expect(flow.edges[0]).toMatchObject({trigger:"keyword",condition_value:"面试",priority:12});
    const media = db.prepare("SELECT * FROM media_assets WHERE position_id=98765").all();
    expect(media).toHaveLength(3);
    const image = media.find(file => String(file.name).includes("宿舍"))!;
    const answers = db.prepare("SELECT * FROM kb_faq WHERE scope_position_id=98765 ORDER BY priority DESC").all();
    expect(answers).toHaveLength(2);
    expect(answers[0]).toMatchObject({keywords:'["住宿"]',media:JSON.stringify(["asset:"+image.id+":"+image.sha256])});
    expect(answers[1].answer).toBe("25元");
    const rules = db.prepare("SELECT * FROM recontact_rules WHERE position_id=98765 ORDER BY stage").all();
    expect(rules[0]).toMatchObject({enabled:0, start_minute:580, end_minute:1200});
    expect(JSON.parse(String(rules[0].schedule_json))).toEqual(schedule);
    expect(JSON.parse(String(rules[1].parts_json))[0].value).toEqual(image.name);
    expect(db.prepare("SELECT parts_json FROM recontact_templates WHERE position_id=98765").get()?.parts_json).toContain("新路22号");
    const activation = {...flow, status:"enabled"};
    await call(recipient.token,"agent-flow","PUT",activation,422);
    const code = "TEMPLATE-PC";
    app.db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES ('测试设备','enabled',?)")
      .run(JSON.stringify({device_code:code,observe_only:true}));
    const token = new DeviceBridgeStore(app.db).pair(code);
    await call(platform,"enterprises/"+recipient.id+"/accounts","POST",{device_code:code,name:"报名账号"});
    await call(token,"bridge/devices/"+code+"/heartbeat","POST",{state:"online",account_id:"template-test"});
    const account = (await call(recipient.token,"agent/devices")).items[0];
    const control = "agent/devices/"+account.device_code+"/ai-control";
    const edit = "agent/devices/"+account.id;
    await call(recipient.token,edit,"PUT",{position_id:98765});
    await call(recipient.token,"agent-flow","PUT",activation,422);
    await call(recipient.token,control,"PUT",{paused:false},422);
    db.prepare("INSERT INTO device_group_chats(device_code,name,conv_id,updated_at) VALUES (?,'报名群','R:10',?)")
      .run(account.device_code,Date.now());
    await call(recipient.token,edit,"PUT",{group_chat:"R:10"});
    await call(recipient.token,control,"PUT",{paused:false});
    await call(recipient.token,edit,"PUT",{group_chat:""},422);
    db.prepare("UPDATE media_assets SET status='disabled' WHERE id=?").run(image.id);
    await call(recipient.token,"agent-flow","PUT",activation,422);
    db.prepare("UPDATE media_assets SET status='enabled' WHERE id=?").run(image.id);
    expect((await call(recipient.token,"agent-flow","PUT",activation)).status).toBe("enabled");
  } finally {
    source.close();
    db.close();
  }
});

it("fills missing items on a bound position and preserves the opening, account, disabled rows and subsequent edits", async () => {
  const tenant = await company("supplement");
  const db = business(tenant.id);
  const route = "templates/1/";
  const target = { position_id: 98901 };
  const facts = { factory_name:"目标工厂", wage_text:"25元", interview_time:"上午十点",
    interview_points:[{name:"北门", address:"目标地址", lat:23, lng:113}] };
  try {
    db.prepare("INSERT INTO service_positions(id,position_name,status,data_json) VALUES(98901,'普工','enabled',?)")
      .run(JSON.stringify(facts));
    db.exec(`INSERT INTO agent_devices(device_name,data_json) VALUES ('本地账号',
      '{"device_code":"test","position_id":98901,"group_chat":"R:100","appointment_notice_template":"自定义通知","appointment_group_template":"本地名单"}');
      INSERT INTO position_opening(position_id,seq,kind,content) VALUES
      (98901,1,'text','原招聘正文'),(98901,2,'location','{"name":"北门","address":"目标地址","lat":23,"lng":113}'),
      (98901,3,'text','明天能来吗'),(98901,4,'text','已停用的开场');
      UPDATE position_opening SET status='disabled' WHERE position_id=98901 AND seq=4;
      INSERT INTO agent_persona(position_id,content,status) VALUES(98901,'保留人设','disabled');
      INSERT INTO kb_faq(scope_level,scope_position_id,question,answer,status) VALUES('position',98901,' 工价？','本地工价','disabled');
      INSERT INTO recontact_rules(position_id,stage,enabled,wait_minutes,start_minute,end_minute,parts_json)
        VALUES(98901,'interview_invite',0,95,600,1200,'[]');`);
    const preserved = () => ["agent_devices","service_positions","position_opening","agent_persona"].map(table =>
      db.prepare("SELECT * FROM " + table).all());
    const faq = (question: string, answer: string) => ({question, answer, keywords:[], priority:1, media:[]});
    const snapshot = {
      graph: {entry_key:"intro", shared:["intro"], opening:[], viewport:{},
        nodes:[{node_key:"intro", node_type:"text", title:"开场", status:"enabled",
          parts:[{kind:"text",body:"{工作地址}"}]}],
        edges:[{from_key:"intro",to_key:"",trigger:"default",condition_value:""}]},
      faqs:[faq("工价","覆盖"),faq("地点","{工作地址}"),faq("面试时间","{面试时间}")],
      manual:[{name:"报名提醒",parts:[{kind:"text",value:"记得带证件",delay_ms:0}]}],
      rules:["interview_invite","work_location"].map(stage => ({ stage, wait_minutes:30,start_minute:600,end_minute:1200,
        parts:[{kind:"text",value:"{工作地址}",delay_ms:0}] })),
      reminder:{wait_minutes:30,message:"考虑好了吗"}, assets:[],
    };
    app.db.prepare("INSERT INTO published_template(id,name,version,content,published,review_status) VALUES (1,'模板',1,?,1,'approved')")
      .run(JSON.stringify({snapshot,persona:"模板人设",notice:"{姓名}你好",group_format:"{姓名} {手机号}"}));
    const check = await call(tenant.token, route+"check","POST",target);
    expect(check).toMatchObject({mode:"fill",ok:true,ready:false});
    expect(check.skipped).toHaveLength(2);
    expect(check.added).toEqual(expect.arrayContaining(["话术画布","问答 · 面试时间","开场复聊"]));
    expect(db.prepare("SELECT * FROM agent_flow WHERE position_id=98901").get()).toBeUndefined();
    db.exec("UPDATE position_opening SET content='运营刚刚编辑' WHERE position_id=98901 AND seq=1");
    const before = preserved();
    const changed = await call(tenant.token,route+"install","POST",{...target,revision:check.revision},409);
    expect(changed.detail).toContain("变动");
    expect(db.prepare("SELECT * FROM template_item_link WHERE position_id=98901").all()).toEqual([]);
    const latest = await call(tenant.token,route+"check","POST",target);
    await call(tenant.token,route+"install","POST",{...target,revision:latest.revision});
    const flow = await call(tenant.token,"agent-flow?position_id=98901");
    expect(flow.status).toBe("disabled");
    expect(flow.nodes[0].parts).toMatchObject([{body:"运营刚刚编辑"},{kind:"location"},{body:"明天能来吗"}]);
    expect(db.prepare("SELECT answer,status FROM kb_faq WHERE scope_position_id=98901 ORDER BY id").all())
      .toEqual([{answer:"本地工价",status:"disabled"},{answer:"上午十点",status:"enabled"}]);
    expect(db.prepare("SELECT enabled_at FROM recontact_opening_rules WHERE position_id=98901").get()?.enabled_at).toBe(0);
    db.exec(`UPDATE kb_faq SET question='改名后',answer='新时间' WHERE question='面试时间';
      UPDATE recontact_templates SET name='自定义提醒' WHERE position_id=98901;
      UPDATE agent_flow SET status='enabled' WHERE position_id=98901;`);
    await call(tenant.token,route+"install","POST",target,409);
    expect(preserved()).toEqual(before);
    db.exec("UPDATE service_positions SET data_json=json_set(data_json,'$.work_address','目标厂区') WHERE id=98901");
    const next = await call(tenant.token,route+"install","POST",target);
    expect(next.added).toEqual(["问答 · 地点","工作地点复聊"]);
    expect(db.prepare("SELECT answer FROM kb_faq WHERE scope_position_id=98901 ORDER BY id").all())
      .toEqual([{answer:"本地工价"},{answer:"新时间"},{answer:"目标厂区"}]);
    expect(db.prepare("SELECT stage,enabled,wait_minutes FROM recontact_rules WHERE position_id=98901 ORDER BY stage").all())
      .toEqual([{stage:"interview_invite",enabled:0,wait_minutes:95},{stage:"work_location",enabled:0,wait_minutes:30}]);
    expect((await call(tenant.token,"agent-flow?position_id=98901")).status).toBe("enabled");
    expect(db.prepare("SELECT name FROM recontact_templates WHERE position_id=98901").all()).toEqual([{name:"自定义提醒"}]);
    expect(app.db.prepare("SELECT * FROM template_item_link WHERE position_id=98901").all()).toEqual([]);
  } finally {
    db.close();
  }
});

it("keeps a disabled opening intact while filling unrelated content from a classic template", async () => {
  const tpl = await call(platform, "templates", "POST", {
    name:"简版", notice:"{姓名}面试", group_format:"{姓名} {手机号}", persona:"招聘老师", opening:"{岗位} {工资}",
    question:"怎么报名", answer:"提供姓名电话", followup:"方便参加面试吗", reviewed:true,
  });
  app.db.exec(`INSERT INTO service_positions(id,position_name,status,data_json) VALUES(98902,'普工','enabled',
    '{"wage_text":"25元","interview_points":[{"name":"东门","address":"东路","lat":23,"lng":113}]}');
    INSERT INTO position_opening(position_id,status,content) VALUES(98902,'disabled','已停用');`);
  const result = await call(platform, "templates/"+tpl.id+"/install","POST",{position_id:98902});
  expect(result.skipped).toEqual([expect.stringContaining("开场停用")]);
  expect(app.db.prepare("SELECT status,content FROM position_opening WHERE position_id=98902").all())
    .toEqual([{status:"disabled",content:"已停用"}]);
  expect(app.db.prepare("SELECT * FROM agent_flow WHERE position_id=98902").get()).toBeUndefined();
  expect(app.db.prepare("SELECT content FROM agent_persona WHERE position_id=98902").get()?.content).toBe("招聘老师");
});
