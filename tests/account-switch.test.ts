import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildServer } from "../src/server.js";
import { DeviceBridgeStore } from "../src/modules/messaging/device-bridge.js";
import { ACCOUNT_SWITCH_CANCEL_REASON, handleAccountSwitch, markOldIfBaseline } from "../src/modules/agent/account-switch.js";
import { oldCustomerPolicy } from "../src/modules/agent/old-customers.js";

// 换号（迁移 081）：心跳 account_id 变化 → 作废旧指令 / 清旧队列 / 建老客户基线 /
// 开 30 分钟基线窗口。重点是「标了必须生效」——old_customer_policy 要真的返回 paused。
describe("设备换登录账号：作废旧指令、清队列、标老客户", () => {
  let app: ReturnType<typeof buildServer>;
  let store: DeviceBridgeStore;
  let admin: Record<string, string>;
  let device: Record<string, string>;
  let positionId: number;
  const code = "account-switch-test";
  const base = `/api/v1/bridge/devices/${code}`;
  const consoleBase = `/api/v1/agent/devices/${code}`;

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
    ).get("地铁安检员", "enabled", "{}") as { id: number };
    positionId = Number(position.id);
    app.db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES (?,'enabled',?)")
      .run(code, JSON.stringify({ device_code: code, position_id: positionId }));
    store = new DeviceBridgeStore(app.db);
    device = { authorization: `Bearer ${store.pair(code)}` };
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const heartbeat = (account_id: string) => app.inject({
    method: "POST", url: `${base}/heartbeat`, headers: device, payload: { state: "online", account_id },
  });
  // Exercise legacy migration independently of the external heartbeat, which now locks the original identity.
  const migrateAccount = () => {
    store.heartbeat(code, "online", "acct-b");
    handleAccountSwitch(app.db, code, "acct-b");
  };
  const addConversation = (customerId: number, peer: string, account = "acct-a") => {
    app.db.prepare(`INSERT INTO agent_conversations
      (device_code,customer_id,nickname,external_conversation_id,account_id,last_msg_at)
      VALUES (?,?,?,?,?,?)`)
      .run(code, customerId, `客户${customerId}`, `S:${account}_${peer}`, account, "2026-12-01 09:00:00");
  };
  const addCommand = (id: string, status: string) => {
    app.db.prepare(`INSERT INTO bridge_commands
      (id,device_code,customer_id,contact_id,content,idempotency_key,status,created_at)
      VALUES (?,?,?,?,?,?,?,?)`)
      .run(id, code, 1, "S:acct-a_alice", "旧账号的待发消息", `key-${id}`, status, Date.now());
  };
  const addPendingSnapshot = () => {
    app.db.prepare(`INSERT INTO device_pending_snapshot
      (device_code,conv_id,nickname,preview,queued_at,error,captured_at) VALUES (?,?,?,?,?,?,?)`)
      .run(code, "S:acct-a_alice", "老客户", "旧队列", Date.now(), "", Date.now());
  };
  const addDismissed = (customerId: number) => {
    app.db.prepare("INSERT INTO agent_catchup_dismissed(device_code,customer_id,dismissed_at,dismissed_by) VALUES (?,?,?,'tester')")
      .run(code, customerId, Date.now());
  };
  const stateRow = () => app.db.prepare("SELECT * FROM device_account_state WHERE device_code=?").get(code) as
    { account_id: string; switched_at: number; baseline_until: number } | undefined;
  const commandStatus = (id: string) => app.db.prepare("SELECT status,error FROM bridge_commands WHERE id=?").get(id) as
    { status: string; error: string };
  const memberRow = (account: string, conversationId: string) => app.db.prepare(
    "SELECT allowed FROM old_customer_members WHERE tenant_id=1 AND account_id=? AND conversation_id=?",
  ).get(account, conversationId) as { allowed: number } | undefined;
  const inbound = (payload: Record<string, unknown>) => app.inject({
    method: "POST", url: `${base}/inbound`, headers: device, payload,
  });

  it("首次上线只登记账号，不清任何东西", async () => {
    addCommand("first-queued", "queued");
    addPendingSnapshot();
    addDismissed(7);
    expect((await heartbeat("acct-a")).statusCode).toBe(200);

    expect(stateRow()).toMatchObject({ account_id: "acct-a", switched_at: 0, baseline_until: 0 });
    expect(commandStatus("first-queued").status).toBe("queued");
    expect(app.db.prepare("SELECT COUNT(*) AS n FROM device_pending_snapshot WHERE device_code=?").get(code)).toMatchObject({ n: 1 });
    expect(app.db.prepare("SELECT COUNT(*) AS n FROM agent_catchup_dismissed WHERE device_code=?").get(code)).toMatchObject({ n: 1 });
    expect(app.db.prepare("SELECT COUNT(*) AS n FROM old_customer_members").get()).toMatchObject({ n: 0 });
  });

  it("换号后 queued/claimed 指令变 failed 并带原因，已完成的指令不受影响", async () => {
    handleAccountSwitch(app.db, code, "acct-a");
    addCommand("queued-1", "queued");
    addCommand("claimed-1", "claimed");
    addCommand("done-1", "succeeded");

    const result = handleAccountSwitch(app.db, code, "acct-b");
    expect(result).toMatchObject({ switched: true, cancelled: 2 });
    expect(commandStatus("queued-1")).toMatchObject({ status: "failed", error: ACCOUNT_SWITCH_CANCEL_REASON });
    expect(commandStatus("claimed-1")).toMatchObject({ status: "failed", error: ACCOUNT_SWITCH_CANCEL_REASON });
    expect(commandStatus("done-1").status).toBe("succeeded");
  });

  it("换号清空待发快照和不回复标记", async () => {
    handleAccountSwitch(app.db, code, "acct-a");
    addPendingSnapshot();
    addDismissed(11);
    expect(handleAccountSwitch(app.db, code, "acct-b").switched).toBe(true);

    expect(app.db.prepare("SELECT COUNT(*) AS n FROM device_pending_snapshot WHERE device_code=?").get(code)).toMatchObject({ n: 0 });
    expect(app.db.prepare("SELECT COUNT(*) AS n FROM agent_catchup_dismissed WHERE device_code=?").get(code)).toMatchObject({ n: 0 });
  });

  it("换号时已有的会话全部标成新账号下的老客户", async () => {
    expect((await heartbeat("acct-a")).statusCode).toBe(200);
    addConversation(1, "alice");
    addConversation(2, "bob");
    addConversation(3, "carol", "acct-a");

    migrateAccount();
    expect(stateRow()).toMatchObject({ account_id: "acct-b" });
    expect(stateRow()!.switched_at).toBeGreaterThan(0);
    for (const peer of ["alice", "bob", "carol"]) {
      expect(memberRow("acct-b", `S:acct-b_${peer}`)).toMatchObject({ allowed: 0 });
    }
    expect(app.db.prepare("SELECT COUNT(*) AS n FROM old_customer_members WHERE account_id='acct-b'").get()).toMatchObject({ n: 3 });
  });

  it("基线窗口内入库、消息早于切换时刻的会话补标老客户", async () => {
    expect((await heartbeat("acct-a")).statusCode).toBe(200);
    migrateAccount();
    const old = new Date(Date.now() - 6 * 3600_000).toISOString();

    const stored = await inbound({
      event_id: "baseline-old-1", contact_id: "S:acct-b_alice", nickname: "老客户甲",
      content: "换号前的历史消息", sent_at: old,
    });
    expect(stored.statusCode).toBe(200);
    expect(memberRow("acct-b", "S:acct-b_alice")).toMatchObject({ allowed: 0 });
  });

  it("基线窗口外的新会话不标老客户，照常交给 AI", async () => {
    expect((await heartbeat("acct-a")).statusCode).toBe(200);
    migrateAccount();
    const stored = await inbound({
      event_id: "fresh-1", contact_id: "S:acct-b_newbie", nickname: "新客户",
      content: "刚加上的新客户", sent_at: new Date().toISOString(),
    });
    expect(stored.statusCode).toBe(200);
    expect(memberRow("acct-b", "S:acct-b_newbie")).toBeUndefined();
    expect(oldCustomerPolicy(app.db, code, "S:acct-b_newbie")).toBeUndefined();
  });

  it("标成老客户后 old_customer_policy 返回 paused，AI 不回复", async () => {
    expect((await heartbeat("acct-a")).statusCode).toBe(200);
    migrateAccount();
    addConversation(9, "alice", "acct-b");
    expect(markOldIfBaseline(app.db, code, 9, Date.now() - 3600_000)).toBe(true);

    expect(oldCustomerPolicy(app.db, code, "S:acct-b_alice")).toBe("paused");
    // 客户端两种会话键写法都要命中。
    expect(oldCustomerPolicy(app.db, code, "S:alice_acct-b")).toBe("paused");

    const reply = await app.inject({
      method: "POST", url: "/api/v1/agent/chat", headers: device,
      payload: { device_code: code, session_key: "S:acct-b_alice", text: "你们还招人吗" },
    });
    expect(reply.json()).toMatchObject({ ok: false, code: "old_customer_paused" });
  });

  it("account_id 为空串时不触发换号", async () => {
    handleAccountSwitch(app.db, code, "acct-a");
    addCommand("empty-queued", "queued");
    addPendingSnapshot();

    expect(handleAccountSwitch(app.db, code, "")).toMatchObject({ switched: false, cancelled: 0, baselined: 0 });
    expect(stateRow()).toMatchObject({ account_id: "acct-a" });
    expect(commandStatus("empty-queued").status).toBe("queued");
    expect(app.db.prepare("SELECT COUNT(*) AS n FROM device_pending_snapshot WHERE device_code=?").get(code)).toMatchObject({ n: 1 });
  });

  it("旧换号表不可用时仍锁定绑定，原账号心跳可以恢复", async () => {
    expect((await heartbeat("acct-a")).statusCode).toBe(200);
    app.db.exec("DROP TABLE device_account_state");
    expect((await heartbeat("acct-b")).statusCode).toBe(409);
    const response = await heartbeat("acct-a");
    expect(response.statusCode).toBe(200);
    expect(response.json().device).toMatchObject({ account_id: "acct-a", state: "online" });
  });

  it("换号生成的基线允许客户端随后上报的完整名单补齐", async () => {
    expect((await heartbeat("acct-a")).statusCode).toBe(200);
    addConversation(1, "alice");
    migrateAccount();

    const sync = (contacts: Array<{ conversation_id: string; nickname: string }>) => app.inject({
      method: "POST", url: `${base}/old-customers`, headers: device,
      payload: { account_id: "acct-b", complete: true, contacts },
    });
    // 新账号里从没聊过天的老关系，只能靠这份名单补进来。
    expect((await sync([{ conversation_id: "S:acct-b_dave", nickname: "老关系" }])).statusCode).toBe(200);
    expect(memberRow("acct-b", "S:acct-b_dave")).toMatchObject({ allowed: 0 });
    expect(memberRow("acct-b", "S:acct-b_alice")).toMatchObject({ allowed: 0 });
    // 补齐后基线时间已更新，后续上报恢复「不覆盖人工选择」的语义。
    expect((await sync([{ conversation_id: "S:acct-b_erin", nickname: "后来的" }])).json()).toMatchObject({ created: false });
    expect(memberRow("acct-b", "S:acct-b_erin")).toBeUndefined();
  });

  it("换号记录接口返回账号、切换时间和窗口状态，且租户不匹配时拒绝", async () => {
    expect((await app.inject({ url: `${consoleBase}/account-switch`, headers: admin })).json())
      .toMatchObject({ account_id: "", switched_at: 0, baselined: 0, in_baseline_window: false });

    expect((await heartbeat("acct-a")).statusCode).toBe(200);
    addConversation(1, "alice");
    addConversation(2, "bob");
    migrateAccount();

    const body = (await app.inject({ url: `${consoleBase}/account-switch`, headers: admin })).json();
    expect(body).toMatchObject({ account_id: "acct-b", baselined: 2, in_baseline_window: true });
    expect(body.switched_at).toBeGreaterThan(0);

    const outsider = await app.inject({
      method: "POST", url: "/api/v1/auth/login",
      payload: { username: "local-recruiter", password: "local-demo-only" },
    });
    expect((await app.inject({
      url: `${consoleBase}/account-switch`,
      headers: { authorization: `Bearer ${outsider.json().access_token}` },
    })).statusCode).toBe(403);
  });
});
