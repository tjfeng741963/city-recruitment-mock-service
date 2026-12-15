import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";
import { DeviceBridgeStore } from "../src/modules/messaging/device-bridge.js";

describe("Agent multi-applicant registration", () => {
  const code = "local-device-001", account = "1688858000000001", cid = `S:${account}_7881300000000002`;
  const group = "R:registration";
  const primary = { name: "张三", phone: "13800138000" }, other = { name: "李四", phone: "13900139000" };
  let app: FastifyInstance, bridge: DeviceBridgeStore, deviceToken: string, positionId: number, date: string;
  const turns = new Map<string, string>();
  const chat = async (input: string, turnId: string, receivedAt = new Date().toISOString()) => {
    if (!turns.has(turnId)) {
      const source = bridge.inboundEvent(code, `${cid}:${turnId}`, cid, input);
      const customerId = bridge.contact(code, cid, "小张");
      app.db.prepare("INSERT INTO agent_messages(device_code,customer_id,direction,content,status,source_event_id,created_at) VALUES (?,?,'inbound',?,'received',?,?)")
        .run(code, customerId, input, source, receivedAt);
      turns.set(turnId, input);
    }
    const response = await app.inject({ method: "POST", url: "/api/v1/agent/chat", headers: { authorization: `Bearer ${deviceToken}` },
      payload: { device_code: code, session_key: cid, text: input, turn_id: turnId, ordered_reply: true } });
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  };
  const groupCommands = () => app.db.prepare("SELECT id,content,status,message_id FROM bridge_commands WHERE contact_id=? ORDER BY rowid").all(group);
  const primaryArchive = (confirmed: boolean) => app.db.prepare(`INSERT INTO agent_archive
    (session_key,position_id,name,phone,interview_date,interview_time,interview_confirmed) VALUES (?,?,?,?,?,'14:00',?)`)
    .run(cid, positionId, primary.name, primary.phone, date, Number(confirmed));

  beforeEach(async () => {
    vi.stubEnv("REA_DATABASE_PATH", ":memory:");
    vi.stubEnv("AGENT_LLM_API_KEY", "fixture-only");
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"skip":true}' } }] })));
    turns.clear();
    date = new Date(Date.now() + 86_400_000).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
    app = buildServer();
    await app.ready();
    bridge = new DeviceBridgeStore(app.db);
    deviceToken = bridge.pair(code);
    bridge.heartbeat(code, "online", account);
    bridge.contact(code, cid, "小张");
    bridge.saveGroups(code, [{ conv_id: group, name: "报名群" }, { conv_id: "R:other", name: "另一个群" }], account);
    positionId = Number(app.db.prepare("SELECT id FROM service_positions WHERE status='enabled' LIMIT 1").get()!.id);
    app.db.prepare(`UPDATE agent_devices SET data_json=json_set(data_json,'$.group_chat',?,'$.agent_position_id',?,'$.reply_provider','agent',
      '$.appointment_dispatch_enabled',json('false')) WHERE json_extract(data_json,'$.device_code')=?`).run(group, positionId, code);
    app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_time','每天14:00') WHERE id=?").run(positionId);
  });

  afterEach(async () => { await app?.close(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it("keeps both merged real-name lines across a shift question without inferring attendance", async () => {
    const result = await chat("张三 13800138000\n李小四13900139000", "19");
    const people = () => JSON.parse(String(app.db.prepare("SELECT people_json FROM agent_multi_applicant_drafts WHERE session_key=?").get(cid)?.people_json));
    expect(result.archive).toMatchObject({ ...primary, interview_confirmed: false });
    expect(result.reply.messages[0].content).not.toMatch(/姓名|手机号/);
    expect(people()).toEqual([primary, { name: "李小四", phone: other.phone }]);
    await chat("这个招的是临时工吗", "20");
    expect(people()).toEqual([primary, { name: "李小四", phone: other.phone }]);
    expect(groupCommands()).toHaveLength(0);
  });

  it("does not silently register the first applicant when the reply to a shared prompt is ambiguous", async () => {
    primaryArchive(false);
    const response = await chat("张三 13800138000\n李四13900139000", "20");
    expect(response.archive.interview_confirmed).toBe(false);
    expect(groupCommands()).toHaveLength(0);
    const prompt = response.reply.messages[0].content;
    bridge.observeOutbound(code, cid + ":21", cid, prompt, "小张", new Date(Date.now() - 1000).toISOString());
    await chat("我能来，他还没确定", "22");
    expect(groupCommands()).toHaveLength(0);
    expect(app.db.prepare("SELECT interview_confirmed FROM agent_archive WHERE session_key=?").get(cid)?.interview_confirmed).toBe(0);
  });

  it("queues two independently receipted lines without changing the existing contact or duplicating a retry", async () => {
    primaryArchive(true);
    const input = "我们两个人都可以来面试\n姓名：张三 手机号：13800138000\n姓名：李四 手机号：13900139000";
    expect(await chat(input, "20")).toMatchObject({ ok: true, reply: { skip: false } });
    expect(await chat(input, "20")).toMatchObject({ ok: true });
    expect(groupCommands().map(row => row.content)).toEqual([
      expect.stringContaining("张三 13800138000"), expect.stringContaining("李四 13900139000"),
    ]);
    expect(groupCommands().some(row => String(row.content).includes("小张"))).toBe(false);
    const first = bridge.claim(code)!;
    expect(first.contact_id).toBe(group);
    expect(() => bridge.receipt(code, first.id, first.lease_token, "succeeded", "R:other:1")).toThrow();
    bridge.receipt(code, first.id, first.lease_token, "succeeded", group + ":1");
    const second = bridge.claim(code)!;
    expect(() => bridge.receipt(code, second.id, second.lease_token, "succeeded", group + ":2", true)).toThrow();
    expect(() => bridge.receipt(code, second.id, second.lease_token, "succeeded", group + ":1")).toThrow();
    bridge.receipt(code, second.id, second.lease_token, "succeeded", group + ":2");
    expect(groupCommands().map(row => row.message_id)).toEqual([group + ":1", group + ":2"]);
    expect(app.db.prepare("SELECT name,phone FROM agent_archive WHERE session_key=?").get(cid)).toMatchObject(primary);
  });

  it("fills a subsequently supplied companion number without replaying an already-queued primary", async () => {
    primaryArchive(true);
    await chat("我们两个人都可以来面试\n张三 13800138000\n李四", "20");
    expect(groupCommands().map(row => row.content)).toEqual([expect.stringContaining("张三 13800138000")]);
    const first = bridge.claim(code)!;
    bridge.receipt(code, first.id, first.lease_token, "succeeded", group + ":1");
    expect(await chat("李四的手机号是13900139000", "21")).toMatchObject({ ok: true, reply: { skip: false } });
    expect(groupCommands().map(row => row.content)).toEqual([
      expect.stringContaining("张三 13800138000"), expect.stringContaining("李四 13900139000"),
    ]);
    expect(app.db.prepare("SELECT name,phone FROM agent_archive WHERE session_key=?").get(cid)).toMatchObject(primary);
  });

  it("does not notify before confirmation or pair multiple loose names and numbers by order", async () => {
    primaryArchive(false);
    const result = await chat("两个人报名\n姓名：张三、李四\n手机号：13800138000、13900139000", "20");
    expect(result).toMatchObject({ ok: true, reply: { skip: false } });
    expect(groupCommands()).toEqual([]);
    expect(app.db.prepare("SELECT name,phone FROM agent_archive WHERE session_key=?").get(cid)).toMatchObject(primary);
  });

  it("does not treat two completed detail lines as agreement for both people", async () => {
    primaryArchive(true);
    const result = await chat("姓名：张三 手机号：13800138000；姓名：李四 手机号：13900139000", "20");
    expect(result.reply.messages[0].content).toContain("两位都能");
    expect(groupCommands()).toEqual([]);
    expect(await chat("我们两个人都可以来面试", "21")).toMatchObject({ ok: true, reply: { skip: false } });
    expect(groupCommands().map(row => row.content)).toEqual([
      expect.stringContaining("张三 13800138000"), expect.stringContaining("李四 13900139000"),
    ]);
  });

  it("keeps an existing partial primary identity when the companion is listed first", async () => {
    primaryArchive(true);
    app.db.prepare("UPDATE agent_archive SET phone='' WHERE session_key=?").run(cid);
    await chat("我们两个人都可以来面试\n李四13900139000\n张三13800138000", "20");
    expect(app.db.prepare("SELECT name,phone FROM agent_archive WHERE session_key=?").get(cid)).toMatchObject(primary);
    expect(groupCommands().map(row => row.content)).toEqual([
      expect.stringContaining("张三 13800138000"), expect.stringContaining("李四 13900139000"),
    ]);
  });

  it("allows a new shared registration after the current appointment was delivered", async () => {
    const text = "明天14:00可以来面试吗？";
    const sentAt = new Date(Date.now() - 2000).toISOString();
    bridge.observeOutbound(code, cid + ":19", cid, text, "小张", sentAt);
    app.db.prepare("INSERT INTO agent_session(session_key,position_id,context_json) VALUES (?,?,?)")
      .run(cid,positionId,JSON.stringify([{ role: "agent", at: sentAt,
        reply: { messages: [{ type: "text", content: text }] } }]));
    const reply = await chat("我们两个人都可以来面试\n张三13800138000\n李四13900139000", "20");
    expect(reply).toMatchObject({ ok: true, archive: { ...primary, interview_date: date, interview_time: "14:00", interview_confirmed: true } });
    expect(groupCommands()).toHaveLength(2);
  });

  it("accepts a short yes only when the question sent immediately before it asks for both applicants", async () => {
    primaryArchive(true);
    const details = await chat("姓名：张三 手机号：13800138000；姓名：李四 手机号：13900139000", "20",
      new Date(Date.now() - 5000).toISOString());
    expect(groupCommands()).toEqual([]);
    const offered = details.reply.messages[0].content;
    bridge.observeOutbound(code, cid + ":21", cid, offered, "小张", new Date(Date.now() - 2000).toISOString());
    await chat("好的", "22");
    expect(groupCommands()).toHaveLength(2);
  });

  it("keeps a delivered slot for a follow-on phone only after both applicants accepted it", async () => {
    const invitation = "明天14:00可以来面试吗？";
    const sentAt = new Date(Date.now() - 10_000).toISOString();
    bridge.observeOutbound(code, cid + ":19", cid, invitation, "小张", sentAt);
    app.db.prepare("INSERT INTO agent_session(session_key,position_id,context_json) VALUES (?,?,?)")
      .run(cid, positionId, JSON.stringify([{ role: "agent", at: sentAt,
        reply: { messages: [{ type: "text", content: invitation }] } }]));
    const requestingPhone = await chat("我们两个人都可以来面试\n张三 13800138000\n李四", "20",
      new Date(Date.now() - 5000).toISOString());
    expect(requestingPhone.reply.messages[0].content).toContain("李四");
    expect(groupCommands()).toEqual([]);
    bridge.observeOutbound(code, cid + ":21", cid, requestingPhone.reply.messages[0].content, "小张",
      new Date(Date.now() - 2000).toISOString());
    const reply = await chat("李四的手机号是13900139000", "22");
    expect(reply.archive.interview_confirmed).toBe(true);
    expect(groupCommands()).toHaveLength(2);
  });

  it("does not claim a companion group notice after the chat withdrew its acceptance", async () => {
    primaryArchive(true);
    const acceptance = "我们两个人都可以来面试\n张三13800138000\n李四13900139000";
    await chat(acceptance, "20");
    const first = bridge.claim(code)!;
    bridge.receipt(code, first.id, first.lease_token, "succeeded", group + ":1");
    await chat("我们两个都不来面试了", "21");
    expect(await chat(acceptance, "20")).toMatchObject({ ok: true, reply: { skip: true } });
    expect(bridge.claim(code)).toBeNull();
    expect(groupCommands().map(row => row.status)).toEqual(["succeeded", "failed"]);
  });

  it("does not redirect a queued companion notice when the configured group changes", async () => {
    primaryArchive(true);
    await chat("我们两个人都可以来面试\n张三13800138000\n李四13900139000", "20");
    app.db.prepare("UPDATE agent_devices SET data_json=json_set(data_json,'$.group_chat','R:other') WHERE json_extract(data_json,'$.device_code')=?").run(code);
    expect(bridge.claim(code)).toBeNull();
    expect(groupCommands().map(row => row.status)).toEqual(["queued", "queued"]);
    expect(app.db.prepare("SELECT COUNT(*) AS n FROM bridge_commands WHERE contact_id='R:other'").get()?.n).toBe(0);
  });

  it("holds a queued companion notice when that person later supplies a conflicting number", async () => {
    primaryArchive(true);
    await chat("我们两个人都可以来面试\n张三13800138000\n李四13900139000", "20");
    const first = bridge.claim(code)!;
    bridge.receipt(code, first.id, first.lease_token, "succeeded", group + ":1");
    const conflict = await chat("李四的手机号是13900139001", "21");
    expect(conflict.reply.messages[0].content).toContain("不能确认");
    expect(bridge.claim(code)).toBeNull();
    expect(groupCommands().map(row => row.status)).toEqual(["succeeded", "failed"]);
  });
});
