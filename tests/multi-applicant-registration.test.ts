import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";
import { DeviceBridgeStore } from "../src/modules/messaging/device-bridge.js";
import { buildArchiveNoticeLine } from "../src/modules/agent/archive-notify.js";
import { ensureGroupConversation } from "../src/shared/invite-group.js";
import { guessCustomerName } from "../src/modules/agent/agent-orchestrator.js";

describe("Agent multi-applicant registration", () => {
  const code = "local-device-001", account = "1688858000000001", cid = `S:${account}_7881300000000002`;
  const group = "R:registration";
  const primary = { name: "张三", phone: "13800138000" }, other = { name: "李四", phone: "13900139000" };
  let app: FastifyInstance, bridge: DeviceBridgeStore, deviceToken: string, positionId: number, date: string;
  const turns = new Map<string, string>();
  const chat = async (input: string, turnId: string, receivedAt = new Date().toISOString(), durable = false) => {
    if (!turns.has(turnId)) {
      const source = bridge.inboundEvent(code, `${cid}:${turnId}`, cid, input);
      const customerId = bridge.contact(code, cid, "小张");
      app.db.prepare("INSERT INTO agent_messages(device_code,customer_id,direction,content,status,source_event_id,created_at,wecom_inbound_id) VALUES (?,?,'inbound',?,'received',?,?,?)")
        .run(code, customerId, input, source, receivedAt, turnId);
      turns.set(turnId, input);
    }
    const response = await app.inject({ method: "POST", url: "/api/v1/agent/chat", headers: { authorization: `Bearer ${deviceToken}` },
      payload: { device_code: code, session_key: cid, text: input, turn_id: turnId, ordered_reply: true, durable_appointment_delivery: durable } });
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

  afterEach(async () => { vi.useRealTimers(); await app?.close(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  const details = "张三 13800138000\n李四13900139000";
  it("adds both people to talent from the live chat route before confirmation without queueing group notices", async () => {
    app.db.prepare("UPDATE service_positions SET factory_id=NULL,data_json=json_set(data_json,'$.factory_name','测试厂') WHERE id=?").run(positionId);
    const result = await chat(details, "20");
    expect(result.archive.interview_confirmed).toBe(false);
    const people = app.db.prepare("SELECT DISTINCT name,phone FROM talent_registrations WHERE device_code=? AND factory='测试厂' ORDER BY phone");
    expect(people.all(code)).toEqual([primary, other]);
    await chat(details, "20");
    expect(people.all(code)).toEqual([primary, other]);
    expect(groupCommands()).toHaveLength(0);
  });

  it("keeps a referral question out of the registration name", async () => {
    const input = "这边我叫朋友一起过去的话有没介绍费";
    expect(guessCustomerName(input)).toBe("");
    const response = await chat(input, "17", at(17));
    expect(response.archive?.name || "").toBe("");
    expect(guessCustomerName("我叫张三，带朋友一起去")).toBe("张三");
  });

  it.each(["正确人数", "只问两位", "只同意两位", "新增后沿用旧确认"])(
    "matches consecutive split forms and admits only the exact confirmed headcount %s", async condition => {
      primaryArchive(true);
      const forms = ["张三\n13800138000", "李四\n13900139000", "王五 \n13700137000", "赵六\n13600136000"];
      await chat(forms[1], "20", at(20));
      if (condition === "新增后沿用旧确认") {
        invite("明天14:00面试，两位都能来吗？", 21);
        await chat("可以", "22", at(22));
      }
      const before = groupCommands().length;
      const result = await chat(forms.slice(2).join("\n"), "23", at(23));
      expect(result.reply.messages[0].content).toContain("4位都能来面试吗");
      expect(groupCommands()).toHaveLength(before);
      expect(result.archive).toMatchObject(primary);
      const draft = app.db.prepare("SELECT people_json,accepted_date FROM agent_multi_applicant_drafts WHERE session_key=?").get(cid);
      expect(JSON.parse(String(draft?.people_json))).toEqual([primary, other,
        { name: "王五", phone: "13700137000" }, { name: "赵六", phone: "13600136000" }]);
      expect(draft?.accepted_date).toBe("");
      invite(condition === "只问两位" ? "明天14:00面试，两位都能来吗？" : result.reply.messages[0].content, 24);
      const answer = condition === "只同意两位" ? "我们两个人都可以来面试" : "可以";
      await chat(answer, "25", at(25));
      if (condition === "正确人数" || condition === "新增后沿用旧确认") {
        expect(groupCommands()).toHaveLength(4);
        for (const form of forms) {
          const [name, number] = form.split(/\s+/u);
          expect(groupCommands().filter(row => String(row.content).includes(name + " " + number))).toHaveLength(1);
        }
        await chat(answer, "25", at(25));
        expect(groupCommands()).toHaveLength(4);
      } else expect(groupCommands()).toHaveLength(before);
    });

  it("keeps the first applicant when three more split forms arrive in one turn", async () => {
    primaryArchive(true);
    const result = await chat("李四\n13900139000\n王五\n13700137000\n赵六\n13600136000", "20", at(20));
    expect(result.reply.messages[0].content).toContain("4位都能来面试吗");
    expect(result.archive).toMatchObject(primary);
    expect(groupCommands()).toHaveLength(0);
  });

  it("retains complete alternating registration lines and rejects loose lists", async () => {
    const result = await chat("张三\n13800138000\n李四\n13900139000\n王五\n13700137000", "20");
    expect(result.reply.messages[0].content).toContain("3位");
    expect(groupCommands()).toHaveLength(0);
    const invalid = await chat("周七\n郑八\n13500135000\n13400134000", "21");
    expect(invalid.reply.messages[0].content).toContain("确认每位");
    expect(groupCommands()).toHaveLength(0);
  });

  it.each(["今天呢", "明天可以吗", "周一呢", "今天面试吗", "几点呢", "还早", "太晚了"])(
    "preserves both registrations when the message batch includes %s", async question => {
      invite("明天14:00面试，你能来吗？", 18);
      const result = await chat(details + "\n" + question, "19", at(19));
      const row = app.db.prepare("SELECT people_json, accepted_date FROM agent_multi_applicant_drafts WHERE session_key=?").get(cid);
      expect(JSON.parse(String(row?.people_json ?? "[]"))).toEqual([primary, other]);
      expect(row?.accepted_date).toBe("");
      expect(result.reply.messages[0].content).toContain("两位");
      expect(result.reply.messages[0].content).not.toMatch(/姓名|手机号/);
      expect(groupCommands()).toHaveLength(0);
    });

  it("keeps an actual third name ambiguous even when the other two provided details", async () => {
    const response = await chat(details + "\n王小五", "20");
    expect(response.reply.messages[0].content).toContain("确认每位");
    expect(groupCommands()).toHaveLength(0);
  });

  const at = (step: number) => new Date(Date.now() - (60 - step) * 1000).toISOString();
  const invite = (text: string, step: number) => {
    bridge.observeOutbound(code, cid + ":" + step, cid, text, "小张", at(step));
    const context = JSON.stringify([{ role: "agent", at: at(step), reply: { messages: [{ type: "text", content: text }] } }]);
    app.db.prepare("UPDATE agent_session SET context_json=? WHERE session_key=?").run(context, cid);
  };

  function groupFixture() {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-29T14:05:00+08:00"));
    const point = { name: "测试集合点", address: "测试路28号", lng: 113.5, lat: 23.1 };
    app.db.prepare("UPDATE service_positions SET data_json=? WHERE id=?").run(JSON.stringify({
      interview_time: "周一至周六 上午10点40分准时到", interview_points: [point],
    }), positionId);
    let id = 100;
    const send = async (input: string, observed = true) => {
      vi.advanceTimersByTime(5000);
      const result = await chat(input, String(++id), new Date().toISOString(), true);
      if (observed) for (const message of result.reply.messages) {
        vi.advanceTimersByTime(5000);
        bridge.observeOutbound(code, cid + ":" + ++id, cid, message.content, "小张", new Date().toISOString());
      }
      return result;
    };
    return { send, point };
  }

  const third = "王五 13700137000";
  it.each(["30号", "31号", "32号"])("多人报名按每人的短日期核对同一场次 %s", async date => {
    const { send } = groupFixture();
    await send("我们两个人一起报名");
    const result = await send("名字：张三\n年龄：23\n电话：13800138000\n面试入职日期：明天\n\n"
      + "名字：李四\n年龄：23\n电话：13900139000\n面试入职日期：" + date);
    expect(result.archive.interview_confirmed).toBe(date === "30号");
    expect(groupCommands()).toHaveLength(date === "30号" ? 2 : 0);
  });

  it.each(["同条", "分轮", "填表", "逐人补电话", "声明和姓名号码混合分行"])("组团报名%s：资料齐且场次明确就逐人转群", async mode => {
    const { send, point } = groupFixture();
    if (mode !== "声明和姓名号码混合分行") {
      expect((await send("我们三个人一起报名")).reply.messages[0].content).toContain("3位");
    }
    const entries = ["张三 13800138000", "李四 13900139000", third];
    let offer;
    if (mode === "声明和姓名号码混合分行") {
      offer = await send("我们三个人组团报名\n" + entries.join("\n").replaceAll(" ", "\n"));
    } else if (mode === "分轮") {
      await send(entries[0]);
      await send(entries[1]);
      expect((await send("好")).reply.messages[0].content).toContain("其余1位");
      offer = await send(third);
    } else if (mode === "逐人补电话") {
      for (const entry of entries) {
        const [name, number] = entry.split(" ");
        expect((await send(name)).reply.messages[0].content).toContain(name + "的手机号");
        offer = await send(number);
      }
    } else if (mode === "填表") {
      offer = await send(entries.map(entry => {
        const [name, number] = entry.split(" ");
        return "名字：" + name + "\n年龄：23\n电话：" + number + "\n面试入职日期：明天";
      }).join("\n\n"));
    } else offer = await send(entries.join("\n"));
    const result = offer;
    expect(result.archive).toMatchObject({ ...primary, interview_confirmed: true });
    expect(result.reply.messages[0].content).toContain("2026-12-30 10:40");
    expect(result.reply.messages[0].content).not.toMatch(/能来|确定|待安排/);
    expect(groupCommands()).toHaveLength(3);
    expect(result).toMatchObject({ appointment_confirmation: true, location_card: point });
    expect(result.reply.messages[0].content).toContain("张三、李四、王五你们好");
    const active = await app.inject({ method: "GET", headers: { authorization: "Bearer " + deviceToken },
      url: "/api/v1/agent/execution-traces/" + result.trace_id + "/appointment-delivery?device_code=" + code + "&session_key=" + encodeURIComponent(cid) });
    expect(active.json()).toMatchObject({ active: true });
    await send("好的");
    const notices = groupCommands().map(row => String(row.content));
    expect(notices).toHaveLength(3);
    for (const entry of entries) expect(notices.filter(text => text.includes(entry) && text.includes(point.address))).toHaveLength(1);
  });

  it("第一份资料后直接追加另一份，保留原配对并重新询问两人", async () => {
    const { send } = groupFixture();
    const first = await send("张三 13800138000");
    expect(first.reply.messages[0].content).toContain("你能来面试吗");
    const next = await send("李四 13900139000");
    expect(next.archive).toMatchObject({ ...primary, interview_confirmed: false });
    expect(next.reply.messages[0].content).toContain("两位都能来面试吗");
    await send("都可以");
    expect(groupCommands().map(row => row.content)).toEqual([
      expect.stringContaining("张三 13800138000"), expect.stringContaining("李四 13900139000"),
    ]);
  });

  it.each(["李四", "李四、王五"])("部分人员退出后重新核对 %s，旧确认不能转群", async selection => {
    const { send } = groupFixture();
    await send(details + "\n" + third);
    expect((await send("张三不来")).reply.messages[0].content).toContain("只发确定");
    await send("好");
    const offer = await send(selection);
    expect(offer.reply.messages[0].content).toContain(selection === "李四" ? "李四能来面试吗" : "两位都能来面试吗");
    expect(groupCommands()).toEqual([]);
    await send("可以");
    const lines = groupCommands().map(row => String(row.content));
    expect(lines).toHaveLength(selection.split("、").length);
    expect(lines.join()).not.toContain(primary.phone);
    expect(lines[0]).toContain("李四 13900139000");
    if (lines.length > 1) expect(lines[1]).toContain(third);
  });

  it("缺少点名追问的出站时，孤立号码不能替换主报名人", async () => {
    const { send } = groupFixture();
    await send("我们两个人报名\n张三 13800138000\n李四", false);
    const answer = await send(other.phone);
    expect(answer.reply.messages[0].content).toContain("确认每位");
    expect(answer.archive).toMatchObject(primary);
    await send("好");
    expect(groupCommands()).toEqual([]);
  });

  it("同一号码报两个人时要求重新配对", async () => {
    const { send } = groupFixture();
    const answer = await send("张三 13800138000\n李四 13800138000");
    expect(answer.reply.messages[0].content).toContain("确认每位");
    await send("好");
    expect(groupCommands()).toEqual([]);
  });

  it("accepts a delivered natural invitation for both after a scheduling question", async () => {
    await chat(details, "20", at(20));
    await chat("明天有面试吗", "21", at(21));
    invite("面试安排在明天14:00。两位能到吗？", 22);
    expect((await chat("好的", "23", at(23))).archive).toMatchObject({ ...primary, interview_confirmed: true });
    expect(groupCommands().map(row => row.content)).toEqual([
      expect.stringContaining(primary.phone), expect.stringContaining(other.phone),
    ]);
  });

  it("asks both applicants to confirm when a short answer only addressed a singular question", async () => {
    await chat(details, "20", at(20));
    invite("两位的资料收到了。明天14:00面试，你能来吗？", 21);
    const reply = await chat("可以", "22", at(22));
    expect(reply.archive.interview_confirmed).toBe(false);
    expect(groupCommands()).toHaveLength(0);
    expect(reply.reply.messages[0].content).toContain("两位都能");
    invite(reply.reply.messages[0].content, 23);
    await chat("可以", "24", at(24));
    expect(groupCommands()).toHaveLength(2);
  });

  it("does not reuse the same question after the customer limits attendance to one person", async () => {
    await chat(details, "20", at(20));
    invite("明天14:00到厂面试，两位都能来吗？", 21);
    await chat("就我自己过去", "22", at(22));
    await chat("好的", "23", at(23));
    expect(groupCommands()).toHaveLength(0);
  });

  it.each(["嗯", "嗯嗯", "谢谢", "收到"])("limits the brief answer %s to a delivered joint question", async answer => {
    await chat(details, "20", at(20));
    invite("面试安排是明天14:00。两位都能来面试吗？", 21);
    await chat(answer, "22", at(22));
    expect(groupCommands()).toHaveLength(answer.startsWith("嗯") ? 2 : 0);
  });

  async function missedCompanion(split = false) {
    const nextMonday = new Date(Date.now() + 2 * 86_400_000);
    while (nextMonday.toLocaleDateString("en-US", { weekday: "short", timeZone: "Asia/Shanghai" }) !== "Mon") {
      nextMonday.setUTCDate(nextMonday.getUTCDate() + 1);
    }
    date = nextMonday.toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
    app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_time','周一 下午12点-12点半准时到') WHERE id=?").run(positionId);
    await chat(details, "20", at(20));
    const customer = bridge.contact(code, cid, "小张");
    const incoming = (turn: number, content: string) => {
      const source = bridge.inboundEvent(code, cid + ":" + turn, cid, content);
      app.db.prepare("INSERT INTO agent_messages(device_code,customer_id,direction,content,status,source_event_id,created_at,wecom_inbound_id) VALUES (?,?,'inbound',?,'received',?,?,?)")
        .run(code, customer, content, source, at(turn), String(turn));
    };
    const recorded = (turn: number, content: string, reply = {}) => {
      const id = cid + ":" + turn;
      bridge.observeOutbound(code, id, cid, content, "小张", at(turn));
      app.db.prepare("INSERT INTO agent_execution_trace(trace_id,device_code,session_key,position_id,engine,status,delivery_status,delivery_message_id,reply_json) VALUES (?,?,?,?,'agent','succeeded','sent',?,?)")
        .run(id, code, cid, positionId, id, JSON.stringify({ messages: [{ type: "text", content }], ...reply }));
    };
    if (split) {
      app.db.prepare("UPDATE agent_messages SET content=? WHERE device_code=? AND wecom_inbound_id='20'").run(details.split("\n")[0], code);
      incoming(21, details.split("\n")[1]);
      recorded(22, "两位的报名资料已收到。请问两位打算哪天几点来面试？");
      incoming(23, "今天12点");
      recorded(24, date + " 12:30面试，你能来吗？");
      incoming(25, "可以");
      app.db.prepare("UPDATE agent_multi_applicant_drafts SET last_turn_id='25' WHERE session_key=?").run(cid);
      recorded(31, "两位的报名资料已收到。面试安排是" + date + " 12:30。两位都能来面试吗？");
      incoming(32, "嗯");
    } else {
      recorded(21, "两位的报名资料已收到。请问两位打算哪天几点来面试？");
      incoming(22, "明天有面试吗");
      recorded(23, "明天没有面试安排，这边是每周一下午12点-12点半到厂里看车间面试，也就是" + date + "周一。两位能到吗？");
      incoming(24, "好的");
      recorded(25, "请告诉我你能到厂的日期和时间。");
      incoming(26, "就周一啊");
      recorded(27, "好的，那就定在" + date + "周一中午12点半，能到厂面试吗？");
      incoming(28, "做到年底能结清工资吗？");
      recorded(29, "离职当天结清。你是打算做到年底吗？");
      incoming(30, "对啊");
      recorded(31, "好的，那" + date + "周一中午12点半到厂看车间面试，能到吗？");
      incoming(32, "可以");
    }
    const text = "张三你好，面试安排：" + date + " 12:30";
    bridge.observeOutbound(code, cid + ":33", cid, text, "小张", at(33));
    recorded(34, "[位置]", { appointment_delivery: { turn_id: "32", account_id: account, date, time: "12:30", text } });
    incoming(35, split ? "不体检不卡纹身吗" : "OK");
    app.db.prepare("UPDATE agent_archive SET interview_date=?,interview_time='12:30',interview_confirmed=1 WHERE session_key=?").run(date, cid);
    const content = buildArchiveNoticeLine(app.db, { ...primary, positionId, interviewDate: date, interviewTime: "12:30" });
    const customerId = ensureGroupConversation(app.db, code, group, "报名群");
    bridge.enqueue({ deviceCode: code, customerId, content, idempotencyKey: "group-notify:" + cid });
    const first = bridge.claim(code)!;
    bridge.receipt(code, first.id, first.lease_token, "succeeded", group + ":41");
    bridge.observeOutbound(code, group + ":41", group, content, "报名群", at(41));
    return incoming;
  }

  it.each(["intact", "withdrawn", "missing", "changed", "singular", "courtesy", "other session", "new phone", "reschedule"])(
    "recovers a split pair after the draft advances to a later acknowledgement, %s", async condition => {
      const incoming = await missedCompanion(true);
      incoming(36, "短期工也是21一小时吗");
      incoming(37, "长白班吗");
      incoming(38, "最少干多久");
      incoming(39, "干一个月也可以随时走吗");
      incoming(40, "有干活的视频吗");
      incoming(41, "干活的视频有吗");
      incoming(42, "没发过来");
      incoming(43, "吃饭全免费吗");
      incoming(44, "需要搬东西吗");
      incoming(45, "视频发一下");
      if (condition === "withdrawn") incoming(46, "我们不来了");
      if (condition === "other session") app.db.prepare("DELETE FROM bridge_inbound WHERE event_id=?").run(cid + ":21");
      if (condition === "new phone") incoming(46, "李四改成13900139001");
      if (condition === "reschedule") incoming(46, "长白班吗，改期到下周");
      if (condition === "missing") app.db.prepare("DELETE FROM agent_messages WHERE wecom_inbound_id='20'").run();
      if (condition === "changed") app.db.prepare("UPDATE agent_messages SET content='李四13900139001' WHERE wecom_inbound_id='21'").run();
      if (condition === "singular") app.db.prepare("UPDATE agent_messages SET content='你能来吗？' WHERE content LIKE '%两位都能来面试吗？'").run();
      if (condition === "courtesy") app.db.prepare("UPDATE agent_messages SET content='收到' WHERE wecom_inbound_id='32'").run();
      const second = new DeviceBridgeStore(app.db).claim(code);
      if (condition === "intact") {
        expect(second).toMatchObject({ contact_id: group, content: expect.stringContaining(other.phone) });
        expect(new DeviceBridgeStore(app.db).claim(code)).toBeNull();
      } else expect(second).toBeNull();
    });

  it("reconciles a shared range later confirmed at its end, once, after restarting", async () => {
    await missedCompanion();
    const restarted = new DeviceBridgeStore(app.db);
    const second = restarted.claim(code)!;
    expect(second).toMatchObject({ contact_id: group, content: expect.stringContaining("李四 " + other.phone) });
    expect(second.content).toContain("12:30");
    restarted.receipt(code, second.id, second.lease_token, "succeeded", group + ":42");
    expect(new DeviceBridgeStore(app.db).claim(code)).toBeNull();
    expect(groupCommands().map(row => row.message_id)).toEqual([group + ":41", group + ":42"]);
    expect(app.db.prepare("SELECT count(*) AS n FROM bridge_commands").get()?.n).toBe(2);
  });

  it.each(["withdrawn", "only one", "missing receipt", "already delivered", "group changed", "other time"])(
    "blocks historical companion recovery for %s", async reason => {
      const incoming = await missedCompanion();
      if (reason === "withdrawn") incoming(42, "我们都不来了");
      if (reason === "only one") incoming(42, "就我自己过去");
      if (reason === "missing receipt") app.db.prepare("UPDATE agent_execution_trace SET delivery_status='' WHERE delivery_message_id=?").run(cid + ":23");
      if (reason === "already delivered") bridge.observeOutbound(code, group + ":42", group, "李四 " + other.phone, "报名群", at(42));
      if (reason === "group changed") app.db.prepare("UPDATE agent_devices SET data_json=json_set(data_json,'$.group_chat','R:other') WHERE json_extract(data_json,'$.device_code')=?").run(code);
      if (reason === "other time") app.db.prepare("UPDATE agent_archive SET interview_time='14:00' WHERE session_key=?").run(cid);
      expect(bridge.claim(code)).toBeNull();
      expect(app.db.prepare("SELECT count(*) AS n FROM agent_multi_applicants").get()?.n).toBe(0);
      expect(groupCommands()).toHaveLength(1);
    });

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
