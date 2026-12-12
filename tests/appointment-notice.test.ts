import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";
import { DeviceBridgeStore } from "../src/modules/messaging/device-bridge.js";
import {
  groupNoticeText,
  noteAppointmentConfirmation,
  queueAppointmentDispatch,
  renderTemplate,
  validateAppointmentSettings,
} from "../src/modules/agent/appointment-dispatch.js";
import { archiveCandidates, interviewStateOf } from "../src/modules/agent/archive-candidates.js";

describe("appointment notice templates and group retry", () => {
  const code = "local-device-001", account = "1688858000000001", cid = `S:${account}_7881300000000002`;
  const noticeTemplate = "通知：{姓名} {面试日期} {面试时间} 到 {面试地址} 面试";
  const groupTemplate = "{姓名}{手机号}{公司}{面试日期} {面试时间}";
  let app: FastifyInstance, bridge: DeviceBridgeStore, admin: Record<string, string>, device: Record<string, string>;
  let deviceId: number, position: number, interviewDate: string;
  const call = (suffix: string, body: object = {}) => app.inject({ method: "POST", url: `/api/v1/bridge/devices/${code}/${suffix}`, headers: device, payload: body });
  const configure = (payload: object) => app.inject({ method: "PUT", url: `/api/v1/agent/devices/${deviceId}`, headers: admin, payload });
  const archive = (key: string, confirmed: number, name = "张三", phone = "13800138000") => {
    app.db.prepare(`INSERT INTO agent_archive(session_key,position_id,name,phone,city,interview_date,interview_time,interview_address,interview_confirmed)
      VALUES (?,?,?,?,'广州',?,'14:00','广州市天河区测试路1号',?)`).run(key, position, name, phone, interviewDate, confirmed);
    noteAppointmentConfirmation(app.db, code, key);
    return key;
  };
  const proof = JSON.stringify({ account_id: account, conversation_id: cid, remark: "张三13800138000" });
  const completeRemark = async () => {
    const cmd = (await call("claim?appointment=2")).json().command;
    expect(cmd?.kind).toBe("appointment_remark");
    const receipt = await call("receipts", { command_id: cmd.id, lease_token: cmd.lease_token, status: "succeeded", message_id: proof });
    expect(receipt.statusCode, receipt.body).toBe(200);
    return cmd;
  };

  beforeEach(async () => {
    interviewDate = new Date(Date.now() + 86_400_000).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
    vi.stubEnv("REA_DATABASE_PATH", ":memory:");
    app = buildServer(); await app.ready();
    const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "local-admin", password: "local-demo-only" } });
    admin = { authorization: `Bearer ${login.json().access_token}` };
    const pair = await app.inject({ method: "POST", url: `/api/v1/bridge/devices/${code}/pair`, headers: admin });
    device = { authorization: `Bearer ${pair.json().device_token}` };
    bridge = new DeviceBridgeStore(app.db);
    await call("heartbeat", { state: "online", account_id: account });
    bridge.contact(code, cid, "小张");
    bridge.saveGroups(code, [{ conv_id: "R:registration", name: "报名群" }], account);
    deviceId = Number(app.db.prepare("SELECT id FROM agent_devices WHERE json_extract(data_json,'$.device_code')=?").get(code)!.id);
    position = Number(app.db.prepare("SELECT id FROM service_positions WHERE status='enabled' LIMIT 1").get()!.id);
    const saved = await configure({
      group_chat: "R:registration", appointment_dispatch_enabled: true,
      appointment_remark_template: "{姓名}{手机号}",
      appointment_notice_template: noticeTemplate,
      appointment_group_template: groupTemplate,
    });
    expect(saved.statusCode, saved.body).toBe(200);
  });
  afterEach(async () => { await app.close(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it("rejects notice and group templates without {姓名}", () => {
    const base = { device_code: code, group_chat: "R:registration", appointment_dispatch_enabled: false };
    expect(validateAppointmentSettings(app.db, { ...base, appointment_notice_template: "{手机号}你好" }))
      .toBe("面试通知模板必须包含 {姓名}");
    expect(validateAppointmentSettings(app.db, { ...base, appointment_group_template: "{手机号} 报名" }))
      .toBe("报名群模板必须包含 {姓名}");
    expect(validateAppointmentSettings(app.db, { ...base, appointment_notice_template: "{姓名}\u0000面试" }))
      .toBe("面试通知模板包含无效字段、控制字符或超过500字");
  });

  it('saves pasted multiline templates and queues their exact rendered text', async () => {
    const template='{姓名}你好\n面试日期：{面试日期}\n时间：{面试时间}\n地址：{面试地址}';
    const saved=await configure({appointment_notice_template:template});
    expect(saved.statusCode,saved.body).toBe(200);
    archive(cid,1);queueAppointmentDispatch(app.db,code,cid);await completeRemark();
    expect(app.db.prepare("SELECT content FROM bridge_commands WHERE kind='appointment_notice'").get()?.content)
      .toBe(`张三你好\n面试日期：${interviewDate}\n时间：14:00\n地址：广州市天河区测试路1号`);
  });

  it("renders every supported placeholder", () => {
    expect(renderTemplate("{姓名}|{手机号}|{城市}|{面试日期}|{面试时间}|{面试地址}", {
      姓名: "张三", 手机号: "13800138000", 城市: "广州", 面试日期: "2026-12-03", 面试时间: "14:00", 面试地址: "测试路1号",
    })).toBe("张三|13800138000|广州|2026-12-03|14:00|测试路1号");
  });

  it("queues the private notice only after a confirmed interview and a verified remark", async () => {
    archive(cid, 1);
    expect(queueAppointmentDispatch(app.db, code, cid)).toBe(true);
    expect(app.db.prepare("SELECT COUNT(*) n FROM appointment_dispatch WHERE archive_key=?").get(cid)).toMatchObject({ n: 1 });
    await completeRemark();
    const notice = app.db.prepare("SELECT * FROM bridge_commands WHERE kind='appointment_notice' AND device_code=?").get(code) as Record<string, unknown>;
    expect(notice).toMatchObject({
      contact_id: cid,
      content: `通知：张三 ${interviewDate} 14:00 到 广州市天河区测试路1号 面试`,
    });
    expect(app.db.prepare("SELECT notice FROM appointment_dispatch WHERE archive_key=?").get(cid)).toMatchObject({
      notice: `通知：张三 ${interviewDate} 14:00 到 广州市天河区测试路1号 面试`,
    });

    // 未确认的预约只留登记，不发面试通知。
    const pendingKey = `S:${account}_pending-peer`;
    archive(pendingKey, 0);
    queueAppointmentDispatch(app.db, code, pendingKey);
    expect(app.db.prepare("SELECT COUNT(*) n FROM appointment_dispatch WHERE archive_key=?").get(pendingKey)).toMatchObject({ n: 0 });
    expect(app.db.prepare("SELECT COUNT(*) n FROM bridge_commands WHERE kind='appointment_notice' AND contact_id=?").get(pendingKey)).toMatchObject({ n: 0 });
  });

  it("sends the group notice with the group template and without a location card", async () => {
    archive(cid, 1);
    queueAppointmentDispatch(app.db, code, cid);
    await completeRemark();
    const group = app.db.prepare("SELECT * FROM bridge_commands WHERE idempotency_key=?").get(`group-notify:${cid}`) as Record<string, unknown>;
    expect(group).toMatchObject({
      kind: "group-notify",
      contact_id: "R:registration",
      content: `【已约面试】张三 13800138000 · 本地示例工厂 · 本地示例岗位 · ${Number(interviewDate.slice(5,7))}/${Number(interviewDate.slice(8))} 14:00 · 广州市天河区测试路1号`,
    });
    // 群通知是纯文字：不能把定位卡的坐标/文件字段带进群消息。
    expect(String(group.content)).not.toContain("location_card");
    expect(String(group.content)).not.toContain("location_card_sha");
    expect(groupNoticeText("{姓名}", { 姓名: "张三" }, "pending")).toBe("【报名待约】张三");
    expect(groupNoticeText("【已约面试】{姓名}", { 姓名: "张三" }, "confirmed")).toBe("【已约面试】张三");
  });

  it("keeps a failed group notice queued with backoff, then fails after three retries", () => {
    // 群绑定失效：命令应留在队列等群恢复，而不是直接判死。
    app.db.prepare("UPDATE agent_devices SET data_json=json_remove(data_json,'$.group_chat') WHERE id=?").run(deviceId);
    app.db.prepare(`INSERT INTO bridge_commands(id,device_code,customer_id,contact_id,content,idempotency_key,kind,created_at)
      VALUES (?,?,0,?,?,?,'group-notify',?)`)
      .run(randomUUID(), code, "R:gone", "张三 明天面试", `group-notify:${cid}`, Date.now());
    let clock = Date.now();
    const store = new DeviceBridgeStore(app.db, () => clock);
    store.heartbeat(code, "online", account);

    const expectRetry = (retryCount: number, backoff: number) => {
      expect(store.claim(code)).toBeNull();
      const row = app.db.prepare("SELECT status,retry_at,retry_count FROM bridge_commands WHERE idempotency_key=?").get(`group-notify:${cid}`) as
        { status: string; retry_at: number; retry_count: number };
      expect(row).toMatchObject({ status: "queued", retry_count: retryCount });
      expect(row.retry_at).toBe(clock + backoff);
      clock += backoff + 1;
      store.heartbeat(code, "online", account);
    };
    expectRetry(1, 30_000);
    expectRetry(2, 120_000);
    expectRetry(3, 600_000);
    // 已重试 3 次仍核对不上，才落 failed。
    expect(store.claim(code)).toBeNull();
    expect(app.db.prepare("SELECT status,retry_count FROM bridge_commands WHERE idempotency_key=?").get(`group-notify:${cid}`))
      .toMatchObject({ status: "failed", retry_count: 3 });
  });

  it("derives the four interview states without changing the existing row shape", () => {
    archive(`S:${account}_confirmed`, 1);
    archive(`S:${account}_pending`, 0);
    archive(`S:${account}_none`, 0, "王五", "13700137000");
    app.db.prepare("UPDATE agent_archive SET interview_date='',interview_time='' WHERE session_key=?").run(`S:${account}_none`);
    archive(`S:${account}_incomplete`, 1, "", "13600136000");

    const rows = archiveCandidates(app.db);
    const byKey = new Map(rows.map(row => [String(row.session_key), row]));
    expect(byKey.get(`S:${account}_confirmed`)).toMatchObject({ interview_state: "confirmed" });
    expect(byKey.get(`S:${account}_pending`)).toMatchObject({ interview_state: "pending" });
    expect(byKey.get(`S:${account}_none`)).toMatchObject({ interview_state: "none" });
    expect(byKey.get(`S:${account}_incomplete`)).toMatchObject({ interview_state: "incomplete" });
    expect(interviewStateOf({ name: "张三", phone: "13800138000", date: "", time: "", confirmed: true })).toBe("none");
  });

  it("filters the list to confirmed interviews only", () => {
    archive(`S:${account}_confirmed`, 1);
    archive(`S:${account}_pending`, 0);
    archive(`S:${account}_none`, 0, "王五", "13700137000");
    app.db.prepare("UPDATE agent_archive SET interview_date='',interview_time='' WHERE session_key=?").run(`S:${account}_none`);

    const confirmed = archiveCandidates(app.db, undefined, "confirmed");
    expect(confirmed).toHaveLength(1);
    expect(confirmed[0]).toMatchObject({ session_key: `S:${account}_confirmed`, interview_state: "confirmed" });
    expect(archiveCandidates(app.db, undefined, "pending")).toHaveLength(1);
  });
});
