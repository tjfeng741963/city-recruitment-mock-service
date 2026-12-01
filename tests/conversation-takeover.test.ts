import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildServer } from "../src/server.js";
import { DeviceBridgeStore } from "../src/modules/messaging/device-bridge.js";

describe("single conversation takeover", () => {
  const code = "local-device-001";
  const session = "S:owner_one";
  const otherSession = "S:owner_two";
  let app: ReturnType<typeof buildServer>;
  let store: DeviceBridgeStore;
  let admin: { authorization: string };
  let device: { authorization: string };
  let customer: number;
  let otherCustomer: number;

  beforeEach(async () => {
    vi.stubEnv("REA_DATABASE_PATH", ":memory:");
    vi.stubEnv("REA_MESSAGE_CHANNEL_PROVIDER", "bridge");
    vi.stubEnv("REA_DIFY_BASE_URL", "http://127.0.0.1:5999/v1");
    vi.stubEnv("REA_DIFY_API_KEY", "local-test-only");
    vi.stubEnv("AGENT_LLM_API_KEY", "local-test-only");
    app = buildServer();
    await app.ready();
    admin = { authorization: `Bearer ${(await app.inject({ method: "POST", url: "/api/v1/auth/login",
      payload: { username: "local-admin", password: "local-demo-only" } })).json().access_token}` };
    store = new DeviceBridgeStore(app.db);
    device = { authorization: `Bearer ${store.pair(code)}` };
    store.heartbeat(code, "online", "owner");
    customer = store.contact(code, session, "甲");
    otherCustomer = store.contact(code, otherSession, "乙");
    const position = app.db.prepare(`INSERT INTO service_positions(position_name,status,data_json)
      VALUES ('测试岗位','enabled','{"wage_text":"22元/小时"}') RETURNING id`).get()!.id;
    app.db.prepare("UPDATE agent_devices SET data_json=json_set(data_json,'$.position_id',?) WHERE json_extract(data_json,'$.device_code')=?")
      .run(position, code);
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const toggle = (takeover: boolean, customer_id = customer) => app.inject({
    method: "POST", url: "/api/v1/agent/takeover", headers: admin,
    payload: { device_code: code, customer_id, takeover },
  });
  const config = async () => (await app.inject({ url: `/api/v1/bridge/devices/${code}/config`, headers: device })).json();
  const chat = (session_key = session) => app.inject({ method: "POST", url: "/api/v1/agent/chat", headers: device,
    payload: { device_code: code, session_key, text: "工资多少？" },
  });

  it("changes the config version whenever the effective takeover list changes", async () => {
    app.db.prepare("UPDATE agent_devices SET updated_at='2099-01-01 00:00:00' WHERE json_extract(data_json,'$.device_code')=?").run(code);
    const original = await config();
    expect((await toggle(true)).json()).toMatchObject({ success: true, takeover: true });
    const one = await config();
    expect(one.takeover_sessions).toEqual([session]);
    expect(one.version).not.toBe(original.version);
    await toggle(true);
    expect((await config()).version).toBe(one.version);
    await toggle(true, otherCustomer);
    const two = await config();
    expect(two.takeover_sessions).toEqual([session, otherSession]);
    expect(two.version).not.toBe(one.version);
    expect((await toggle(false)).json()).toMatchObject({ success: true, takeover: false });
    const resumed = await config();
    expect(resumed.takeover_sessions).toEqual([otherSession]);
    expect(resumed.version).not.toBe(two.version);
    await toggle(false, otherCustomer);
    expect(await config()).toMatchObject({ version: original.version, takeover_sessions: [] });
  });

  it.each(["agent", "dify"])("blocks %s replies while paused and resumes only this conversation", async (provider) => {
    app.db.prepare("UPDATE agent_devices SET data_json=json_set(data_json,'$.reply_provider',?) WHERE json_extract(data_json,'$.device_code')=?")
      .run(provider, code);
    const model = vi.fn(async () => new Response(JSON.stringify(provider === "dify"
      ? { answer: "22元/小时", conversation_id: "fixture" }
      : { choices: [{ message: { content: JSON.stringify({ messages: [{ type: "text", content: "22元/小时" }] }) } }] })));
    vi.stubGlobal("fetch", model);
    await toggle(true);
    expect((await chat()).json()).toMatchObject({ ok: false, code: "human_takeover" });
    expect(model).not.toHaveBeenCalled();
    expect((await chat(otherSession)).json()).toMatchObject({ ok: true });
    await toggle(false);
    expect((await chat()).json()).toMatchObject({ ok: true });
    expect(model).toHaveBeenCalledTimes(2);
  });

  it("discards an Agent result when takeover is set during generation", async () => {
    let complete!: () => void;
    let start!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    vi.stubGlobal("fetch", async () => {
      start();
      await new Promise<void>(resolve => { complete = resolve; });
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"messages":[{"type":"text","content":"22元/小时"}]}' } }] }));
    });
    const pending = chat();
    await started;
    try {
      expect((await toggle(true)).statusCode).toBe(200);
    } finally {
      complete();
    }
    expect((await pending).json()).toMatchObject({ ok: false, code: "human_takeover" });
    expect(app.db.prepare("SELECT 1 FROM agent_session WHERE session_key=?").get(session)).toBeUndefined();
  });

  it("cancels queued automated reminders and still claims an operator's message", async () => {
    const automatic = store.enqueue({ deviceCode: code, customerId: customer, content: "旧自动提醒", idempotencyKey: `followup:${code}:${customer}:2026-12-01:dify` });
    await toggle(true);
    const manual = await app.inject({ method: "POST", url: `/api/v1/agent/conversations/${customer}/send`, headers: admin,
      payload: { device_code: code, content: "人工回复" } });
    expect(manual.statusCode).toBe(202);
    expect(store.command(automatic.id)).toMatchObject({ status: "failed" });
    expect(store.claim(code)).toMatchObject({ id: manual.json().command_id, content: "人工回复" });
  });
});
