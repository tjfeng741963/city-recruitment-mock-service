import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildServer } from "../src/server.js";
import { DeviceBridgeStore } from "../src/modules/messaging/device-bridge.js";

describe("AI 急停与回复归属", () => {
  let app: ReturnType<typeof buildServer>;
  let store: DeviceBridgeStore;
  let admin: Record<string, string>;
  let device: Record<string, string>;
  const code = "ai-control-test";
  const base = `/api/v1/agent/devices/${code}`;

  beforeEach(async () => {
    vi.stubEnv("REA_DATABASE_PATH", ":memory:");
    vi.stubEnv("AGENT_LLM_API_KEY", "test-only");
    vi.stubEnv("REA_DIFY_BASE_URL", "http://127.0.0.1:5999/v1");
    vi.stubEnv("REA_DIFY_API_KEY", "test-only");
    app = buildServer();
    const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "local-admin", password: "local-demo-only" } });
    admin = { authorization: `Bearer ${login.json().access_token}` };
    app.db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES (?,'enabled',?)")
      .run(code, JSON.stringify({ device_code: code }));
    store = new DeviceBridgeStore(app.db);
    device = { authorization: `Bearer ${store.pair(code)}` };
    store.heartbeat(code, "online", "owner");
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const control = (headers = admin) => app.inject({ url: `${base}/ai-control`, headers });
  const setControl = (paused: boolean, headers = admin) => app.inject({
    method: "PUT", url: `${base}/ai-control`, headers, payload: { paused },
  });
  const config = () => app.inject({ url: `/api/v1/bridge/devices/${code}/config`, headers: device });
  const catchup = (headers = admin) => app.inject({ url: `${base}/catchup`, headers });
  const conversations = () => app.inject({ url: `/api/v1/agent/conversations?device_code=${code}`, headers: admin });

  const sqlTime = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 19);

  const addConversation = (input: {
    customerId: number; nickname?: string; takeover?: number; recruitStatus?: string;
    externalId?: string; accountId?: string;
  }) => {
    app.db.prepare(`INSERT INTO agent_conversations
      (device_code,customer_id,nickname,takeover,recruit_status,external_conversation_id,account_id)
      VALUES (?,?,?,?,?,?,?)`).run(
      code, input.customerId, input.nickname ?? `客户${input.customerId}`,
      input.takeover ?? 0, input.recruitStatus ?? "none",
      input.externalId ?? `S:owner_${input.customerId}`, input.accountId ?? "owner",
    );
  };

  const addMessage = (customerId: number, direction: "inbound" | "outbound", content: string, at: number) => {
    app.db.prepare("INSERT INTO agent_messages(device_code,customer_id,direction,content,created_at) VALUES (?,?,?,?,?)")
      .run(code, customerId, direction, content, sqlTime(at));
  };

  const addOldCustomer = (customerId: number, allowed: number) => {
    app.db.prepare("INSERT OR IGNORE INTO old_customer_baselines(tenant_id,account_id,received_at) VALUES (1,'owner',?)")
      .run(Date.now());
    app.db.prepare(`INSERT INTO old_customer_members(tenant_id,account_id,conversation_id,nickname,allowed)
      VALUES (1,'owner',?,?,?)`).run(`S:owner_${customerId}`, `客户${customerId}`, allowed);
  };

  it("GET 无记录时返回未暂停的默认值", async () => {
    const response = await control();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      paused: false, paused_at: null, resumed_at: null, updated_by: "", updated_at: 0,
    });
  });

  it("PUT true 写 paused_at，重复置 true 不覆盖原 paused_at", async () => {
    const first = await setControl(true);
    expect(first.statusCode).toBe(200);
    const body = first.json();
    expect(body.paused).toBe(true);
    expect(body.paused_at).toBeGreaterThan(0);
    expect(body.updated_by).toBe("local-admin");

    // 直接改成一个固定旧值，再置一次 true；若实现覆盖了 paused_at 就会变成 now。
    app.db.prepare("UPDATE agent_account_controls SET paused_at=1000 WHERE device_code=?").run(code);
    const again = await setControl(true);
    expect(again.statusCode).toBe(200);
    expect(again.json().paused_at).toBe(1000);
    expect(app.db.prepare("SELECT paused_at FROM agent_account_controls WHERE device_code=?").get(code)!.paused_at).toBe(1000);
  });

  it("PUT false 写 resumed_at 并清空 paused_at", async () => {
    await setControl(true);
    const response = await setControl(false);
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.paused).toBe(false);
    expect(body.paused_at).toBeNull();
    expect(body.resumed_at).toBeGreaterThan(0);
    expect(app.db.prepare("SELECT paused,paused_at,resumed_at FROM agent_account_controls WHERE device_code=?").get(code))
      .toMatchObject({ paused: 0, paused_at: null });
  });

  it("越权设备、跨租户和不存在的设备都返回 403", async () => {
    const outsider = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "local-recruiter", password: "local-demo-only" } });
    const outsiderHeaders = { authorization: `Bearer ${outsider.json().access_token}` };
    expect((await control(outsiderHeaders)).statusCode).toBe(403);
    expect((await setControl(true, outsiderHeaders)).statusCode).toBe(403);

    app.db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES ('other','enabled',?)")
      .run(JSON.stringify({ device_code: "other-tenant" }));
    app.db.prepare("UPDATE agent_devices SET tenant_id=2 WHERE json_extract(data_json,'$.device_code')='other-tenant'").run();
    expect((await app.inject({ url: "/api/v1/agent/devices/other-tenant/ai-control", headers: admin })).statusCode).toBe(403);
    expect((await app.inject({ method: "PUT", url: "/api/v1/agent/devices/other-tenant/ai-control", headers: admin, payload: { paused: true } })).statusCode).toBe(403);

    expect((await app.inject({ url: "/api/v1/agent/devices/no-such-device/ai-control", headers: admin })).statusCode).toBe(403);
  });

  it("配置下发返回正确的 ai_paused", async () => {
    expect((await config()).json().ai_paused).toBe(false);
    await setControl(true);
    expect((await config()).json().ai_paused).toBe(true);
    await setControl(false);
    expect((await config()).json().ai_paused).toBe(false);
  });

  it("catchup 排除暂停期间已经回复过的会话", async () => {
    const pausedAt = (await setControl(true)).json().paused_at as number;
    const after = pausedAt + 60_000;
    addConversation({ customerId: 201 });
    addConversation({ customerId: 202 });
    addMessage(201, "inbound", "你们还招人吗", after);
    addMessage(201, "inbound", "在吗", after + 1000);
    addMessage(202, "inbound", "工资多少", after);
    addMessage(202, "outbound", "月薪 6000", after + 2000);

    const body = (await catchup()).json();
    expect(body.since).toBe(pausedAt);
    expect(body.total).toBe(1);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({
      customer_id: 201, nickname: "客户201", conversation_id: "S:owner_201",
      inbound_count: 2, inbound_preview: "在吗",
    });
    expect(body.items[0].last_inbound_at).toBe(sqlTime(after + 1000));
  });

  it("catchup 排除人工接管、已放弃和老客户暂停的会话", async () => {
    const pausedAt = (await setControl(true)).json().paused_at as number;
    const after = pausedAt + 60_000;
    addConversation({ customerId: 203, takeover: 1 });
    addConversation({ customerId: 204, recruitStatus: "disqualified" });
    addConversation({ customerId: 205 });
    addConversation({ customerId: 206 });
    addOldCustomer(205, 0);
    addOldCustomer(206, 1);
    for (const id of [203, 204, 205, 206]) addMessage(id, "inbound", `客户${id}的来信`, after);

    const body = (await catchup()).json();
    // 只有 allowed=1 的老客户 206 留下；allowed=0、接管、放弃都被排除。
    expect(body.items.map((item: { customer_id: number }) => item.customer_id)).toEqual([206]);
  });

  it("reply_owner 覆盖五种取值，账号暂停时优先显示 account_paused", async () => {
    addConversation({ customerId: 301 });
    addConversation({ customerId: 302, takeover: 1 });
    addConversation({ customerId: 303 });
    addConversation({ customerId: 304 });
    addOldCustomer(303, 0);
    addOldCustomer(304, 1);

    const before = (await conversations()).json().items as Array<{ customer_id: number; reply_owner: string; reply_owner_reason: string }>;
    const ownerOf = (id: number) => before.find((item) => item.customer_id === id)!.reply_owner;
    expect(ownerOf(301)).toBe("ai");
    expect(ownerOf(302)).toBe("human");
    expect(ownerOf(303)).toBe("old_customer_paused");
    expect(ownerOf(304)).toBe("old_customer_allowed");
    for (const item of before) expect(item.reply_owner_reason.length).toBeGreaterThan(0);

    // 账号暂停后所有会话都变成 account_paused，包括被人工接管的 302。
    await setControl(true);
    const after = (await conversations()).json().items as Array<{ customer_id: number; reply_owner: string }>;
    expect(after.every((item) => item.reply_owner === "account_paused")).toBe(true);
  });

  it("账号暂停时即使会话 takeover=1 也返回 account_paused", async () => {
    addConversation({ customerId: 401, takeover: 1 });
    await setControl(true);
    const item = (await conversations()).json().items.find((row: { customer_id: number }) => row.customer_id === 401);
    expect(item.reply_owner).toBe("account_paused");
  });
});
