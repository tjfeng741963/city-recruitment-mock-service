import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";
import { DeviceBridgeStore } from "../src/modules/messaging/device-bridge.js";
import { syncReplyQueue } from "../src/modules/agent/client-reply-queue.js";

const device = "local-device-001";
const conv = "S:owner_peer";
const customer = 700001;

const item = (state: string) => ({
  conv_id: conv, message_id: "10", version: "v1", state, order: 1,
  nickname: "示例客户A", preview: "你好", queued_at: Math.floor(Date.now() / 1000),
  count: 1, error: state === "held" ? "开场发送失败，暂停本轮，待人工核对" : "",
  reply_preview: "", priority: 0,
});

describe("重启会话：清未读 + 下发重跑指令", () => {
  let app: FastifyInstance;
  let sequence = 0;

  const sync = (state: string, canReconcile = true, receipts: object[] = []) => {
    sequence += 1;
    return syncReplyQueue(app.db, device, {
      account_id: "owner", epoch: "run-1", sequence, observed_at: Date.now(),
      items: [{ ...item(state), can_reconcile_reply: canReconcile }], total: 1, receipts,
      executable: ["pending", "generating", "sending", "failed"].includes(state) ? 1 : 0,
    });
  };
  const restart = () => app.inject({
    method: "PUT", url: `/api/v1/agent/conversations/${customer}/restart?device_code=${device}`,
  });
  const setPhase = (phase: string, lastError: string) => {
    app.db.prepare(`INSERT INTO agent_conversation_state(session_key,device_code,phase,last_error)
      VALUES (?,?,?,?) ON CONFLICT(device_code,session_key) DO UPDATE SET phase=excluded.phase,last_error=excluded.last_error`)
      .run(conv, device, phase, lastError);
  };

  beforeAll(async () => {
    process.env.REA_DATABASE_PATH = ":memory:";
    app = buildServer();
    await app.ready();
    app.db.prepare("UPDATE agent_conversations SET external_conversation_id=? WHERE device_code=? AND customer_id=?")
      .run(conv, device, customer);
    const bridge = new DeviceBridgeStore(app.db);
    bridge.pair(device);
    bridge.heartbeat(device, "online", "owner");
  });

  afterAll(async () => { await app.close(); });

  it("held 轮次：请求客户端核对，不能把待核对说成已恢复", async () => {
    sync("held");
    setPhase("held", "开场发送失败，暂停本轮，待人工核对");
    app.db.prepare("UPDATE agent_conversations SET unread=3 WHERE device_code=? AND customer_id=?").run(device, customer);

    const response = await restart();

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: true,
      ok: true,
      unread_cleared: true,
      phase_reset: false,
      controls: [{ conv_id: conv, action: "reconcile_reply", status: "pending" }],
    });
    expect(app.db.prepare("SELECT state,recruit_status,unread FROM agent_conversations WHERE device_code=? AND customer_id=?")
      .get(device, customer)).toMatchObject({ state: "active", recruit_status: "none", unread: 0 });
    expect(app.db.prepare("SELECT phase,last_error FROM agent_conversation_state WHERE device_code=? AND session_key=?")
      .get(device, conv)).toMatchObject({ phase: "held", last_error: "开场发送失败，暂停本轮，待人工核对" });
    const [command] = sync("held").controls;
    expect(command).toMatchObject({ conv_id: conv, action: "reconcile_reply" });
    expect((await restart()).json()).toMatchObject({ controls: [{ id: command.id }] });
    sync("held", true, [{ id: command.id, status: "rejected", reason: "未能确认本轮未发出" }]);
    expect(app.db.prepare("SELECT action,status,reason FROM client_reply_controls WHERE id=?")
      .get(command.id)).toMatchObject({ action: "reconcile_reply", status: "rejected", reason: "未能确认本轮未发出" });
    // 客户端上报的快照是事实，服务端不能改写成 pending 冒充客户端已重排队。
    const snapshot = app.db.prepare("SELECT items_json FROM client_reply_queue WHERE device_code=?").get(device) as { items_json: string };
    expect(JSON.parse(snapshot.items_json)[0]).toMatchObject({ state: "held" });
  });

  it("非 held 轮次：不误下发指令，未读本来为 0 时如实返回", async () => {
    sync("pending");
    app.db.prepare("UPDATE agent_conversations SET unread=0 WHERE device_code=? AND customer_id=?").run(device, customer);

    const body = (await restart()).json();

    expect(body).toMatchObject({ ok: true, unread_cleared: false, controls: [] });
    expect(body.controls_note).toContain("没有需要核对");
  });

  it("收件人待核验的 held 不解除：重跑无效且可能误发", async () => {
    sync("held", false);
    setPhase("held", "待确认发送对象，请先核对企微备注");

    const body = (await restart()).json();

    expect(body).toMatchObject({ phase_reset: false, controls: [] });
    expect(body.controls_note).toContain("暂未上报重启核对能力");
    expect(app.db.prepare("SELECT phase FROM agent_conversation_state WHERE device_code=? AND session_key=?")
      .get(device, conv)).toMatchObject({ phase: "held" });
  });

  it("结果未知时只请求核对，保留挂起；回执失效不占用后续请求", async () => {
    sync("unknown");
    setPhase("held", "发送结果未知，出站回读超时");
    const body = (await restart()).json();
    expect(body).toMatchObject({ phase_reset: false, controls: [{ action: "reconcile_reply", status: "pending" }] });
    const id = body.controls[0].id;
    sync("unknown", true, [{ id, status: "expired", reason: "来信已变化" }]);
    expect((await restart()).json().controls[0].id).not.toBe(id);
    const next = sync("unknown").controls;
    sync("unknown", true, [{ id: next[0].id, status: "rejected", reason: "结果仍未知" }]);
  });

  it("老客户端没有队列快照时仍成功，老字段照写并说明未下发原因", async () => {
    app.db.prepare("DELETE FROM client_reply_queue WHERE device_code=?").run(device);
    app.db.prepare("UPDATE agent_conversations SET unread=2 WHERE device_code=? AND customer_id=?").run(device, customer);

    const body = (await restart()).json();

    expect(body).toMatchObject({ success: true, ok: true, unread_cleared: true, controls: [] });
    expect(body.controls_note).toContain("尚未同步");
    expect(app.db.prepare("SELECT unread FROM agent_conversations WHERE device_code=? AND customer_id=?")
      .get(device, customer)).toMatchObject({ unread: 0 });
  });
});
