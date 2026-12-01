import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildServer } from "../src/server.js";
import { DeviceBridgeStore } from "../src/modules/messaging/device-bridge.js";

describe("account-scoped existing customers", () => {
  let app: ReturnType<typeof buildServer>;
  let store: DeviceBridgeStore;
  let admin: Record<string, string>;
  let device: Record<string, string>;
  const code = "old-customers-test";
  const consoleUrl = `/api/v1/agent/devices/${code}/old-customers`;
  const syncUrl = `/api/v1/bridge/devices/${code}/old-customers`;
  const session = "S:owner_alice";
  const snapshot = { account_id: "owner", complete: true, contacts: [{ conversation_id: session, nickname: "老客户甲" }] };

  beforeEach(async () => {
    vi.stubEnv("REA_DATABASE_PATH", ":memory:");
    vi.stubEnv("AGENT_LLM_API_KEY", "test-only");
    vi.stubEnv("REA_DIFY_BASE_URL", "http://127.0.0.1:5999/v1");
    vi.stubEnv("REA_DIFY_API_KEY", "test-only");
    app = buildServer();
    const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "local-admin", password: "local-demo-only" } });
    admin = { authorization: `Bearer ${login.json().access_token}` };
    const id = app.db.prepare("INSERT INTO service_positions(position_name,status,data_json) VALUES ('测试岗位','enabled','{}') RETURNING id").get()!.id;
    app.db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES (?,'enabled',?)")
      .run(code, JSON.stringify({ device_code: code, position_id: id }));
    store = new DeviceBridgeStore(app.db);
    device = { authorization: `Bearer ${store.pair(code)}` };
    store.heartbeat(code, "online", "owner");
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const list = (url = consoleUrl, headers = admin) => app.inject({ url, headers });
  const sync = (payload = snapshot, headers = device) => app.inject({ method: "POST", url: syncUrl, headers, payload });
  const change = (ids: number[], allowed: boolean, account_id = "owner") => app.inject({
    method: "PUT", url: consoleUrl, headers: admin, payload: { account_id, ids, allowed },
  });
  const chat = (session_key = session) => app.inject({ method: "POST", url: "/api/v1/agent/chat", headers: device,
    payload: { device_code: code, session_key, text: "想了解岗位" },
  });

  it("stores one complete baseline per account, default paused, without resetting operator choices", async () => {
    expect((await list()).json()).toMatchObject({ state: "waiting", total: 0 });
    expect((await sync({ ...snapshot, complete: false })).statusCode).toBe(422);
    expect((await sync(snapshot, admin)).statusCode).toBe(401);
    expect((await sync({ ...snapshot, account_id: "wrong" })).statusCode).toBe(409);
    expect((await sync({ ...snapshot, contacts: [{ conversation_id: "R:group", nickname: "群" }] })).statusCode).toBe(422);
    expect((await sync({ ...snapshot, contacts: [...snapshot.contacts, { conversation_id: "S:alice_owner", nickname: "老客户甲" }] })).statusCode).toBe(200);
    const loaded = (await list()).json();
    expect(loaded).toMatchObject({ state: "saved", total: 1, items: [{ nickname: "老客户甲", allowed: false }] });
    const id = loaded.items[0].id;
    expect((await change([id, id + 900], true)).statusCode).toBe(409);
    expect((await list()).json().items[0].allowed).toBe(false);
    expect((await change([id], true)).statusCode).toBe(200);
    expect((await sync({ ...snapshot, contacts: [...snapshot.contacts, { conversation_id: "S:owner_new", nickname: "新客户" }] })).statusCode).toBe(200);
    expect((await list()).json()).toMatchObject({ total: 1, items: [{ id, allowed: true }] });
    store.heartbeat(code, "online", "other");
    expect((await list()).json()).toMatchObject({ state: "waiting", total: 0 });
    expect((await change([id], false)).statusCode).toBe(409);
    expect((await sync({ account_id: "other", complete: true, contacts: [] })).statusCode).toBe(200);
    expect((await list()).json()).toMatchObject({ state: "saved", total: 0 });
    store.heartbeat(code, "online", "owner");
    expect((await list()).json().items[0].allowed).toBe(true);
    const outsider = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "local-recruiter", password: "local-demo-only" } });
    expect((await list(consoleUrl, { authorization: `Bearer ${outsider.json().access_token}` })).statusCode).toBe(403);
  });

  it.each(["agent", "dify"])("honors paused and allowed records on the %s server path", async provider => {
    app.db.prepare("UPDATE agent_devices SET data_json=json_set(data_json,'$.reply_provider',?) WHERE json_extract(data_json,'$.device_code')=?")
      .run(provider, code);
    const model = vi.fn(async () => new Response(JSON.stringify(provider === "dify"
      ? { answer: "您想了解哪方面？", conversation_id: "fixture" }
      : { choices: [{ message: { content: '{"messages":[{"type":"text","content":"您想了解哪方面？"}]}' } }] })));
    vi.stubGlobal("fetch", model);
    await sync();
    expect((await chat()).json()).toMatchObject({ ok: false, code: "old_customer_paused" });
    expect((await chat("S:alice_owner")).json()).toMatchObject({ ok: false, code: "old_customer_paused" });
    expect(model).not.toHaveBeenCalled();
    expect((await chat("S:owner_new")).json()).toMatchObject({ ok: true });
    const id = (await list()).json().items[0].id;
    await change([id], true);
    expect((await chat()).json()).toMatchObject({ ok: true });
  });
});
