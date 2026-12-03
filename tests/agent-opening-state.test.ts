import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";

// 开场「每个用户一次」的权威标记（2026-11-29）
// GET /api/v1/agent/opening/state + POST /api/v1/agent/opening/log
describe("agent opening state", () => {
  let app: FastifyInstance;
  let headers: Record<string, string>;
  const saved = { ...process.env };
  const conv = "S:1688858099955512_7881301178043258";

  beforeEach(async () => {
    process.env.REA_DATABASE_PATH = ":memory:";
    process.env.REA_MESSAGE_CHANNEL_PROVIDER = "bridge";
    process.env.REA_DIFY_PROVIDER = "mock";
    app = buildServer();
    await app.ready();

    const token = "test-device-token";
    const hash = createHash("sha256").update(token).digest("hex");
    app.db
      .prepare("INSERT INTO bridge_devices(device_code,token_hash,tenant_id) VALUES (?,?,?)")
      .run("AG-TEST", hash, 1);
    app.db
      .prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES (?,?,?)")
      .run("测试设备", "enabled", JSON.stringify({ device_code: "AG-TEST" }));
    app.db
      .prepare(
        `INSERT INTO agent_conversations(device_code,customer_id,nickname,external_conversation_id,tenant_id)
         VALUES (?,?,?,?,?)`,
      )
      .run("AG-TEST", 7, "客户", conv, 1);
    headers = { authorization: `Bearer ${token}` };
  });

  afterEach(async () => {
    await app?.close();
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });

  const state = async () =>
    (await app.inject({
      method: "GET",
      url: `/api/v1/agent/opening/state?device_code=AG-TEST&session_key=${encodeURIComponent(conv)}`,
      headers,
    })).json() as { ok: boolean; sent: boolean; sent_at: string; source: string };

  it("没发过开场时返回 sent=false", async () => {
    const body = await state();
    expect(body.ok).toBe(true);
    expect(body.sent).toBe(false);
    expect(body.source).toBe("");
  });

  it("authorizes only the current device, recipient and location configuration", async () => {
    app.db.prepare("UPDATE bridge_devices SET account_id=? WHERE device_code='AG-TEST'").run("1688858099955512");
    app.db.prepare(`UPDATE agent_devices SET data_json=json_set(data_json,'$.agent_position_id',1)
      WHERE json_extract(data_json,'$.device_code')='AG-TEST'`).run();
    app.db.prepare("UPDATE service_positions SET status='enabled' WHERE id=1").run();
    app.db.prepare(`INSERT INTO position_opening(position_id,seq,kind,content,status)
      VALUES (1,99,'location',?,'enabled')`).run(JSON.stringify({lng:113.3,lat:23.1,name:"正门",address:"园区正门"}));
    const opening = (await app.inject({url:"/api/v1/agent/opening?device_code=AG-TEST",headers})).json();
    const permission = (version = opening.opening_version, session = conv, code = "AG-TEST") => app.inject({
      url:`/api/v1/agent/opening/state?device_code=${code}&session_key=${encodeURIComponent(session)}&card_version=${version}&card_seq=99`, headers,
    });
    expect((await permission()).json()).toMatchObject({card_permission:"allow"});
    expect((await permission("stale")).json()).toMatchObject({card_permission:"hold"});
    expect((await permission(opening.opening_version,"S:foreign_peer")).json()).toMatchObject({card_permission:"hold"});
    expect((await permission(opening.opening_version,conv,"other-device")).statusCode).toBe(403);
    app.db.prepare("UPDATE agent_conversations SET takeover=1 WHERE external_conversation_id=?").run(conv);
    expect((await permission()).json()).toMatchObject({card_permission:"hold"});
  });

  it("回执 status=sent 后标记已发，且不会覆盖首次时间", async () => {
    const send = async () =>
      app.inject({
        method: "POST",
        url: "/api/v1/agent/opening/log",
        headers,
        payload: { session_key: conv, device_code: "AG-TEST", position_id: 0, seq: 1, kind: "text", status: "sent" },
      });
    expect((await send()).statusCode).toBe(200);
    const first = await state();
    expect(first.sent).toBe(true);
    expect(first.source).toBe("conversation");
    expect(first.sent_at).not.toBe("");

    // 再回执一次（客户端重试）不能把时间改掉
    await new Promise((r) => setTimeout(r, 20));
    await send();
    expect((await state()).sent_at).toBe(first.sent_at);
  });

  it("按企微账号判定：同一账号换设备仍然算发过", async () => {
    // 第二台设备，绑定同一个企微账号（模拟换机器）
    const token2 = "test-device-token-2";
    app.db
      .prepare("INSERT INTO bridge_devices(device_code,token_hash,tenant_id,account_id) VALUES (?,?,?,?)")
      .run("AG-TEST2", createHash("sha256").update(token2).digest("hex"), 1, "1688858099955512");
    app.db
      .prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES (?,?,?)")
      .run("测试设备2", "enabled", JSON.stringify({ device_code: "AG-TEST2" }));

    // 设备 1 发完开场并回执
    await app.inject({
      method: "POST",
      url: "/api/v1/agent/opening/log",
      headers,
      payload: { session_key: conv, device_code: "AG-TEST", position_id: 0, seq: 1, kind: "text", status: "sent" },
    });
    app.db.prepare("UPDATE agent_conversations SET account_id=? WHERE external_conversation_id=?")
      .run("1688858099955512", conv);

    // 换到设备 2 来问，仍然要回 sent=true
    const body = (await app.inject({
      method: "GET",
      url: `/api/v1/agent/opening/state?device_code=AG-TEST2&session_key=${encodeURIComponent(conv)}`,
      headers: { authorization: `Bearer ${token2}` },
    })).json() as { sent: boolean; source: string };
    expect(body.sent).toBe(true);
  });

  it("历史会话没有账号列也认（account_id 为空时按会话键匹配）", async () => {
    app.db.prepare("UPDATE agent_conversations SET opening_sent_at='2026-11-29 10:12:27', account_id='' WHERE external_conversation_id=?")
      .run(conv);
    app.db
      .prepare("INSERT INTO bridge_devices(device_code,token_hash,tenant_id,account_id) VALUES (?,?,?,?)")
      .run("AG-TEST3", createHash("sha256").update("t3").digest("hex"), 1, "1688858099955512");
    app.db
      .prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES (?,?,?)")
      .run("测试设备3", "enabled", JSON.stringify({ device_code: "AG-TEST3" }));
    const body = (await app.inject({
      method: "GET",
      url: `/api/v1/agent/opening/state?device_code=AG-TEST3&session_key=${encodeURIComponent(conv)}`,
      headers: { authorization: "Bearer t3" },
    })).json() as { sent: boolean };
    expect(body.sent).toBe(true);
  });

  it("失败回执不算发过", async () => {
    await app.inject({
      method: "POST",
      url: "/api/v1/agent/opening/log",
      headers,
      payload: { session_key: conv, device_code: "AG-TEST", position_id: 0, seq: 1, kind: "text", status: "failed" },
    });
    expect((await state()).sent).toBe(false);
  });

  it("列被清空但有 succeed 回执时仍算发过（双保险）", async () => {
    await app.inject({
      method: "POST",
      url: "/api/v1/agent/opening/log",
      headers,
      payload: { session_key: conv, device_code: "AG-TEST", position_id: 0, seq: 1, kind: "text", status: "sent" },
    });
    app.db.prepare("UPDATE agent_conversations SET opening_sent_at='' WHERE external_conversation_id=?").run(conv);
    const body = await state();
    expect(body.sent).toBe(true);
    expect(body.source).toBe("opening_log");
  });

  it("缺少 session_key 或未授权时拒绝", async () => {
    const missing = await app.inject({
      method: "GET",
      url: "/api/v1/agent/opening/state?device_code=AG-TEST",
      headers,
    });
    expect(missing.statusCode).toBe(422);
    const denied = await app.inject({
      method: "GET",
      url: `/api/v1/agent/opening/state?device_code=AG-TEST&session_key=${encodeURIComponent(conv)}`,
    });
    expect(denied.statusCode).toBe(403);
  });
});
