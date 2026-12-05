import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { buildServer } from "../src/server.js";
import { DeviceBridgeStore } from "../src/modules/messaging/device-bridge.js";

describe("device queue visibility", () => {
  let app: ReturnType<typeof buildServer>;
  let store: DeviceBridgeStore;
  let admin: Record<string, string>;
  let device: Record<string, string>;
  const code = "queue-visibility-test";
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
    app.db.prepare("INSERT INTO agent_conversations(device_code,customer_id,nickname) VALUES (?,?,?)")
      .run(code, 123, "张三");
    store = new DeviceBridgeStore(app.db);
    device = { authorization: `Bearer ${store.pair(code)}` };
    store.heartbeat(code, "online", "owner");
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const addCommand = (input: {
    status: string; kind?: string; customer_id?: number; contact_id?: string;
    content?: string; created_at?: number; error?: string;
  }): string => {
    const id = randomUUID();
    app.db.prepare(`INSERT INTO bridge_commands
      (id,device_code,customer_id,contact_id,content,idempotency_key,status,lease_token,lease_until,created_at,kind,error)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, code, input.customer_id ?? 123, input.contact_id ?? "S:owner_123",
        input.content ?? "内容", `test:${id}`, input.status, "", 0,
        input.created_at ?? Date.now(), input.kind ?? "message", input.error ?? "");
    return id;
  };
  const queue = (query = "", headers = admin) => app.inject({ url: `${base}/queue${query}`, headers });
  const retry = (id: string) => app.inject({ method: "POST", url: `${base}/queue/${id}/retry`, headers: admin, payload: {} });
  const pending = () => app.inject({ url: `${base}/pending`, headers: admin });
  const heartbeat = (payload: Record<string, unknown>) => app.inject({
    method: "POST", url: `/api/v1/bridge/devices/${code}/heartbeat`, headers: device,
    payload: { state: "online", account_id: "owner", ...payload },
  });

  it("returns nickname from the conversation and truncates content to 60 characters", async () => {
    addCommand({ status: "queued", content: "面".repeat(70), created_at: 1000 });
    addCommand({ status: "failed", customer_id: 999, contact_id: "S:owner_999", content: "短内容", created_at: 2000, error: "" });
    const body = (await queue()).json();
    expect(body.total).toBe(2);
    expect(body.counts).toMatchObject({ queued: 1, claimed: 0, failed: 1, unknown: 0 });
    // claimed > queued > unknown > failed：queued 在 failed 前面。
    expect(body.items.map((item: { status: string }) => item.status)).toEqual(["queued", "failed"]);
    expect(body.items[0]).toMatchObject({
      nickname: "张三", contact_id: "S:owner_123", retry_count: 0,
      content_preview: `${"面".repeat(60)}…`, created_at: 1000, lease_until: 0, error: "",
    });
    // 没有会话记录时用 contact_id 兜底，error 原样返回空串。
    expect(body.items[1]).toMatchObject({ nickname: "S:owner_999", error: "" });
  });

  it("rejects retry for every status except failed", async () => {
    const queued = addCommand({ status: "queued" });
    const claimed = addCommand({ status: "claimed" });
    const unknown = addCommand({ status: "unknown" });
    for (const id of [queued, claimed, unknown]) {
      const response = await retry(id);
      expect(response.statusCode).toBe(409);
      expect(response.json().detail).toBe("只有失败的指令可以重试");
    }
    // unknown 永远不可重试，状态保持不变。
    expect(app.db.prepare("SELECT status FROM bridge_commands WHERE id=?").get(unknown)!.status).toBe("unknown");
  });

  it("resets a failed command to queued without touching created_at", async () => {
    const id = addCommand({ status: "failed", created_at: 1234, error: "抢不到前台" });
    const response = await retry(id);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, id });
    expect(app.db.prepare("SELECT status,lease_token,lease_until,receipt_at,error,created_at FROM bridge_commands WHERE id=?").get(id))
      .toMatchObject({ status: "queued", lease_token: "", lease_until: 0, receipt_at: null, error: "", created_at: 1234 });
  });

  it("returns 403 for a device outside the recruiter scope or another tenant", async () => {
    const outsider = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "local-recruiter", password: "local-demo-only" } });
    expect((await queue("", { authorization: `Bearer ${outsider.json().access_token}` })).statusCode).toBe(403);

    app.db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES ('other','enabled',?)")
      .run(JSON.stringify({ device_code: "other-tenant" }));
    app.db.prepare("UPDATE agent_devices SET tenant_id=2 WHERE json_extract(data_json,'$.device_code')='other-tenant'").run();
    expect((await app.inject({ url: "/api/v1/agent/devices/other-tenant/queue", headers: admin })).statusCode).toBe(403);
  });

  it("fails closed when the device exists in neither agent_devices nor bridge_devices", async () => {
    // 纯不存在的 device_code：admin 也必须 403（canAccessDevice 对 admin 恒真，靠租户校验兜底）。
    const response = await app.inject({ url: "/api/v1/agent/devices/no-such-device/queue", headers: admin });
    expect(response.statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/v1/agent/devices/no-such-device/queue/x/retry", headers: admin, payload: {} })).statusCode)
      .toBe(403);
  });

  it("fails closed for orphan commands after the device row is deleted", async () => {
    // 设备删除只删 agent_devices，bridge_commands 会残留；这些孤儿指令不能被任何租户读到/重排。
    const id = addCommand({ status: "queued" });
    app.db.prepare("DELETE FROM agent_devices WHERE json_extract(data_json,'$.device_code')=?").run(code);
    expect((await queue()).statusCode).toBe(403);
    expect((await retry(id)).statusCode).toBe(403);
  });

  it("refuses retry when the failure reason suggests the message may already be sent", async () => {
    // failed 不代表没发出去：客户端把「已发但未回读到唯一新消息」也报成 failed，重试会重复发送。
    for (const error of ["发送后未回读到唯一新消息，请核对落点", "结果未知", "消息已贴到输入框"]) {
      const id = addCommand({ status: "failed", error });
      const response = await retry(id);
      expect(response.statusCode).toBe(409);
      expect(response.json().detail).toBe("该指令可能已经发出，请先到会话里核对实际落点，不要重试");
      expect(app.db.prepare("SELECT status,error FROM bridge_commands WHERE id=?").get(id))
        .toMatchObject({ status: "failed", error });
    }
  });

  it("retries a failed command when error is empty or an ordinary reason", async () => {
    const empty = addCommand({ status: "failed", error: "" });
    expect((await retry(empty)).statusCode).toBe(200);
    expect(app.db.prepare("SELECT status FROM bridge_commands WHERE id=?").get(empty)!.status).toBe("queued");

    const ordinary = addCommand({ status: "failed", error: "抢不到前台" });
    expect((await retry(ordinary)).statusCode).toBe(200);
    expect(app.db.prepare("SELECT status FROM bridge_commands WHERE id=?").get(ordinary)!.status).toBe("queued");
  });

  it("does not return succeeded commands in the default list", async () => {
    addCommand({ status: "succeeded" });
    const body = (await queue()).json();
    expect(body.total).toBe(0);
    expect(body.items).toEqual([]);
    expect(body.counts).toMatchObject({ queued: 0, claimed: 0, failed: 0, unknown: 0 });
  });

  it("reports queue_depth per device as queued plus claimed", async () => {
    addCommand({ status: "queued" });
    addCommand({ status: "queued" });
    addCommand({ status: "claimed" });
    addCommand({ status: "failed" });
    const response = await app.inject({ url: "/api/v1/agent/devices", headers: admin });
    expect(response.statusCode).toBe(200);
    const row = response.json().items.find((item: { device_code: string }) => item.device_code === code);
    expect(row.queue_depth).toBe(3);
  });

  it("replaces the pending snapshot only when heartbeat carries pending_items", async () => {
    const first = {
      conv_id: "S:owner_1", nickname: "甲", preview: "面试点为冠宇商务中心", queued_at: 1796212691, error: "抢不到前台",
    };
    expect((await heartbeat({ pending_items: [first] })).statusCode).toBe(200);
    const saved = (await pending()).json();
    expect(saved.items).toEqual([first]);
    expect(saved.captured_at).toBeGreaterThan(0);

    // 老客户端不带字段：快照保持不动。
    expect((await heartbeat({})).statusCode).toBe(200);
    expect((await pending()).json().items).toEqual([first]);

    // 带新列表：整表替换，不追加。
    const second = { conv_id: "S:owner_2", nickname: "乙", preview: "新消息", queued_at: 1796212700, error: "" };
    expect((await heartbeat({ pending_items: [second] })).statusCode).toBe(200);
    expect((await pending()).json().items).toEqual([second]);
  });

  it("truncates more than 20 pending items and still succeeds the heartbeat", async () => {
    const items = Array.from({ length: 25 }, (_, index) => ({
      conv_id: `S:owner_${index}`, nickname: `客户${index}`, preview: "内容",
      queued_at: 1796212691 + index, error: "",
    }));
    const response = await heartbeat({ pending_items: items });
    expect(response.statusCode).toBe(200);
    expect((await pending()).json().items).toHaveLength(20);
  });
  it("protects the real queue and keeps submission distinct from the client receipt",async()=>{
    const syncUrl=`/api/v1/bridge/devices/${code}/reply-queue/sync`;
    const snapshot={account_id:"owner",epoch:"run",sequence:1,observed_at:Date.now(),total:1,executable:1,
      items:[{conv_id:"S:owner_123",message_id:"42",version:"version",state:"pending",order:1,count:1}]};
    expect((await app.inject({method:"POST",url:syncUrl,payload:snapshot})).statusCode).toBe(401);
    expect((await app.inject({method:"POST",url:syncUrl,headers:device,payload:snapshot})).statusCode).toBe(200);
    const view=await app.inject({url:`${base}/reply-queue`,headers:admin});
    expect(view.statusCode).toBe(200);expect(view.json().supported).toBe(true);
    const operation=await app.inject({method:"POST",url:`${base}/reply-queue/control`,headers:admin,
      payload:{account_id:"owner",epoch:"run",conv_id:"S:owner_123",version:"version",action:"pause"}});
    expect(operation.statusCode).toBe(200);expect(operation.json().status).toBe("pending");
    const polled=await app.inject({method:"POST",url:syncUrl,headers:device,payload:{...snapshot,sequence:2}});
    expect(polled.json().controls[0].id).toBe(operation.json().id);
    const outsider=await app.inject({method:"POST",url:"/api/v1/auth/login",payload:{username:"local-recruiter",password:"local-demo-only"}});
    const headers={authorization:`Bearer ${outsider.json().access_token}`};
    expect((await app.inject({url:`${base}/reply-queue`,headers})).statusCode).toBe(403);
    expect((await app.inject({method:"POST",url:`${base}/reply-queue/control`,headers,payload:{}})).statusCode).toBe(403);
    expect((await app.inject({url:"/api/v1/agent/devices/deleted/reply-queue",headers:admin})).statusCode).toBe(403);
  });
});
