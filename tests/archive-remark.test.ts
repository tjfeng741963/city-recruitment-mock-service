import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../src/server.js";
import { buildArchiveNoticeLine, groupNoticeAlreadyQueued, markGroupNoticeQueued } from "../src/modules/agent/archive-notify.js";
import { queueDifyGroupNotification } from "../src/modules/dify/dify-group-notification.js";
import { buildInviteLine } from "../src/shared/invite-group.js";
import { DeviceBridgeStore } from "../src/modules/messaging/device-bridge.js";
import { migrateDatabase } from "../src/db/migrate.js";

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
    app.db.prepare("UPDATE agent_devices SET data_json=json_set(data_json,'$.agent_position_id',1) WHERE json_extract(data_json,'$.device_code')=?")
      .run("local-device-001");
  });
  afterAll(() => app.close());

  it("群通知按姓名、手机号、公司、岗位、时间、地址分段展示", () => {
    const registration = {
      name: "张三",
      remark: "微信名字",
      nickname: "不该出现的昵称",
      phone: "13800138000",
      positionId: 1,
      interviewDate: "2026-11-24",
      interviewTime: "上午9点",
      interviewAddress: "广州市天河区测试路1号",
      place: "龙华面试点",
    };
    expect(buildArchiveNoticeLine(app.db, registration))
      .toBe("【已约面试】张三 13800138000 · 本地示例工厂 · 本地示例岗位 · 11/24 09:00 · 广州市天河区测试路1号");
  });

  it("缺少公司/岗位/地址时整段省略，不留孤立分隔符", () => {
    // 无岗位：公司和岗位都没有，时间前只保留一个分隔符。
    expect(buildArchiveNoticeLine(app.db, {
      name: "张三", phone: "13800138000", interviewDate: "2026-11-24", interviewTime: "09:00",
    })).toBe("【已约面试】张三 13800138000 · 11/24 09:00");
    // 无地址：时间就是最后一段。
    expect(buildArchiveNoticeLine(app.db, {
      name: "张三", nickname: "阿三", phone: "13800138000", positionId: 1,
      interviewDate: "2026-11-24", interviewTime: "09:00",
    })).toBe("【已约面试】张三 13800138000 · 本地示例工厂 · 本地示例岗位 · 11/24 09:00");
    // 姓名空补「（待补）」，手机号空不输出 undefined。
    expect(buildArchiveNoticeLine(app.db, { name: "", phone: "", interviewDate: "", interviewTime: "" }))
      .toBe("【已约面试】（待补）");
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
    expect(command?.content).toBe("【已约面试】李四 13900139000 · 本地示例工厂 · 本地示例岗位 · 11/25 14:00");
  });

  it("同一会话同一天已经由 Agent 发过群通知，Dify 通道不再重复入队", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/agent/archive/manual",
      headers,
      payload: {
        name: "重复登记", phone: "13500135000", interview_date: "2026-11-28",
        interview_time: "10:00", device_code: "local-device-001",
      },
    });
    expect(res.statusCode).toBe(200);
    const key = res.json().session_key as string;
    expect(app.db.prepare("SELECT COUNT(*) n FROM bridge_commands WHERE idempotency_key=?").get(`group-notify:${key}`))
      .toMatchObject({ n: 1 });
    // 给同一条档案补上 Dify 通道身份，再走 Dify 入队：账本已记过这个日期，不能再发一条。
    app.db.prepare(`UPDATE agent_archive SET dify_device_code='local-device-001',dify_account_id='',
      dify_external_session='',dify_notify_binding='' WHERE session_key=?`).run(key);
    queueDifyGroupNotification(app.db, "local-device-001", key);
    expect(app.db.prepare("SELECT COUNT(*) n FROM bridge_commands WHERE idempotency_key=?")
      .get(`dify-group-notify:${key}`)).toMatchObject({ n: 0 });
  });

  it("群通知按设备+会话+日期记账，并跨两套旧前缀查重", () => {
    const session = "S:local-device-001_dedupe";
    expect(groupNoticeAlreadyQueued(app.db, "local-device-001", session, "2026-12-01")).toBe(false);
    markGroupNoticeQueued(app.db, "local-device-001", session, "2026-12-01", "【已约面试】张三 13800138000");
    expect(groupNoticeAlreadyQueued(app.db, "local-device-001", session, "2026-12-01")).toBe(true);
    // 换日期是另一条账，允许后续改期通知。
    expect(groupNoticeAlreadyQueued(app.db, "local-device-001", session, "2026-12-02")).toBe(false);
    // 账本缺失时，旧的 dify-group-notify 指令仍按已发处理，避免升级瞬间重复刷群。
    app.db.prepare("DELETE FROM invite_group_sends WHERE idempotency_key LIKE 'group-notice:%'").run();
    app.db.prepare(`INSERT INTO bridge_commands(id,device_code,customer_id,contact_id,content,idempotency_key,kind,created_at)
      VALUES (?,'local-device-001',0,'R:interview','旧通知',?,'group-notify',?)`)
      .run("dedupe-dify", `dify-group-notify:${session}`, Date.now());
    expect(groupNoticeAlreadyQueued(app.db, "local-device-001", session, "2026-12-03")).toBe(true);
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

  it("keeps the legacy invite-list formatter compatible", () => {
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

  it("reformats queued legacy registration notices without changing issued commands", () => {
    const archive = app.db.prepare(`INSERT INTO agent_archive
      (session_key,position_id,name,phone,interview_date,interview_time,dify_device_code,interview_confirmed)
      VALUES (?,1,'测试姓名','13800138000','2026-12-07','上午9点','legacy-fixture',1)`);
    const command = app.db.prepare(`INSERT INTO bridge_commands
      (id,device_code,customer_id,contact_id,content,idempotency_key,created_at,status)
      VALUES (?,'legacy-fixture',1,'R:legacy','旧正文含昵称',?,1,?)`);
    for (const [key, prefix, status] of [
      ["queued-agent", "group-notify:", "queued"],
      ["queued-dify", "dify-group-notify:", "queued"],
      ["claimed-group", "group-notify:", "claimed"],
    ]) {
      archive.run(key);
      command.run(key, prefix + key, status);
    }
    app.db.exec("DELETE FROM schema_migrations WHERE version=82");
    migrateDatabase(app.db);
    const content = (id: string) => app.db.prepare("SELECT content FROM bridge_commands WHERE id=?").get(id)?.content;
    expect(content("queued-agent")).toBe("【已约面试】测试姓名 13800138000 · 本地示例工厂 · 本地示例岗位 · 12/7 09:00");
    expect(content("queued-dify")).toBe(content("queued-agent"));
    expect(content("claimed-group")).toBe("旧正文含昵称");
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
