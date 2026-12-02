import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../src/server.js";
import { buildArchiveNoticeLine } from "../src/modules/agent/archive-notify.js";
import { buildInviteLine } from "../src/shared/invite-group.js";
import { DeviceBridgeStore } from "../src/modules/messaging/device-bridge.js";
import { migrateDatabase } from "../src/db/migrate.js";

// 面试登记备注（remark）与群通知一行文案。
//
// 需求（2026-11-23）：有人答应面试就往群里发**一条**，
// 姓名后面紧跟客户微信名称（备注优先），再是手机 / 工厂 / 岗位 / 日期 / 时间 / 面试点。
describe("面试登记备注与群通知", () => {
  const app = (() => {
    process.env.REA_DATABASE_PATH = ":memory:";
    return buildServer();
  })();
  let headers: Record<string, string>;

  const setGroupChat = (value: string) => {
    const row = app.db
      .prepare("SELECT id, data_json FROM agent_devices WHERE json_extract(data_json,'$.device_code')='local-device-001'")
      .get() as { id: number; data_json: string } | undefined;
    if (!row) throw new Error("seed device missing");
    const data = { ...(JSON.parse(row.data_json || "{}") as Record<string, unknown>), group_chat: value };
    app.db.prepare("UPDATE agent_devices SET data_json=? WHERE id=?").run(JSON.stringify(data), row.id);
  };

  beforeAll(async () => {
    await app.ready();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "local-admin", password: "local-demo-only" },
    });
    headers = { authorization: `Bearer ${res.json().access_token}` };
    new DeviceBridgeStore(app.db).saveGroups("local-device-001", [{ conv_id: "R:interview", name: "面试通知群" }]);
    setGroupChat("R:interview");
  });
  afterAll(() => app.close());

  it("一行文案：姓名 备注 手机 工厂 岗位 日期 时间 面试点", () => {
    const line = buildArchiveNoticeLine(app.db, {
      name: "张三",
      remark: "微信名字",
      nickname: "不该出现的昵称",
      phone: "13800138000",
      positionId: 1,
      interviewDate: "2026-11-24",
      interviewTime: "09:00",
      place: "龙华面试点",
    });
    // 种子数据里岗位 1 = 本地示例岗位 / 工厂 = 本地示例工厂
    expect(line).toBe("张三 微信名字 13800138000 本地示例工厂 本地示例岗位 11/24 09:00 龙华面试点");
  });

  it("没填备注就用客户企微昵称，缺项自动省略", () => {
    const withNickname = buildArchiveNoticeLine(app.db, {
      name: "张三",
      nickname: "阿三",
      phone: "13800138000",
      interviewDate: "2026-11-24",
      interviewTime: "09:00",
    });
    expect(withNickname).toBe("张三 阿三 13800138000 11/24 09:00");
    const onlyName = buildArchiveNoticeLine(app.db, { name: "张三", phone: "", interviewDate: "", interviewTime: "" });
    expect(onlyName).toBe("张三");
  });

  it("手动登记带备注：落库并在群指令里发一行", async () => {
    app.db.prepare("INSERT OR IGNORE INTO agent_conversations(device_code,customer_id,nickname) VALUES (?,?,?)")
      .run("local-device-001", "旧群名称", "旧群名称");
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/agent/archive/manual",
      headers,
      payload: {
        name: "李四",
        phone: "13900139000",
        remark: "微信名叫小李",
        position_id: 1,
        interview_date: "2026-11-25",
        interview_time: "14:00",
        city: "深圳",
        device_code: "local-device-001",
      },
    });
    expect(res.statusCode).toBe(200);
    const key = res.json().session_key as string;
    const archive = app.db.prepare("SELECT remark FROM agent_archive WHERE session_key=?").get(key) as { remark: string };
    expect(archive.remark).toBe("微信名叫小李");
    const command = app.db
      .prepare("SELECT content,contact_id FROM bridge_commands WHERE device_code='local-device-001' AND idempotency_key=?")
      .get(`group-notify:${key}`) as { content: string; contact_id: string } | undefined;
    expect(command?.contact_id).toBe("R:interview");
    expect(command?.content).toBe("李四 微信名叫小李 13900139000 本地示例工厂 本地示例岗位 11/25 14:00");
  });

  it("blocks unverified group changes, saves a verified ID, and keeps registrations with a stale group", async () => {
    const device = app.db.prepare("SELECT id FROM agent_devices WHERE json_extract(data_json,'$.device_code')=?")
      .get("local-device-001") as { id: number };
    const update = (group_chat: string) => app.inject({method:"PUT",url:`/api/v1/agent/devices/${device.id}`,headers,payload:{group_chat}});
    setGroupChat("面试通知群");
    expect((await update("用户手填的群")).statusCode).toBe(422);
    expect((await update("面试通知群")).statusCode).toBe(200);
    expect(app.db.prepare("SELECT json_extract(data_json,'$.group_chat') AS binding FROM agent_devices WHERE id=?")
      .get(device.id)).toMatchObject({binding:"R:interview"});
    setGroupChat("找不到的旧群");
    try {
      const res = await app.inject({method:"POST",url:"/api/v1/agent/archive/manual",headers,
        payload:{name:"待核验",phone:"13800138000",interview_time:"09:00",device_code:"local-device-001"}});
      expect(res.statusCode).toBe(200);
      const key = res.json().session_key;
      expect(app.db.prepare("SELECT 1 FROM bridge_commands WHERE idempotency_key=?").get(`group-notify:${key}`)).toBeUndefined();
      const list = (await app.inject({url:"/api/v1/agent/archive/list",headers})).json().items as Array<Record<string, unknown>>;
      expect(list.find(row => row.session_key === key)).toMatchObject({ notify_status:"group-unavailable" });
    } finally { setGroupChat("R:interview"); }
  });

  it("holds a queued notice when the device logs into a different account even if it sees the same group", async () => {
    const code = "archive-switch-fixture";
    app.db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES (?,'enabled',?)")
      .run(code, JSON.stringify({device_code:code,group_chat:"R:shared"}));
    const bridge = new DeviceBridgeStore(app.db);
    const groups = [{conv_id:"R:shared",name:"验收报名群"}];
    bridge.pair(code);
    bridge.heartbeat(code,"online","first-account");
    bridge.saveGroups(code,groups);
    const res = await app.inject({method:"POST",url:"/api/v1/agent/archive/manual",headers,
      payload:{name:"测试登记",phone:"13800138000",interview_time:"09:00",device_code:code}});
    expect(res.statusCode).toBe(200);
    const key = `group-notify:${res.json().session_key}`;
    const notice = app.db.prepare("SELECT id, created_at FROM bridge_commands WHERE idempotency_key=?")
      .get(key) as {id:string;created_at:number};
    const afterSwitch = new DeviceBridgeStore(app.db, () => notice.created_at + 5000);
    afterSwitch.heartbeat(code,"online","second-account");
    afterSwitch.saveGroups(code,groups);
    expect(afterSwitch.claim(code)).toBeNull();
    // 群绑定核对不上（账号已切换）时不再直接判死，而是按退避重发：
    // 指令保持 queued，retry_count 递增，retry_at 推到下次可领取时间。
    const deferred = afterSwitch.command(notice.id)!;
    expect(deferred).toMatchObject({ status: "queued", retry_count: 1 });
    expect(deferred.retry_at).toBe(notice.created_at + 5000 + 30_000);
  });

  it("Dify 名单行同样把微信名称放在姓名后面", () => {
    const line = buildInviteLine({
      city: "深圳",
      interviewDate: "2026-11-24",
      name: "张三",
      phone: "13800138000",
      cityAbbr: { 深圳: "深" },
      remark: "阿三",
    });
    expect(line).toBe("深11/24 张三 阿三 13800138000");
    const withoutRemark = buildInviteLine({
      city: "深圳",
      interviewDate: "2026-11-24",
      name: "张三",
      phone: "13800138000",
      cityAbbr: { 深圳: "深" },
    });
    expect(withoutRemark).toBe("深11/24 张三 13800138000");
  });

  it("群通知只有目标群的真实回执才能标记已通知", async () => {
    const code = "archive-receipt-fixture";
    app.db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES (?,'enabled',?)")
      .run(code, JSON.stringify({device_code:code,group_chat:"R:receipt"}));
    const bridge = new DeviceBridgeStore(app.db);
    bridge.pair(code);
    bridge.heartbeat(code, "online", "test-account");
    bridge.saveGroups(code, [{conv_id:"R:receipt",name:"回执验收群"}]);
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/agent/archive/manual",
      headers,
      payload: { name: "赵六", phone: "13600136000", interview_date: "2026-11-27", interview_time: "11:00", device_code: code },
    });
    const key = res.json().session_key as string;
    const notified = () => app.db.prepare("SELECT group_notified FROM agent_archive WHERE session_key=?").get(key);
    expect(notified()).toMatchObject({group_notified:0});
    const command = bridge.claim(code)!;
    expect(command.contact_id).toBe("R:receipt");
    expect(() => bridge.receipt(code, command.id, command.lease_token, "succeeded", "R:other:1")).toThrow();
    expect(notified()).toMatchObject({group_notified:0});
    bridge.receipt(code, command.id, command.lease_token, "succeeded", "R:receipt:1");
    expect(notified()).toMatchObject({group_notified:1});
    const list = (await app.inject({ url: "/api/v1/agent/archive/list", headers })).json().items as Array<Record<string, unknown>>;
    expect(list.find((row) => row.session_key === key)).toMatchObject({ notify_status: "sent" });
  });

  it("reconciles historical notified flags from the actual group command without creating another notice", async () => {
    const seed = app.db.prepare("INSERT INTO agent_archive(session_key,position_id,group_notified) VALUES (?,1,1)");
    seed.run("legacy-unconfirmed");
    seed.run("legacy-confirmed");
    const command = app.db.prepare(`INSERT INTO bridge_commands
      (id,device_code,customer_id,contact_id,content,idempotency_key,created_at,status,message_id,receipt_at)
      VALUES (?,'legacy-fixture',1,'R:legacy','fixture',?,1,?,?,?)`);
    command.run("legacy-good", "group-notify:legacy-confirmed", "succeeded", "R:legacy:1", 2);
    command.run("legacy-pending", "group-notify:legacy-unconfirmed", "queued", "", null);
    app.db.exec("DELETE FROM schema_migrations WHERE version=75");
    migrateDatabase(app.db);
    expect(app.db.prepare("SELECT session_key,group_notified FROM agent_archive WHERE session_key LIKE 'legacy-%' ORDER BY session_key").all())
      .toEqual([{session_key:"legacy-confirmed",group_notified:1},{session_key:"legacy-unconfirmed",group_notified:0}]);
  });

  it("备注可以改，清单里读得到", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/agent/archive/manual",
      headers,
      payload: { name: "王五", phone: "13700137000", interview_date: "2026-11-26", interview_time: "10:00" },
    });
    const key = res.json().session_key as string;
    const updated = await app.inject({
      method: "PUT",
      url: `/api/v1/agent/archive/${encodeURIComponent(key)}/remark`,
      headers,
      payload: { remark: "客户昵称是广告词，改叫王师傅" },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({ ok: true, remark: "客户昵称是广告词，改叫王师傅" });
    const list = (await app.inject({ url: "/api/v1/agent/archive/list", headers })).json().items as Array<Record<string, unknown>>;
    expect(list.find((row) => row.session_key === key)).toMatchObject({ remark: "客户昵称是广告词，改叫王师傅" });
    const missing = await app.inject({ method: "PUT", url: "/api/v1/agent/archive/nope/remark", headers, payload: { remark: "x" } });
    expect(missing.statusCode).toBe(404);
  });
});
