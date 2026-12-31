import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";
import { migrateDatabase } from "../src/db/migrate.js";
import { DeviceBridgeStore } from "../src/modules/messaging/device-bridge.js";

describe("independent device bridge", () => {
  let app: FastifyInstance;
  let admin: Record<string, string>;
  let device: Record<string, string>;
  const saved = { ...process.env };
  beforeEach(async () => {
    process.env.REA_DATABASE_PATH = ":memory:";
    process.env.REA_MESSAGE_CHANNEL_PROVIDER = "bridge";
    process.env.REA_DIFY_PROVIDER = "mock";
    app = buildServer();
    await app.ready();
    const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "local-admin", password: "local-demo-only" } });
    admin = { authorization: `Bearer ${login.json().access_token}` };
    const pair = await app.inject({ method: "POST", url: "/api/v1/bridge/devices/local-device-001/pair", headers: admin });
    expect(pair.statusCode).toBe(200);
    device = { authorization: `Bearer ${pair.json().device_token}` };
  });
  afterEach(async () => {
    await app?.close();
    for (const key of ["REA_DATABASE_PATH", "REA_MESSAGE_CHANNEL_PROVIDER", "REA_DIFY_PROVIDER"]) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
  });
  const call = (suffix: string, payload: object = {}) => app.inject({ method: "POST", url: `/api/v1/bridge/devices/local-device-001/${suffix}`, headers: device, payload });

  it("acknowledges a new inbound even when optional follow-up cancellation fails",async()=>{
    await call("heartbeat",{state:"online",account_id:"test-account"});
    const prepare=app.db.prepare.bind(app.db);
    const spy=vi.spyOn(app.db,"prepare").mockImplementation((sql:string)=>{
      if(sql.startsWith("SELECT j.* FROM recontact_jobs j WHERE")) throw new Error("follow-up read unavailable");
      return prepare(sql);
    });
    try {
      const response=await call("inbound",{event_id:"S:test-account_new:123",contact_id:"S:test-account_new",content:"工资多少？",nickname:"测试联系人"});
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({status:"stored"});
      expect(app.db.prepare("SELECT content,wecom_inbound_id FROM agent_messages WHERE device_code=? AND customer_id=? AND direction='inbound'")
        .get("local-device-001",response.json().customer_id)).toEqual({content:"工资多少？",wecom_inbound_id:"123"});
    } finally {spy.mockRestore();}
  });

  it.each([
    ["recipient_blocked", true, false, true],
    ["recipient_blocked", true, true, false],
    ["recipient_blocked", false, false, false],
    ["desktop_unavailable", true, false, false],
    ["recipient_picker_open", true, false, false],
    ["recipient_picker_open", true, true, false],
    ["reply_paused", true, false, false],
  ])("isolates a recipient failure from the device claim gate: %s / WeCom available %s / cloud assigned %s", async (reason, available, assigned, permitted) => {
    const code = "local-device-001";
    await call("heartbeat", { state: "online", account_id: "test-account", runtime: {
      reason, wecom_available: available, reply_ready: false,
    } });
    const store = new DeviceBridgeStore(app.db);
    expect(store.runtimeHealth(code)?.reason).toBe(reason);
    const customerId = store.contact(code, "S:test-account_other", "另一位客户");
    const command = store.enqueue({ deviceCode: code, customerId, content: "测试", idempotencyKey: "other-contact" });
    if (assigned) app.db.prepare(`INSERT INTO cloud_agent_assignments(account_id,device_code,requested_by,requested_at,machine_code)
      SELECT id, ?, 1, 1, 'test-machine' FROM agent_devices WHERE json_extract(data_json,'$.device_code')=?`).run(code, code);
    const claim = await call("claim");
    expect(claim.statusCode).toBe(200);
    if (permitted) expect(claim.json().command).toMatchObject({ id: command.id, status: "claimed" });
    else expect(claim.json().command).toBeNull();
  });

  it("accepts complete group snapshots only from the current account and distinguishes a confirmed empty list", async () => {
    const list = async () => (await app.inject({url:"/api/v1/agent/devices/local-device-001/groups",headers:admin})).json();
    await call("heartbeat",{state:"online",account_id:"first"});
    const groups = [{conv_id:"R:expected",name:"预约报名群"},{conv_id:"R:another",name:"其他群"}];
    new DeviceBridgeStore(app.db).contact("local-device-001","R:expected","预约报名群");
    expect((await call("groups",{account_id:"first",complete:true,groups})).statusCode).toBe(200);
    expect((await list()).items).toHaveLength(2);
    expect((await call("groups",{account_id:"first",complete:true,groups:[{conv_id:"S:not-a-group",name:"坏快照"}]})).statusCode).toBe(422);
    expect((await list()).items).toHaveLength(2);
    expect((await call("heartbeat",{state:"online",account_id:"second"})).statusCode).toBe(409);
    expect((await list()).items).toHaveLength(2);
    expect((await call("groups",{account_id:"second",complete:true,groups:[]})).statusCode).toBe(409);
    new DeviceBridgeStore(app.db).heartbeat("local-device-001","online","second");
    await call("heartbeat",{state:"online",account_id:"second"});
    expect(await list()).toMatchObject({items:[],sync_state:"waiting"});
    expect((await call("groups",{account_id:"first",complete:true,groups})).statusCode).toBe(409);
    expect((await call("groups",{account_id:"second",complete:true,groups:[{conv_id:"R:current",name:"预约报名群"}]})).statusCode).toBe(200);
    expect((await list()).items).toEqual([{conv_id:"R:current",name:"预约报名群",selectable:true}]);
    expect((await call("groups",{account_id:"second",complete:true,groups:[]})).statusCode).toBe(200);
    expect(await list()).toMatchObject({items:[],sync_state:"synced"});
    expect((await call("groups",{groups})).statusCode).toBe(409);
  });

  it("preserves a unique legacy notification group at upgrade and ignores malformed historic settings", async () => {
    const store = new DeviceBridgeStore(app.db);
    const code = "local-device-001";
    await call("heartbeat",{state:"online",account_id:"test-account"});
    store.saveGroups(code,[{conv_id:"R:confirmed",name:"报名群"}]);
    app.db.prepare("UPDATE agent_devices SET data_json=json_set(data_json,'$.group_chat','报名群') WHERE json_extract(data_json,'$.device_code')=?").run(code);
    app.db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES (?,'enabled',?)")
      .run("numeric-legacy",JSON.stringify({device_code:"numeric-legacy",group_chat:123}));
    store.pair("numeric-legacy");
    store.heartbeat("numeric-legacy","online","test-other");
    store.saveGroups("numeric-legacy",[{conv_id:"R:fixture",name:"另一个群"}]);
    app.db.exec("DROP TABLE device_group_snapshots; DELETE FROM schema_migrations WHERE version=67;");
    migrateDatabase(app.db);
    const binding = app.db.prepare("SELECT json_extract(data_json,'$.group_chat') AS value FROM agent_devices WHERE json_extract(data_json,'$.device_code')=?");
    expect(binding.get(code)).toMatchObject({value:"R:confirmed"});
    expect(binding.get("numeric-legacy")).toMatchObject({value:123});
  });

  it("rejects a late legacy upload after changing accounts even before the client has upgraded", async () => {
    const groups = [{conv_id:"R:old",name:"上一个账号的群"}];
    await call("heartbeat",{state:"online",account_id:"old"});
    expect((await call("groups",{groups})).statusCode).toBe(200);
    expect((await call("heartbeat",{state:"online",account_id:"new"})).statusCode).toBe(409);
    expect((await call("groups",{groups})).statusCode).toBe(409);
    new DeviceBridgeStore(app.db).heartbeat("local-device-001","online","new");
    await call("heartbeat",{state:"online",account_id:"new"});
    expect((await call("groups",{groups})).statusCode).toBe(409);
    const result = await app.inject({url:"/api/v1/agent/devices/local-device-001/groups",headers:admin});
    expect(result.json()).toMatchObject({items:[],sync_state:"waiting"});
  });

  it("keeps pending Dify notices when the operator selects the same group by ID", async () => {
    const code = "local-device-001";
    await call("heartbeat",{state:"online",account_id:"current"});
    await call("groups",{account_id:"current",complete:true,groups:[{conv_id:"R:existing",name:"报名群"}]});
    const id = (app.db.prepare(`UPDATE agent_devices SET data_json=json_set(data_json,'$.group_chat','报名群','$.reply_provider','dify')
      WHERE json_extract(data_json,'$.device_code')=? RETURNING id`).get(code) as {id:number}).id;
    const add = app.db.prepare(`INSERT INTO agent_archive(session_key,position_id,dify_device_code,dify_account_id,dify_notify_binding,dify_notify_content)
      VALUES (?,1,?,?,'报名群','fixture')`);
    add.run("current-notice",code,"current");
    add.run("old-notice",code,"old");
    expect((await app.inject({method:"PUT",url:`/api/v1/agent/devices/${id}`,headers:admin,payload:{group_chat:"R:existing"}})).statusCode).toBe(200);
    const binding = app.db.prepare("SELECT dify_notify_binding AS binding FROM agent_archive WHERE session_key=?");
    expect(binding.get("current-notice")).toMatchObject({binding:"R:existing"});
    expect(binding.get("old-notice")).toMatchObject({binding:"报名群"});
  });

  it("binds a logged-in account, maps an opaque contact id and stores the inbound message for the agent chain", async () => {
    await call("heartbeat", { state: "online", account_id: "wx-owner" });
    // Dify 自动回复已下线（2026-11-17）：入站只落库（agent_messages + 会话摘要），
    // AI 回复由客户端 autopilot 经 /agent/chat 生成，不再产生 claim 队列。
    const first = await call("inbound", { event_id: "wx-message-1", contact_id: "wxid_external_abc", nickname: "测试联系人", content: "想找广州的工作" });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ status: "stored", customer_id: expect.any(Number) });
    const row = app.db.prepare("SELECT direction,content,status FROM agent_messages WHERE content='想找广州的工作'").get() as any;
    expect(row).toMatchObject({ direction: "inbound", content: "想找广州的工作", status: "received" });
    const convo = app.db.prepare("SELECT last_msg,unread FROM agent_conversations WHERE last_msg='想找广州的工作'").get() as any;
    expect(convo).toMatchObject({ last_msg: "想找广州的工作", unread: 1 });
    // 同一事件重放：消息幂等（不重复入库），响应仍是 stored
    const replay = await call("inbound", { event_id: "wx-message-1", contact_id: "wxid_external_abc", content: "想找广州的工作" });
    expect(replay.statusCode).toBe(200);
    expect((await call("claim")).json().command).toBeNull();
  });

  it("reconciles a late device receipt into the application message and failed delivery", async () => {
    const store = new DeviceBridgeStore(app.db);
    store.heartbeat("local-device-001", "online", "wx-owner");
    const customer = store.contact("local-device-001", "late-contact", "test");
    const eventId = "manual-reply:late";
    app.db.prepare("INSERT INTO message_events(event_id,event_type,direction,payload_hash) VALUES (?,'agent.manual_reply','outbound','hash')").run(eventId);
    app.db.prepare("INSERT INTO message_deliveries(event_id,device_code,customer_id,content,status) VALUES (?,?,?,?,'failed')").run(eventId,"local-device-001",customer,"hello");
    const command = store.enqueue({ deviceCode: "local-device-001", customerId: customer, content: "hello", idempotencyKey: eventId });
    const claim = store.claim("local-device-001")!;
    store.receipt("local-device-001",command.id,claim.lease_token,"succeeded","late-id");
    store.receipt("local-device-001",command.id,claim.lease_token,"succeeded","late-id");
    expect(app.db.prepare("SELECT status,provider_message_id FROM message_deliveries").get()).toMatchObject({ status: "succeeded", provider_message_id: "late-id" });
    expect(app.db.prepare("SELECT COUNT(*) n FROM agent_messages WHERE source_event_id=? AND status='sent'").get(eventId+":outbound")).toMatchObject({ n: 1 });
  });

  it("rejects unexpected account switches and recovers only with the bound identity", async () => {
    expect((await app.inject({ method: "POST", url: "/api/v1/bridge/devices/local-device-001/claim", headers: admin, payload: {} })).statusCode).toBe(401);
    await call("heartbeat", { state: "online", account_id: "wx-owner" });
    expect((await call("heartbeat", { state: "online", account_id: "12345678" })).statusCode).toBe(409);
    const afterRebind = new DeviceBridgeStore(app.db, () => Date.now());
    expect(afterRebind.status("local-device-001")).toMatchObject({
      state: "offline", account_id: "wx-owner",
    });
    expect(
      app.db
        .prepare("SELECT event_type,reason FROM device_events WHERE device_code=? AND event_type='account_rebound'")
        .get("local-device-001"),
    ).toBeUndefined();
    expect(afterRebind.receptionBlock("local-device-001")).toMatchObject({reason:"identity_conflict", observed_tail:"5678"});
    await call("heartbeat", {state:"online",account_id:"wx-owner"});
    expect(afterRebind.receptionBlock("local-device-001")).toBeNull();
    const pair = await app.inject({ method: "POST", url: "/api/v1/bridge/devices/local-device-001/pair", headers: admin });
    expect(pair.statusCode).toBe(200);
    expect((await call("claim")).statusCode).toBe(401);
  });

  it("preserves a queued command across a long picker block and releases it on recovery", () => {
    let now = Date.now();
    const code = "local-device-001";
    const store = new DeviceBridgeStore(app.db, () => now);
    store.heartbeat(code,"online","77777693");
    const customerId = store.contact(code,"S:77777693_alice","Alice");
    const command = store.enqueue({deviceCode:code,customerId,content:"hi",idempotencyKey:"picker"});
    for (let tick = 0; tick <= 6; tick++) {
      store.heartbeat(code,"online","77777693");
      store.updateRuntimeHealth(code,{reason:"recipient_picker_open",wecom_available:true,reply_ready:false});
      expect(store.claim(code)).toBeNull();
      expect(store.receptionBlock(code)?.seconds).toBe(tick * 30);
      now += 30_000;
    }
    store.updateRuntimeHealth(code,{reason:"ready",wecom_available:true,reply_ready:true});
    expect(store.receptionBlock(code)).toBeNull();
    expect(store.claim(code)?.id).toBe(command.id);
  });

  it("leaves an expired claim unknown instead of sending it twice, and accepts a late matching receipt", async () => {
    let now = Date.now();
    const store = new DeviceBridgeStore(app.db, () => now);
    store.heartbeat("local-device-001", "online", "wx-owner");
    const customer = store.contact("local-device-001", "opaque-id", "test");
    const id = store.enqueue({ deviceCode: "local-device-001", customerId: customer, content: "测试", idempotencyKey: "same-key" }).id;
    const claim = store.claim("local-device-001")!;
    now += 61_000;
    expect(store.claim("local-device-001")).toBeNull();
    expect(store.command(id)?.status).toBe("unknown");
    store.receipt("local-device-001", id, claim.lease_token, "succeeded", "late-wx-id");
    expect(store.command(id)).toMatchObject({ status: "succeeded", message_id: "late-wx-id" });
  });

  it("mirrors heartbeat state into agent_devices so the admin UI shows the device online", async () => {
    await call("heartbeat", { state: "online", account_id: "wx-owner" });
    const devices = await app.inject({ method: "GET", url: "/api/v1/agent/devices", headers: admin });
    const row = devices.json().items.find((item: { device_code: string }) => item.device_code === "local-device-001");
    expect(row).toMatchObject({ online: true, status: true });
    expect(row.last_online).not.toBe("");
    await call("heartbeat", { state: "offline" });
    const after = await app.inject({ method: "GET", url: "/api/v1/agent/devices", headers: admin });
    const offlineRow = after.json().items.find((item: { device_code: string }) => item.device_code === "local-device-001");
    expect(offlineRow).toMatchObject({ online: false });
  });

  it("rejects unmapped contacts, invalid receipts, disabled devices and inbound event conflicts", async () => {
    await call("heartbeat", { state: "online", account_id: "wx-owner" });
    const store = new DeviceBridgeStore(app.db);
    expect(() => store.enqueue({ deviceCode: "local-device-001", customerId: 999999, content: "x", idempotencyKey: "bad" })).toThrow("Contact mapping required");
    const customer = store.contact("local-device-001", "opaque-id", "test");
    const command = store.enqueue({ deviceCode: "local-device-001", customerId: customer, content: "hi", idempotencyKey: "test" });
    const claim = store.claim("local-device-001")!;
    expect(() => store.receipt("local-device-001", command.id, "wrong-lease", "succeeded", "msg")).toThrow();
    expect(() => store.receipt("local-device-001", command.id, claim.lease_token, "succeeded", "")).toThrow();
    app.db.prepare("UPDATE agent_conversations SET takeover=1 WHERE device_code=? AND customer_id=?").run("local-device-001", customer);
    const payload = { event_id: "immutable-event", contact_id: "opaque-id", content: "first" };
    expect((await call("inbound", payload)).statusCode).toBe(200);
    expect((await call("inbound", { ...payload, content: "changed" })).statusCode).toBe(409);
    app.db.prepare("UPDATE agent_devices SET status='disabled' WHERE id=1").run();
    expect((await call("claim")).statusCode).toBe(403);
  });
});

it("keeps Win connected while pausing replies and expires stale runtime samples", async () => {
  const previous = process.env.REA_DATABASE_PATH;
  process.env.REA_DATABASE_PATH = ":memory:";
  const app = buildServer();
  await app.ready();
  try {
    let time = 100_000;
    const store = new DeviceBridgeStore(app.db, () => time);
    store.updateRuntimeHealth("runtime-only", {
      reason: "desktop_unavailable", wecom_available: true, reply_ready: false, sync: "catching_up", backlog: 250,
    });
    expect(store.runtimeHealth("runtime-only")).toEqual({
      connected: true, wecom_available: true, reply_ready: false, reason: "desktop_unavailable", sync: "catching_up", backlog: 250,
    });
    time += 60_001;
    expect(store.runtimeHealth("runtime-only")).toMatchObject({
      connected: false, reply_ready: false, reason: "heartbeat_timeout",
    });
  } finally {
    await app.close();
    if (previous === undefined) delete process.env.REA_DATABASE_PATH;
    else process.env.REA_DATABASE_PATH = previous;
  }
});
