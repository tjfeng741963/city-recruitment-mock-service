import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildServer } from "../src/server.js";
import { DeviceBridgeStore } from "../src/modules/messaging/device-bridge.js";

// 账号级急停（2026-12-03）：后端拦住 AI 生成、客户消息照常入库、
// 待回复队列支持「不回复」标记。客户端不读 ai_paused，所以拦在 /agent/chat。
describe("账号急停：拦截 AI 回复与待回复队列", () => {
  let app: ReturnType<typeof buildServer>;
  let store: DeviceBridgeStore;
  let admin: Record<string, string>;
  let device: Record<string, string>;
  let positionId: number;
  const code = "account-pause-test";
  const base = `/api/v1/agent/devices/${code}`;

  beforeEach(async () => {
    vi.stubEnv("REA_DATABASE_PATH", ":memory:");
    vi.stubEnv("REA_MESSAGE_CHANNEL_PROVIDER", "bridge");
    app = buildServer();
    await app.ready();
    const login = await app.inject({
      method: "POST", url: "/api/v1/auth/login",
      payload: { username: "local-admin", password: "local-demo-only" },
    });
    admin = { authorization: `Bearer ${login.json().access_token}` };

    const position = app.db.prepare(
      "INSERT INTO service_positions(position_name,status,data_json) VALUES (?,?,?) RETURNING id",
    ).get("地铁安检员", "enabled", JSON.stringify({ wage_text: "22元/小时", place: "陈村基地" })) as { id: number };
    positionId = Number(position.id);

    app.db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES (?,'enabled',?)")
      .run(code, JSON.stringify({ device_code: code, position_id: positionId }));
    store = new DeviceBridgeStore(app.db);
    device = { authorization: `Bearer ${store.pair(code)}` };
    store.heartbeat(code, "online", "owner");
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const setControl = (paused: boolean, headers = admin) => app.inject({
    method: "PUT", url: `${base}/ai-control`, headers, payload: { paused },
  });
  const pause = async () => {
    const body = (await setControl(true)).json();
    expect(body.paused).toBe(true);
    return Number(body.paused_at);
  };
  const chat = (payload: Record<string, unknown> = {}) => app.inject({
    method: "POST", url: "/api/v1/agent/chat", headers: device,
    payload: { device_code: code, session_key: "S:owner_1", text: "你们还招人吗", ...payload },
  });
  const catchup = (headers = admin) => app.inject({ url: `${base}/catchup`, headers });
  const dismiss = (customerIds: unknown[], headers = admin) => app.inject({
    method: "POST", url: `${base}/catchup/dismiss`, headers, payload: { customer_ids: customerIds },
  });
  const restore = (customerId: number, headers = admin) => app.inject({
    method: "DELETE", url: `${base}/catchup/dismiss/${customerId}`, headers,
  });
  const bridgeCommands = () => app.db.prepare("SELECT COUNT(*) AS n FROM bridge_commands WHERE device_code=?")
    .get(code)!.n as number;

  const sqlTime = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 19);
  const addConversation = (customerId: number) => {
    app.db.prepare(`INSERT INTO agent_conversations
      (device_code,customer_id,nickname,takeover,recruit_status,external_conversation_id,account_id)
      VALUES (?,?,?,0,'none',?,'owner')`).run(code, customerId, `客户${customerId}`, `S:owner_${customerId}`);
  };
  const addMessage = (customerId: number, direction: "inbound" | "outbound", content: string, at: number) => {
    app.db.prepare("INSERT INTO agent_messages(device_code,customer_id,direction,content,created_at) VALUES (?,?,?,?,?)")
      .run(code, customerId, direction, content, sqlTime(at));
  };

  const mockModel = () => {
    vi.stubEnv("AGENT_LLM_API_KEY", "test-only");
    const mock = vi.fn(async () => new Response(JSON.stringify({
      model: "deepseek-chat",
      choices: [{ message: { content: JSON.stringify({ messages: [{ type: "text", content: "我们还在招人。" }] }) } }],
    })));
    vi.stubGlobal("fetch", mock);
    return mock;
  };

  it("设备暂停时 /agent/chat 返回 reply_mode_pending，且不生成回复、不产生 bridge_commands", async () => {
    const model = mockModel();
    await pause();

    const response = await chat();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ok: false, code: "reply_mode_pending" });
    expect(String(response.json().detail)).toContain("账号已暂停");
    // 借用旧 code 只是兼容客户端；后端必须真的没调模型、没入队。
    expect(model).not.toHaveBeenCalled();
    expect(bridgeCommands()).toBe(0);
    expect(app.db.prepare("SELECT COUNT(*) AS n FROM agent_messages WHERE device_code=? AND direction='outbound'")
      .get(code)!.n).toBe(0);
  });

  it("未暂停时正常生成回复", async () => {
    const model = mockModel();
    const response = await chat();
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.ok).toBe(true);
    expect(body.reply.messages[0]).toEqual({ type: "text", content: "我们还在招人。" });
    expect(model).toHaveBeenCalledTimes(1);
  });

  it("暂停时人工发送仍然成功入队", async () => {
    await pause();
    // 人工发送走 bridge_commands，需要联系人映射（与 AI 生成链路无关）。
    const customerId = store.contact(code, "S:owner_1", "客户1");
    const response = await app.inject({
      method: "POST", url: "/api/v1/agent/manual-reply", headers: admin,
      payload: { device_code: code, customer_id: customerId, content: "我来看一下，稍等" },
    });
    expect(response.statusCode).toBe(202);
    expect(response.json().command_status).toBe("queued");
    expect(bridgeCommands()).toBe(1);
  });

  it("catchup 排除已标记「不回复」的客户", async () => {
    const pausedAt = await pause();
    const after = pausedAt + 60_000;
    addConversation(201);
    addConversation(202);
    addMessage(201, "inbound", "在吗", after);
    addMessage(202, "inbound", "工资多少", after + 1000);

    expect((await catchup()).json().items.map((item: { customer_id: number }) => item.customer_id)).toEqual([202, 201]);
    const marked = await dismiss([201]);
    expect(marked.statusCode).toBe(200);
    expect(marked.json()).toEqual({ ok: true, dismissed: 1 });
    expect((await catchup()).json().items.map((item: { customer_id: number }) => item.customer_id)).toEqual([202]);
  });

  it("dismiss 幂等、跳过非法值、越权返回 403", async () => {
    await pause();
    const first = await dismiss([301, 301, -1, "abc", 3.5, 0]);
    expect(first.statusCode).toBe(200);
    // 只保留 301：非法值与 0 跳过，重复值去重。
    expect(first.json()).toEqual({ ok: true, dismissed: 1 });
    expect((await dismiss([301])).json()).toEqual({ ok: true, dismissed: 1 });
    expect(app.db.prepare("SELECT COUNT(*) AS n FROM agent_catchup_dismissed WHERE device_code=?").get(code)!.n).toBe(1);

    const outsider = await app.inject({
      method: "POST", url: "/api/v1/auth/login",
      payload: { username: "local-recruiter", password: "local-demo-only" },
    });
    const outsiderHeaders = { authorization: `Bearer ${outsider.json().access_token}` };
    expect((await dismiss([301], outsiderHeaders)).statusCode).toBe(403);
    expect((await restore(301, outsiderHeaders)).statusCode).toBe(403);
    expect((await dismiss([301], {})).statusCode).toBe(403);
  });

  it("DELETE 取消「不回复」后客户重新出现在列表里", async () => {
    const pausedAt = await pause();
    addConversation(401);
    addMessage(401, "inbound", "我想来面试", pausedAt + 1000);
    await dismiss([401]);
    expect((await catchup()).json().total).toBe(0);

    const restored = await restore(401);
    expect(restored.statusCode).toBe(200);
    expect(restored.json()).toEqual({ ok: true, removed: 1 });
    expect((await catchup()).json().items.map((item: { customer_id: number }) => item.customer_id)).toEqual([401]);
    // 再删一次：没有记录也算成功（幂等）。
    expect((await restore(401)).json()).toEqual({ ok: true, removed: 0 });
  });

  it("waiting_seconds 按最后一条客户消息到当前时间计算", async () => {
    const now = Date.now();
    await pause();
    // 暂停时刻改到 10 分钟前，让客户消息落在暂停窗口内。
    app.db.prepare("UPDATE agent_account_controls SET paused_at=? WHERE device_code=?").run(now - 600_000, code);
    addConversation(501);
    addMessage(501, "inbound", "还在吗", now - 120_000);

    const item = (await catchup()).json().items[0];
    expect(item.customer_id).toBe(501);
    expect(item.dismissed).toBe(false);
    expect(item.waiting_seconds).toBeGreaterThanOrEqual(119);
    expect(item.waiting_seconds).toBeLessThanOrEqual(123);
  });

  it("恢复急停返回剩余待回复条数 pending_catchup", async () => {
    const pausedAt = await pause();
    const after = pausedAt + 1000;
    addConversation(601);
    addConversation(602);
    addMessage(601, "inbound", "在吗", after);
    addMessage(602, "inbound", "多少钱", after);
    await dismiss([601]);

    const resumed = await setControl(false);
    expect(resumed.statusCode).toBe(200);
    const body = resumed.json();
    expect(body.paused).toBe(false);
    expect(body.pending_catchup).toBe(1);

    // 没有暂停记录时恢复，按 0 返回，不能让前端报错。
    const again = await setControl(false);
    expect(again.json().pending_catchup).toBe(0);
  });
});
