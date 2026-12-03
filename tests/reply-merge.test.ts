import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";
import { buildOrchestration } from "../src/modules/agent/agent-orchestrator.js";
import { DeviceBridgeStore } from "../src/modules/messaging/device-bridge.js";

// 客户把「姓名」和「手机号」分两条发时，服务端必须保证：
//   1) 合并窗口默认 8 秒（老设备没有该字段也按 8 下发）；
//   2) capture 能从历史补全，模型漏填时不反复追问。
describe("回复合并窗口与 capture 回填", () => {
  let app: FastifyInstance;
  let admin: Record<string, string>;
  let positionId: number;
  const saved = { ...process.env };

  const login = async (username: string) => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username, password: "local-demo-only" },
    });
    expect(res.statusCode).toBe(200);
    return { authorization: `Bearer ${res.json().access_token}` };
  };

  const createDevice = async (code: string) => {
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/agent/devices",
      headers: admin,
      payload: { device_code: code, device_name: code },
    });
    expect(created.statusCode).toBe(200);
    const pair = await app.inject({ method: "POST", url: `/api/v1/bridge/devices/${code}/pair`, headers: admin });
    expect(pair.statusCode).toBe(200);
    return {
      id: Number(created.json().id),
      headers: { authorization: `Bearer ${pair.json().device_token}` },
    };
  };

  const configOf = async (code: string, headers: Record<string, string>) => {
    const res = await app.inject({ method: "GET", url: `/api/v1/bridge/devices/${code}/config`, headers });
    expect(res.statusCode).toBe(200);
    return res.json() as Record<string, unknown>;
  };

  beforeEach(async () => {
    process.env.REA_DATABASE_PATH = ":memory:";
    process.env.REA_MESSAGE_CHANNEL_PROVIDER = "bridge";
    process.env.REA_DIFY_PROVIDER = "mock";
    delete process.env.AGENT_LLM_API_KEY;
    app = buildServer();
    await app.ready();
    admin = await login("local-admin");
    const row = app.db
      .prepare("INSERT INTO service_positions(position_name,status,data_json) VALUES (?,?,?) RETURNING id")
      .get("地铁安检员", "enabled", JSON.stringify({ wage_text: "22元/小时", place: "陈村基地" })) as { id: number };
    positionId = Number(row.id);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await app?.close();
    for (const key of [
      "REA_DATABASE_PATH",
      "REA_MESSAGE_CHANNEL_PROVIDER",
      "REA_DIFY_PROVIDER",
      "AGENT_LLM_API_KEY",
    ]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it("老设备 data_json 没有 merge_delay 时，/config 下发 8 而不是 0", async () => {
    const device = await createDevice("merge-old");
    // 模拟生产老数据：配置里根本没有 merge_delay / merge_delay_seconds。
    app.db.prepare("UPDATE agent_devices SET data_json=? WHERE json_extract(data_json,'$.device_code')=?")
      .run(JSON.stringify({ device_code: "merge-old" }), "merge-old");
    const body = await configOf("merge-old", device.headers);
    expect(body.merge_delay).toBe(8);
    // 客户端实际读的是 merge_delay_seconds，必须同步是 8，否则等待窗口仍然是 0。
    expect(body.merge_delay_seconds).toBe(8);

    // 读取接口白名单也要带上 merge_delay，且老数据同样按 8 返回。
    const list = (await app.inject({ method: "GET", url: "/api/v1/agent/devices", headers: admin })).json();
    const item = (list.items as Array<Record<string, unknown>>).find((row) => row.device_code === "merge-old");
    expect(item?.merge_delay).toBe(8);
  });

  it("保存 35 秒回退成 8，保存 0 允许（运营主动关闭）", async () => {
    const device = await createDevice("merge-save");
    const save = (mergeDelay: number) => app.inject({
      method: "PUT",
      url: `/api/v1/agent/devices/${device.id}`,
      headers: admin,
      payload: { merge_delay: mergeDelay },
    });

    expect((await save(35)).statusCode).toBe(200);
    expect((await configOf("merge-save", device.headers)).merge_delay).toBe(8);

    expect((await save(0)).statusCode).toBe(200);
    expect((await configOf("merge-save", device.headers)).merge_delay).toBe(0);
  });

  const seedHistory = (sessionKey: string, history: Array<{ role: "customer" | "agent"; text: string }>) => {
    const now = Date.now();
    const entries = history.map((item, index) => ({
      role: item.role,
      text: item.role === "customer" ? item.text : undefined,
      at: new Date(now - (history.length - index) * 60_000).toISOString(),
      ...(item.role === "agent"
        ? { reply: { messages: [{ type: "text", content: item.text }], capture: {}, interview: {} } }
        : {}),
    }));
    app.db.prepare(
      `INSERT INTO agent_session(session_key,position_id,context_json,updated_at)
       VALUES (?,?,?,CURRENT_TIMESTAMP)
       ON CONFLICT(session_key) DO UPDATE SET context_json=excluded.context_json, updated_at=CURRENT_TIMESTAMP`,
    ).run(sessionKey, positionId, JSON.stringify(entries));
  };

  const mockAgentReply = (output: Record<string, unknown>) => {
    process.env.AGENT_LLM_API_KEY = "fixture-only";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      model: "deepseek-chat",
      choices: [{ message: { content: JSON.stringify(output) } }],
    }))));
  };

  const chat = async (sessionKey: string, text: string, output: Record<string, unknown>) => {
    mockAgentReply(output);
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/agent/chat",
      headers: admin,
      payload: { position_id: positionId, session_key: sessionKey, text },
    });
    expect(res.statusCode).toBe(200);
    return res.json() as { archive: { name: string; phone: string } };
  };

  it.each([
    ["林小舟", "13800138000，", "", "林小舟", true],
    ["13800138000，", "林小舟", "", "林小舟", true],
    ["收到", "13800138000，", "", "", true],
    ["周末", "13800138000，", "", "", true],
    ["周末", "13800138000，", "林小舟", "林小舟", true],
    ["白班", "13800138000，", "", "", true],
    ["深圳", "13800138000，", "", "", false],
  ])("uses the available contact details for %s and %s with saved name %s", async (first, last, savedName, name, collectingName) => {
    const code = "legacy-registration";
    const sessionKey = "S:account_candidate";
    const device = await createDevice(code);
    app.db.prepare("UPDATE agent_devices SET data_json=json_set(data_json,'$.agent_position_id',?) WHERE id=?").run(positionId, device.id);
    const bridge = new DeviceBridgeStore(app.db);
    bridge.heartbeat(code, "online", "account");
    const customerId = bridge.contact(code, sessionKey, "候选人");
    const otherCustomer = bridge.contact(code, "S:account_other", "另一人");
    if (savedName) app.db.prepare("INSERT INTO agent_archive(session_key,position_id,name) VALUES (?,?,?)").run(sessionKey, positionId, savedName);
    const record = app.db.prepare(`INSERT INTO agent_messages(device_code,customer_id,direction,content,status,created_at,source_event_id)
      VALUES (?,?,?,?,?,?,?)`);
    const now = Date.now();
    const prompt = collectingName ? "请发一下姓名和手机号码。" : "你想了解哪个城市的岗位？";
    record.run(code, customerId, "outbound", prompt, "sent", new Date(now - 7000).toISOString(), "fixture-opening");
    record.run(code, customerId, "inbound", first, "received", new Date(now - 5000).toISOString(), bridge.inboundEvent(code, `${sessionKey}:101`, sessionKey, first));
    record.run(code, otherCustomer, "inbound", "陆小雨", "received", new Date(now - 4000).toISOString(), "fixture-other");
    record.run(code, customerId, "inbound", last, "received", new Date(now - 2000).toISOString(), bridge.inboundEvent(code, `${sessionKey}:102`, sessionKey, last));

    const success = "收到，姓名和手机号都已收到。";
    const requestName = "手机号收到了，麻烦再发一下姓名。";
    process.env.AGENT_LLM_API_KEY = "fixture-only";
    const model = vi.fn(async (_url: unknown, options: RequestInit) => {
      const prompt = JSON.parse(String(options.body)).messages as Array<{ role: string; content: string }>;
      const known = prompt[0].content.includes('{"name":"林小舟","phone_received":true}');
      const content = known ? success : requestName;
      return new Response(JSON.stringify({ model: "deepseek-chat", choices: [{ message: { content: JSON.stringify({ messages: [{ type: "text", content }] }) } }] }));
    });
    vi.stubGlobal("fetch", model);
    const result = await app.inject({ method: "POST", url: "/api/v1/agent/chat", headers: device.headers,
      payload: { device_code: code, session_key: sessionKey, turn_id: "102", text: last } });
    expect(result.json()).toMatchObject({ ok: true, archive: { name, phone: "13800138000" },
      reply: { messages: [{ type: "text", content: name ? success : requestName }] } });
    expect(model).toHaveBeenCalledTimes(1);
    const modelMessages = JSON.parse(String(model.mock.calls[0][1].body)).messages;
    expect(modelMessages[0].content).toContain(JSON.stringify({ name, phone_received: true }));
    expect(modelMessages.filter((message: { role: string }) => message.role === "user").map((message: { content: string }) => message.content))
      .toEqual([expect.stringContaining(first), last]);
    expect(JSON.stringify(modelMessages)).not.toContain("陆小雨");
  });

  it("does not add the saved contact to the prompt without a conversation on the calling device", async () => {
    const code = "unrelated-registration";
    const sessionKey = "S:account_candidate";
    const device = await createDevice(code);
    app.db.prepare("UPDATE agent_devices SET data_json=json_set(data_json,'$.agent_position_id',?) WHERE id=?").run(positionId, device.id);
    new DeviceBridgeStore(app.db).heartbeat(code, "online", "account");
    app.db.prepare("INSERT INTO agent_archive(session_key,position_id,name,phone) VALUES (?,?,?,?)")
      .run(sessionKey, positionId, "林小舟", "13800138000");

    mockAgentReply({ skip: true });
    const result = await app.inject({ method: "POST", url: "/api/v1/agent/chat", headers: device.headers,
      payload: { device_code: code, session_key: sessionKey, turn_id: "102", text: "你好" } });
    expect(result.json()).toMatchObject({ ok: true });
    const payload = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
    expect(payload.messages[0].content).not.toContain("林小舟");
    expect(payload.messages[0].content).not.toContain("# 本会话已收到的报名资料");
  });

  it("历史里有姓名、本轮只有手机号时，回填两个字段", async () => {
    seedHistory("S:merge-name", [{ role: "customer", text: "林小舟" }]);
    const result = await chat("S:merge-name", "13800138000", { skip: true });
    expect(result.archive.name).toBe("林小舟");
    expect(result.archive.phone).toBe("13800138000");
  });

  it("模型已经给出 name 时不被历史覆盖", async () => {
    seedHistory("S:merge-model-name", [{ role: "customer", text: "林小舟" }]);
    const result = await chat("S:merge-model-name", "13800138000", { capture: { name: "王五" }, skip: true });
    expect(result.archive.name).toBe("王五");
  });

  it("历史里有多个候选中文名时保持为空，不猜", async () => {
    seedHistory("S:merge-ambiguous", [
      { role: "customer", text: "张三" },
      { role: "customer", text: "李四" },
    ]);
    const result = await chat("S:merge-ambiguous", "13800138000", { skip: true });
    expect(result.archive.name).toBe("");
  });

  it("手机号可以从历史回填", async () => {
    seedHistory("S:merge-phone", [{ role: "customer", text: "我的手机号是13800138000" }]);
    const result = await chat("S:merge-phone", "你好", { skip: true });
    expect(result.archive.phone).toBe("13800138000");
  });

  it("prompt 里包含「分多条消息」的历史检查规则", () => {
    const { messages } = buildOrchestration({
      persona: "你是招聘顾问",
      facts: {},
      history: [],
      input: "你好",
      appointmentConsent: { date: "", time: "", pending: false, confirmed: false },
    });
    const system = String(messages[0]?.content ?? "");
    expect(system).toContain("分多条消息");
    expect(system).toContain("history");
  });
});
