import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";
import { DeviceBridgeStore } from "../src/modules/messaging/device-bridge.js";
import { buildArchiveNoticeLine } from "../src/modules/agent/archive-notify.js";
import { openingRecontactConfig } from "../src/modules/recontact/opening-recontact.js";
import { cancelInvalidRecontacts, noteOpeningRecontact, queueDueRecontact, setRecontactDevice } from "../src/modules/recontact/recontact.js";

// Agent 会话接口（src/modules/agent/agent-chat.routes.ts）
//
// 只测不依赖网络的路径：上下文读取、dry 模式的 prompt 拼装、
// 以及「没配 key 时返回结构化的失败」——真实模型调用不放进单测。
describe("agent chat routes", () => {
  let app: FastifyInstance;
  let admin: Record<string, string>;
  let customer: Record<string, string>;
  let positionId: number;
  const saved = { ...process.env };

  const login = async (username: string) => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username, password: "local-demo-only" },
    });
    expect(res.statusCode).toBe(200);
    return { authorization: `Bearer ${res.json().access_token}` };
  };

  beforeEach(async () => {
    process.env.REA_DATABASE_PATH = ":memory:";
    process.env.REA_MESSAGE_CHANNEL_PROVIDER = "bridge";
    process.env.REA_DIFY_PROVIDER = "mock";
    delete process.env.AGENT_LLM_API_KEY;
    app = buildServer();
    await app.ready();
    admin = await login("local-admin");
    customer = await login("local-customer");

    const row = app.db
      .prepare("INSERT INTO service_positions(position_name,status,data_json) VALUES (?,?,?) RETURNING id")
      .get(
        "地铁安检员",
        "enabled",
        JSON.stringify({ wage_text: "22元/小时", place: "陈村基地", hours_text: "两班倒" }),
      ) as { id: number };
    positionId = Number(row.id);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    await app?.close();
    for (const key of [
      "REA_DATABASE_PATH",
      "REA_MESSAGE_CHANNEL_PROVIDER",
      "REA_DIFY_PROVIDER",
      "AGENT_LLM_API_KEY",
    ]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  const workFollowup = { needed: true, stage: "work_location", reason: "已回答工作地点，等待候选人回复" };

  function recontactFixture(question: string) {
    const code = "agent-followup-fixture";
    const contact = "S:account_candidate";
    const bridge = new DeviceBridgeStore(app.db);
    app.db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES ('复聊测试','enabled',?)")
      .run(JSON.stringify({ device_code: code, agent_position_id: positionId }));
    app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.work_address','陈村基地') WHERE id=?").run(positionId);
    const headers = { authorization: `Bearer ${bridge.pair(code)}` };
    bridge.heartbeat(code, "online", "account");
    const customerId = bridge.contact(code, contact, "测试候选人");
    expect(bridge.claim(code, "", true)).toBeNull();
    expect(setRecontactDevice(app.db, code, true)).toBe(true);
    for (const stage of ["work_location", "interview_invite"]) {
      app.db.prepare(`INSERT INTO recontact_rules(position_id,stage,enabled,wait_minutes,start_minute,end_minute,parts_json)
        VALUES (?,?,1,30,540,1260,?)`).run(positionId, stage, JSON.stringify([{ kind: "text", value: "方便聊一下面试吗？", delay_ms: 0 }]));
    }
    const recordInbound = (turnId: string, content: string) => {
      const event = bridge.inboundEvent(code, `${contact}:${turnId}`, contact, content);
      app.db.prepare(`INSERT INTO agent_messages(device_code,customer_id,direction,content,status,source_event_id,created_at)
        VALUES (?,?,'inbound',?,'received',?,?)`).run(code, customerId, content, event, new Date().toISOString());
    };
    recordInbound("456", question);
    return {
      code, contact, recordInbound,
      chat: (extra: Record<string, unknown> = {}) => app.inject({ method: "POST", url: "/api/v1/agent/chat", headers,
        payload: { device_code: code, session_key: contact, text: question, turn_id: "456", ...extra } }),
      delivery: (trace: string, status: string, sessionKey = contact) => app.inject({ method: "POST",
        url: `/api/v1/agent/execution-traces/${trace}/delivery`, headers,
        payload: { status, device_code: code, session_key: sessionKey } }),
    };
  }

  function mockAgentReply(output: Record<string, unknown>) {
    process.env.AGENT_LLM_API_KEY = "fixture-only";
    const mock = vi.fn(async (_url: unknown, _options: RequestInit) => new Response(JSON.stringify({ model: "deepseek-chat",
      choices: [{ message: { content: JSON.stringify(output) } }] })));
    vi.stubGlobal("fetch", mock);
    return mock;
  }

  const anchors = () => app.db.prepare("SELECT trace_id,stage,delivered_at FROM recontact_anchors").all();
  const jobs = () => app.db.prepare("SELECT stage,due_at FROM recontact_jobs").all();

  it("links the latest device model attempts to the real trace and updates delivery only from a receipt", async () => {
    const fixture = recontactFixture("您好");
    const response = { messages: [{ type: "text", content: "您好，想了解哪个岗位？" }] };
    const model = mockAgentReply(response);
    model.mockResolvedValueOnce(new Response("private provider detail", { status: 502 }));
    const result = (await fixture.chat()).json();
    expect(result.ok).toBe(true);
    const latest = async () => (await app.inject({ method: "GET", url: "/api/v1/settings/agent/model", headers: admin })).json().last_call;
    expect(await latest()).toMatchObject({
      attempts: [{ slot: 0, count: 2, code: "ok" }], status: "succeeded", delivery_status: "",
    });
    expect((await fixture.delivery(result.trace_id, "sent")).statusCode).toBe(200);
    expect((await latest()).delivery_status).toBe("sent");
    expect(JSON.stringify(await latest())).not.toContain("private provider detail");
  });

  it("keeps the normal Agent answer when optional follow-up state cannot be read",async()=>{
    const fixture=recontactFixture("工资多少");
    const messages=[{type:"text",content:"工资22元/小时。"}];
    mockAgentReply({messages});
    const prepare=app.db.prepare.bind(app.db);
    const spy=vi.spyOn(app.db,"prepare").mockImplementation((sql:string)=>{
      if(sql.includes("SELECT c.* FROM recontact_interview_cycles")) throw new Error("follow-up read unavailable");
      return prepare(sql);
    });
    try {
      const response=await fixture.chat();
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ok:true,reply:{messages}});
    } finally {spy.mockRestore();}
  });
  it("keeps the main delivery receipt successful when follow-up job creation fails",async()=>{
    const fixture=recontactFixture("工资多少");
    mockAgentReply({messages:[{type:"text",content:"你方便来面试吗？"}],followup:{needed:true,stage:"interview_invite",reason:"已发面试邀约，等待答复"}});
    const body=(await fixture.chat()).json();
    expect(anchors()).toHaveLength(1);
    app.db.exec("CREATE TRIGGER fail_followup_job BEFORE INSERT ON recontact_jobs BEGIN SELECT RAISE(ABORT,'job storage unavailable'); END");
    const receipt=await fixture.delivery(body.trace_id,"sent");
    expect(receipt.statusCode).toBe(200);
    expect(receipt.json()).toMatchObject({ok:true,delivery_status:"sent"});
    expect(jobs()).toHaveLength(0);
  });
  it("lets operators take over even when an existing follow-up snapshot is malformed",async()=>{
    const fixture=recontactFixture("工资多少");
    const schedule={rounds:[{enabled:true,mode:"after",wait_minutes:360,text:"跟进"}],min_gap_minutes:60,expiry_minutes:1440};
    app.db.prepare("UPDATE recontact_rules SET schedule_json=?,parts_json='[]' WHERE position_id=? AND stage='interview_invite'").run(JSON.stringify(schedule),positionId);
    mockAgentReply({messages:[{type:"text",content:"你方便来面试吗？"}]});
    const body=(await fixture.chat()).json();await fixture.delivery(body.trace_id,"sent");
    expect(jobs()).toHaveLength(1);
    app.db.prepare("UPDATE recontact_jobs SET schedule_json='broken-json'").run();
    const customerId=Number(app.db.prepare("SELECT customer_id FROM agent_conversations WHERE device_code=?").get(fixture.code)!.customer_id);
    const response=await app.inject({method:"POST",url:"/api/v1/agent/takeover",headers:admin,
      payload:{device_code:fixture.code,customer_id:customerId,takeover:true}});
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({success:true,takeover:true});
    expect(app.db.prepare("SELECT status FROM recontact_jobs").get()!.status).toBe("cancelled");
  });

  it("starts and rearms the opt-in interview schedule after real Agent delivery without rewriting the main answer",async()=>{
    const fixture=recontactFixture("工资多少");
    const schedule={rounds:[{enabled:true,mode:"after",wait_minutes:360,text:"固定跟进"}],min_gap_minutes:60,expiry_minutes:1440};
    app.db.prepare("UPDATE recontact_rules SET schedule_json=?,parts_json='[]' WHERE position_id=? AND stage='interview_invite'").run(JSON.stringify(schedule),positionId);
    const messages=[{type:"text",content:"你方便来面试吗？"}];
    mockAgentReply({messages,followup:{needed:false}});
    const body=(await fixture.chat()).json();
    expect(body.reply.messages).toEqual(messages);
    expect(anchors()).toEqual([expect.objectContaining({stage:"interview_invite",delivered_at:null})]);
    expect(jobs()).toEqual([]);
    await fixture.delivery(body.trace_id,"sent");expect(jobs()).toHaveLength(1);
    fixture.recordInbound("457","再考虑一下");
    cancelInvalidRecontacts(app.db,{device:fixture.code});
    const nextMessages=[{type:"text",content:"好的，有问题可以随时问我。"}];
    mockAgentReply({messages:nextMessages,followup:{needed:false}});
    const next=(await fixture.chat({text:"再考虑一下",turn_id:"457"})).json();
    expect(next.reply.messages).toEqual(nextMessages);
    expect(anchors()).toHaveLength(2);
    expect(app.db.prepare("SELECT COUNT(*) n FROM recontact_jobs WHERE status='scheduled'").get()!.n).toBe(0);
    await fixture.delivery(next.trace_id,"sent");
    expect(app.db.prepare("SELECT COUNT(*) n FROM recontact_jobs WHERE status='scheduled'").get()!.n).toBe(1);
    expect(app.db.prepare("SELECT COUNT(*) n FROM recontact_interview_cycles").get()!.n).toBe(1);
  });

  it("keeps a delivered interview invitation pending through an address question and collects missing details after consent", async () => {
    const fixture = recontactFixture("我想来面试");
    const bridge = new DeviceBridgeStore(app.db);
    const date = new Date(Date.now() + 86400000).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
    const prompt = `面试安排是${date} 12:00，你能到厂面试吗？`;
    mockAgentReply({ messages: [{ type: "text", content: prompt }] });
    const invitation = (await fixture.chat()).json();
    expect(invitation.archive).toMatchObject({ interview_date: date, interview_time: "12:00", interview_confirmed: false });
    bridge.observeOutbound(fixture.code, `${fixture.contact}:invite`, fixture.contact, prompt, "测试候选人");

    const location = "面试集合点在万宝正门。";
    mockAgentReply({ messages: [{ type: "text", content: location }] });
    await fixture.chat({ text: "是万宝那边吗？", turn_id: "457" });
    bridge.observeOutbound(fixture.code, `${fixture.contact}:location`, fixture.contact, location, "测试候选人");

    mockAgentReply({ skip: true });
    const clarify = (await fixture.chat({ text: "好的", turn_id: "458" })).json();
    expect(clarify.archive.interview_confirmed).toBe(false);
    expect(clarify.reply.skip).toBe(false);
    expect(clarify.reply.messages[0].content).toContain("确定能来");
    bridge.observeOutbound(fixture.code, `${fixture.contact}:clarify`, fixture.contact, clarify.reply.messages[0].content, "测试候选人");

    mockAgentReply({ skip: true });
    const confirmed = (await fixture.chat({ text: "👍🏽", turn_id: "459" })).json();
    expect(confirmed.archive.interview_confirmed).toBe(true);
    expect(confirmed.reply.messages[0].content).toContain("姓名和手机号");

    mockAgentReply({ skip: true, capture: { name: "张三" } });
    const missingPhone = (await fixture.chat({ text: "我叫张三", turn_id: "460" })).json();
    expect(missingPhone.reply.messages[0].content).toContain("手机号");
    expect(missingPhone.reply.messages[0].content).not.toContain("姓名");
  });

  it('accepts an explicit attendance commitment after a separate answer and preserves it through shift questions', async () => {
    const fixture = recontactFixture('我想来面试');
    const bridge = new DeviceBridgeStore(app.db);
    const date = new Date(Date.now() + 86400000).toLocaleDateString('sv-SE', {timeZone:'Asia/Shanghai'});
    const prompt = `面试安排是${date} 12:00，你能到厂面试吗？`;
    mockAgentReply({messages:[{type:'text',content:prompt}]});
    await fixture.chat();
    bridge.observeOutbound(fixture.code, `${fixture.contact}:450`, fixture.contact, prompt, '测试候选人');
    const answer = '目前确认的早班是08:00–20:00。';
    mockAgentReply({messages:[{type:'text',content:answer}]});
    await fixture.chat({text:'上班几点',turn_id:'457'});
    bridge.observeOutbound(fixture.code, `${fixture.contact}:451`, fixture.contact, answer, '测试候选人');
    mockAgentReply({skip:true});
    const confirmed = (await fixture.chat({text:'我确定来啊\n下星期一',turn_id:'458'})).json();
    expect(confirmed.archive.interview_confirmed).toBe(true);
    mockAgentReply({messages:[{type:'text',content:'费用按岗位资料确认。'}],interview:{confirmed:false}});
    const later = (await fixture.chat({text:'没有任何费用吧',turn_id:'459'})).json();
    expect(later.archive).toMatchObject({interview_date:date,interview_time:'12:00',interview_confirmed:true});
    expect(later.reply.messages.some((m:{content:string})=>m.content.includes('确定能来'))).toBe(false);
  });
  it('keeps the pending interview slot when the model mistakes a shift time for the booking',async()=>{
    const fixture=recontactFixture('我想来面试');
    const date=new Date(Date.now()+86400000).toLocaleDateString('sv-SE',{timeZone:'Asia/Shanghai'});
    const prompt=`面试安排是${date} 12:00，你能到厂面试吗？`;
    mockAgentReply({messages:[{type:'text',content:prompt}]});await fixture.chat();
    new DeviceBridgeStore(app.db).observeOutbound(fixture.code,`${fixture.contact}:450`,fixture.contact,prompt,'测试候选人');
    mockAgentReply({skip:true,interview:{date,time:'08:00',confirmed:false}});
    const result=(await fixture.chat({text:'确定\n确定那个工时8:00到20：00不加班就可以了',turn_id:'457'})).json();
    expect(result.archive).toMatchObject({interview_date:date,interview_time:'12:00',interview_confirmed:true});
  });

  it.each([
    ["好的\n张小明\n13800138000", true],
    ["好的\n张小明\n13800138000\n我不一定能来", false],
  ])("checks appointment consent in a batch of registration messages (%j)", async (input, confirmed) => {
    const fixture = recontactFixture("我想来面试");
    const bridge = new DeviceBridgeStore(app.db);
    const date = new Date(Date.now() + 86400000).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
    const prompt = `面试安排是${date} 12:00，你能到厂面试吗？`;
    mockAgentReply({ messages: [{ type: "text", content: prompt }] });
    await fixture.chat();
    bridge.observeOutbound(fixture.code, `${fixture.contact}:invite`, fixture.contact, prompt, "测试候选人");
    mockAgentReply({ skip: true, capture: { name: "张小明", phone: "13800138000" } });
    const result = (await fixture.chat({ text: input, turn_id: "457" })).json();
    expect(result.archive).toMatchObject({name: "张小明", phone: "13800138000", interview_confirmed: confirmed});
  });

  it("recovers a delivered legacy invitation and asks for confirmation after a location answer", async () => {
    const fixture = recontactFixture("好的");
    const bridge = new DeviceBridgeStore(app.db);
    const date = new Date(Date.now() + 86400000).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
    const prompt = `面试是每周一下午12点到12点半到厂里看车间，最近一场是下周一（${date}）下午12点。你看下能不能到？到了我带你进车间看。`;
    const location = "面试集合点在万宝正门。";
    app.db.prepare("INSERT INTO agent_session(session_key,position_id,context_json) VALUES (?,?,?)").run(
      fixture.contact, positionId, JSON.stringify([prompt, location].map(content => ({ role: "agent", reply: { messages: [{ type: "text", content }] } }))),
    );
    bridge.observeOutbound(fixture.code, `${fixture.contact}:450`, fixture.contact, prompt, "测试候选人", new Date(Date.now() - 120000).toISOString());
    bridge.observeOutbound(fixture.code, `${fixture.contact}:451`, fixture.contact, location, "测试候选人", new Date(Date.now() - 60000).toISOString());
    mockAgentReply({ skip: true });
    const clarify = (await fixture.chat()).json();
    expect(clarify.archive).toMatchObject({ interview_date: date, interview_time: "12:00", interview_confirmed: false });
    expect(clarify.reply.messages[0].content).toContain("确定能来");
    expect(clarify.reply.messages[0].content).toContain("姓名和手机号");
  });

  it.each([
    { name: "prior verified delivery", receipt: "454", confirms: true },
    { name: "positive emoji after verified delivery", receipt: "454", input: "👍", confirms: true },
    { name: "receipt alone is not attendance", receipt: "454", input: "收到", confirms: false, clarify: true },
    { name: "not delivered", receipt: "", confirms: false },
    { name: "delivery after the acknowledgement", receipt: "457", confirms: false },
    { name: "inbound order unavailable", receipt: "454", turnId: "", confirms: false },
    { name: "outbound order unavailable", receipt: "legacy", confirms: false },
    { name: "cancelled appointment", receipt: "454", suffix: "刚收到通知，这场已取消。", confirms: false },
    { name: "alternative appointment", receipt: "454", suffix: "后天下午2点也可以。", confirms: false },
    { name: "separate question", receipt: "454", suffix: "这个工资你能接受吗？", confirms: false, ordinaryFollowup: true },
    { name: "separate question without punctuation", receipt: "454", suffix: "这个工资你能接受吗", confirms: false, ordinaryFollowup: true },
    { name: "newer wage reply with a delivery receipt", receipt: "454", newerWageReceipt: true, confirms: false, ordinaryFollowup: true },
    { name: "range differs from the job settings", receipt: "454", configured: "每天12:00-13:00", confirms: false },
  ])("handles an acknowledgement of arrival instructions: $name", async ({ receipt, suffix, confirms, ordinaryFollowup, configured, turnId, newerWageReceipt, input, clarify }) => {
    const fixture = recontactFixture(input ?? "好");
    const date = new Date(Date.now() + 86_400_000).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
    const prompt = `面试是${date}中午12点到12点半准时到厂，现在约车的话时间有点紧，你算一下路程，能赶在12点半前到就行，到了厂门口直接给我打电话或发信息哈~。${suffix || ""}`;
    const weekday = "日一二三四五六"[new Date(date + "T00:00:00Z").getUTCDay()];
    app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_time',?) WHERE id=?")
      .run(configured || `周${weekday} 下午12点-12点半准时到`, positionId);
    app.db.prepare("INSERT INTO agent_session(session_key,position_id,context_json) VALUES (?,?,?)")
      .run(fixture.contact, positionId, JSON.stringify([{ role: "agent", reply: { messages: [{ type: "text", content: prompt }] } }]));
    if (receipt) observeRecruitmentText(fixture, prompt, receipt);
    if (newerWageReceipt) {
      app.db.prepare(`INSERT INTO agent_execution_trace(trace_id,session_key,device_code,position_id,status,delivery_status,delivery_message_id,delivery_at,reply_json)
        VALUES ('wage-receipt',?,?,?,'succeeded','sent',?,CURRENT_TIMESTAMP,?)`)
        .run(fixture.contact, fixture.code, positionId, fixture.contact + ":455", JSON.stringify({ messages: [{ type: "text", content: "工资22元/小时。" }] }));
    }
    mockAgentReply({ skip: true });
    const result = (await fixture.chat(turnId === undefined ? {} : { turn_id: turnId })).json();
    if (confirms) {
      expect(result).toMatchObject({ ok: true, archive: { interview_date: date, interview_time: "12:00", interview_confirmed: true },
        reply: { skip: false, messages: [{ type: "text", content: "麻烦发一下你的姓名和手机号，我帮你登记面试。" }] } });
    } else if (ordinaryFollowup) {
      expect(result).toMatchObject({ ok: true, archive: { interview_confirmed: false },
        reply: { skip: false, messages: [{ type: "text", content: "你有意向报名这个岗位吗？我可以帮你登记面试。" }] } });
    } else if (clarify) {
      expect(result).toMatchObject({ ok: true, archive: { interview_confirmed: false },
        reply: { skip: false, messages: [{ type: "text", content: expect.stringContaining("你确定能来吗") }] } });
    } else {
      expect(result).toMatchObject({ ok: true, archive: { interview_confirmed: false }, reply: { skip: true, messages: [] } });
    }
  });

  it("ignores an acknowledgement that was sent before the invitation reached WeCom", async () => {
    const fixture = recontactFixture("好的");
    const bridge = new DeviceBridgeStore(app.db);
    const date = new Date(Date.now() + 86400000).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
    const prompt = `面试安排是${date} 12:00，你能到厂面试吗？`;
    app.db.prepare("INSERT INTO agent_archive(session_key,position_id,interview_date,interview_time) VALUES (?,?,?,?)")
      .run(fixture.contact, positionId, date, "12:00");
    app.db.prepare("INSERT INTO agent_session(session_key,position_id,context_json) VALUES (?,?,?)").run(
      fixture.contact, positionId, JSON.stringify([{ role: "agent", reply: { messages: [{ type: "text", content: prompt }], interview: { date, time: "12:00" } } }]),
    );
    bridge.observeOutbound(fixture.code, `${fixture.contact}:457`, fixture.contact, prompt, "测试候选人");
    mockAgentReply({ skip: true, interview: { confirmed: true } });
    const result = (await fixture.chat()).json();
    expect(result.archive.interview_confirmed).toBe(false);
    expect(result.reply.skip).toBe(true);
  });

  function observeRecruitmentText(fixture: ReturnType<typeof recontactFixture>, content: string, messageId = "455") {
    new DeviceBridgeStore(app.db).observeOutbound(fixture.code, `${fixture.contact}:${messageId}`, fixture.contact,
      content, "测试候选人", new Date(Date.now() - 60_000).toISOString());
  }

  it.each(["好的", "好", "行", "ＯＫ！", "👍🏽", "🙂", "[微笑]"])(
    "continues a delivered job introduction when the candidate only replies %j",
    async input => {
      const fixture = recontactFixture(input);
      observeRecruitmentText(fixture, "你好呀～我这边是空调器厂的招聘，主要做零件组装。想了解啥都可以问我哈～", "454");
      observeRecruitmentText(fixture, "[位置]");
      mockAgentReply({ skip: true });
      const result = (await fixture.chat()).json();
      expect(result.reply).toMatchObject({
        skip: false,
        messages: [{ type: "text", content: "你有意向报名这个岗位吗？我可以帮你登记面试。" }],
      });
      expect(result.archive.interview_confirmed).toBe(false);
      expect(result.location_card).toBeUndefined();
    },
  );

  it("continues after a delivered answer about the job", async () => {
    const fixture = recontactFixture("行");
    observeRecruitmentText(fixture, "是两班倒，早班08:00–20:00，夜班20:00–08:00。");
    const model = mockAgentReply({ skip: true });
    const result = (await fixture.chat()).json();
    expect(result.reply).toMatchObject({ skip: false, messages: [{ type: "text", content: expect.stringContaining("有意向报名") }] });
    expect(model).not.toHaveBeenCalled();
  });

  it.each(["好", "可以", "能"])("开场已问能否到公司面试，回答%s只收资料，尚未确认场次", async input => {
    const fixture = recontactFixture(input);
    const prompt = "你看下薪资待遇和距离能不能接受，明天方便到公司面试入职吗？";
    const form = "麻烦填一下报名信息（姓名和电话填一下就行）\n名字：\n电话：";
    app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.base_sections.registration_form',?) WHERE id=?")
      .run(form, positionId);
    app.db.prepare("INSERT INTO position_opening(position_id,seq,kind,content,status) VALUES (?,3,'text',?,'enabled')")
      .run(positionId, prompt);
    observeRecruitmentText(fixture, prompt);
    const result = (await fixture.chat()).json();
    expect(result.reply.messages).toEqual([{ type: "text", content: form }]);
    expect(result.archive.interview_confirmed).toBe(false);
    expect(result.location_card).toBeUndefined();
    expect(app.db.prepare("SELECT count(*) n FROM bridge_commands").get()).toMatchObject({ n: 0 });
  });

  it("requests only missing registration details after a positive answer to a delivered sign-up question", async () => {
    const fixture = recontactFixture("OK");
    observeRecruitmentText(fixture, "你愿意报名吗？");
    app.db.prepare("INSERT INTO agent_archive(session_key,position_id,name) VALUES (?,?,?)")
      .run(fixture.contact, positionId, "张小明");
    mockAgentReply({ skip: true });
    const result = (await fixture.chat()).json();
    expect(result.reply).toMatchObject({
      skip: false,
      messages: [{ type: "text", content: "麻烦发一下你的手机号，我帮你登记面试。" }],
    });
    expect(result.archive.interview_confirmed).toBe(false);
  });

  it.each([
    ["可以来面试", "", "麻烦发一下你的姓名和手机号，我帮你登记面试。"],
    ["我可以去面试。", "张小明", "麻烦发一下你的手机号，我帮你登记面试。"],
  ])("collects registration immediately when a candidate says %j before a slot exists", async (input, name, expected) => {
    const fixture = recontactFixture(input);
    if (name) app.db.prepare("INSERT INTO agent_archive(session_key,position_id,name) VALUES (?,?,?)")
      .run(fixture.contact, positionId, name);
    const model = mockAgentReply({ messages: [{ type: "text", content: "哪天几点有空？" }] });
    const result = (await fixture.chat()).json();
    expect(result).toMatchObject({ ok: true, reply: { skip: false, messages: [{ type: "text", content: expected }] },
      archive: { interview_date: "", interview_time: "", interview_confirmed: false } });
    expect(result.location_card).toBeUndefined();
    expect(model).not.toHaveBeenCalled();
  });

  it.each(["matched", "wrong day", "other question", "conflict", "declined"])("核对周几到厂看车间的已送达邀约和连续短答 %s", async variant => {
    const fixture = recontactFixture(variant === "declined" ? "好\n去不了" : "好\n可以");
    const date = new Date(Date.now() + 2 * 86400000).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
    const weekday = "日一二三四五六"[new Date(date).getUTCDay()];
    const prompt = "资料收到了，宿舍就在厂里。周" + weekday + "下午12点-12点半能到广州某有限公司（番禺区北路28号、36号）看车间吗？"
      + (variant === "other question" ? "这个工资可以接受吗？" : "到了厂门口发个信息给我，带好身份证。");
    app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_time',?) WHERE id=?")
      .run("周" + weekday + " 下午12点-12点半准时到", positionId);
    const draftDate = variant === "wrong day" ? new Date(Date.now() + 86400000).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" }) : date;
    app.db.prepare("INSERT INTO agent_archive(session_key,position_id,interview_date,interview_time,name,phone) VALUES (?,?,?,?,?,?)")
      .run(fixture.contact, positionId, draftDate, variant === "conflict" ? "14:30" : "12:30", "张小明", "13800138000");
    app.db.prepare("INSERT INTO agent_session(session_key,position_id,context_json) VALUES (?,?,?)")
      .run(fixture.contact, positionId, JSON.stringify([{ role: "agent", reply: { messages: [{ type: "text", content: prompt }] } }]));
    observeRecruitmentText(fixture, prompt);
    mockAgentReply({ skip: true });
    const result = (await fixture.chat({ ordered_reply: true, durable_appointment_delivery: true })).json();
    expect(result.archive.interview_confirmed).toBe(variant === "matched");
    if (variant === "matched") {
      expect(result.archive).toMatchObject({ interview_date: date, interview_time: "12:00" });
      expect(result.reply.skip).toBe(false);
      expect(JSON.stringify(result.reply.messages)).not.toContain("发一下你的姓名");
    }
  });

  it.each([
    ["same schedule", "", "", true],
    ["same schedule followed by a map", "", "map", true],
    ["map across another question", "", "intervening", false],
    ["delayed unrelated map", "", "old", false],
    ["conflicting interval", "下午1点-1点半", "", false],
    ["conflicting day", "", "other", false],
    ["another question", "", "question", false],
  ] as const)("重复说明每周场次后，单字同意只追问缺失的资料 %s", async (_, range, change, collect) => {
    const fixture = recontactFixture("行");
    const date = new Date(Date.now() + 2 * 86400000).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
    const day = new Date(date).getUTCDay();
    const weekday = "日一二三四五六"[day];
    const stated = change === "other" ? "日一二三四五六"[(day + 1) % 7] : weekday;
    const interval = "下午12点-12点半";
    const prompt = "对，面试时间是每周" + stated + (range || interval) + "准时到，地点在某工厂正大门（北路28号,36号）。"
      + "你周" + weekday + interval + "能到厂里看车间吗？" + (change === "question" ? "你想住宿吗？" : "");
    app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_time',?) WHERE id=?")
      .run("周" + weekday + " " + interval + "准时到", positionId);
    app.db.prepare("INSERT INTO agent_archive(session_key,position_id,interview_date,interview_time) VALUES (?,?,?,'12:00')")
      .run(fixture.contact, positionId, date);
    app.db.prepare("INSERT INTO agent_session(session_key,position_id,context_json) VALUES (?,?,?)")
      .run(fixture.contact, positionId, JSON.stringify([{ role: "agent", reply: { messages: [{ type: "text", content: prompt }] } }]));
    observeRecruitmentText(fixture, prompt, change === "intervening" ? "453" : "454");
    if (change === "intervening") observeRecruitmentText(fixture, "你想住宿吗？", "454");
    if (["map", "intervening", "old"].includes(change)) {
      new DeviceBridgeStore(app.db).observeOutbound(fixture.code, fixture.contact + ":455", fixture.contact,
        "[位置]", "测试候选人", new Date(Date.now() - (change === "old" ? 1000 : 56000)).toISOString());
    }
    mockAgentReply({ skip: true });
    const result = (await fixture.chat({ ordered_reply: true, durable_appointment_delivery: true })).json();
    expect(JSON.stringify(result.reply.messages).includes("姓名和手机号")).toBe(collect);
    expect(result.archive.interview_confirmed).toBe(collect);
    if (collect) expect(result.archive).toMatchObject({ interview_date: date, interview_time: "12:00" });
    expect(result.location_card).toBeUndefined();
  });

  it.each(["ready", "declined", "changed", "newer", "edited"])("定位卡后确认、复聊后分开发资料只恢复一次待定场次 %s", change => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-18T12:00:00+08:00"));
    const fixture = recontactFixture(change === "declined" ? "去不了" : "行");
    const { code, contact, recordInbound } = fixture;
    app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_time',?) WHERE id=?")
      .run(change === "changed" ? "周二 下午12点-12点半准时到" : "周一 下午12点-12点半准时到", positionId);
    app.db.prepare("INSERT INTO agent_archive(session_key,position_id,name,phone,interview_date,interview_time) VALUES (?,?,'张小明','13800138000','2026-12-21','12:00')")
      .run(contact, positionId);
    observeRecruitmentText(fixture, "周一下午12点-12点半能到厂里看车间吗？", "454");
    observeRecruitmentText(fixture, "[位置]", "455");
    const bridge = new DeviceBridgeStore(app.db);
    const append = (id: string, text: string) => {
      vi.advanceTimersByTime(1000);
      bridge.observeOutbound(code, contact + ":" + id, contact, text, "测试候选人", new Date().toISOString());
    };
    append("457", "我再确认一下面试场次，方便的话请告诉我你能到厂的日期和时间。");
    append("458", "麻烦发一下你的姓名和手机号，我帮你登记面试。");
    vi.advanceTimersByTime(1000);
    recordInbound("459", "张小明");
    recordInbound("460", "13800138000");
    app.db.prepare("UPDATE agent_messages SET wecom_inbound_id=CASE content WHEN '张小明' THEN '459' WHEN '13800138000' THEN '460' ELSE '456' END WHERE direction='inbound' AND device_code=?").run(code);
    append("461", "报名信息已收到，面试时间待安排。");
    if (change === "newer") recordInbound("462", "去不了");
    app.db.prepare(`INSERT INTO recontact_jobs(tenant_id,position_id,conversation_id,customer_id,device_code,account_id,contact_id,
        provider,mode_generation,source,stage,origin_key,baseline_inbound_id,due_at,created_at,revision)
      SELECT c.tenant_id,?,c.id,c.customer_id,c.device_code,c.account_id,c.external_conversation_id,
        'agent','','auto','interview_invite','auto:test',m.id,?,?,? FROM agent_conversations c JOIN agent_messages m USING(device_code,customer_id)
        WHERE m.content='13800138000'`).run(positionId, Date.now()+600000, Date.now(), change === "edited" ? 2 : 1);
    app.db.prepare("INSERT INTO recontact_steps(job_id,seq,kind,content,value,payload,delay_ms) SELECT id,1,'text','岗位介绍','岗位介绍','岗位介绍',0 FROM recontact_jobs").run();
    for (let i = 0; i < 2; i++) queueDueRecontact(app.db, code, Date.now(), true, true);
    const questions = app.db.prepare("SELECT content FROM recontact_steps WHERE content LIKE '面试安排是%'").all();
    expect(questions).toEqual(change === "ready" ? [{ content: "面试安排是2026-12-21 12:00，你确定能来吗？" }] : []);
    expect(app.db.prepare("SELECT interview_confirmed,group_notified FROM agent_archive").get()).toMatchObject({ interview_confirmed: 0, group_notified: 0 });
  });

  function registrationWithDeliveredSchedule() {
    const fixture = recontactFixture("张小明，13800138000");
    const date = new Date(Date.now() + 2 * 86400000).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
    const day = "日一二三四五六"[new Date(date).getUTCDay()];
    const dateText = Number(date.slice(5,7)) + "月" + Number(date.slice(-2)) + "日";
    app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_time',?) WHERE id=?")
      .run("周" + day + " 下午12点-12点半准时到", positionId);
    app.db.prepare("INSERT INTO agent_archive(session_key,position_id,interview_date,interview_time) VALUES (?,?,?,'12:00')")
      .run(fixture.contact, positionId, date);
    observeRecruitmentText(fixture, "面试是统一安排的，每周" + day + "下午12点-12点半准时到厂里看车间，也就是"
      + dateText + "（周" + day + "）中午12点到12点半，到工厂正大门。您这边方便发一下名字和手机号码吗？我先帮您预留名额。");
    return { fixture, date };
  }

  it("资料齐全后核对原私聊已发的场次，只追问能否到场", async () => {
    const { fixture, date } = registrationWithDeliveredSchedule();
    mockAgentReply({ skip: true });
    const result = (await fixture.chat({ ordered_reply: true, durable_appointment_delivery: true })).json();
    expect(result.archive).toMatchObject({ name: "张小明", phone: "13800138000", interview_confirmed: false });
    expect(result.reply.messages).toEqual([{ type: "text", content: "报名信息已收到。面试安排是" + date + " 12:00，你确定能来吗？" }]);
    expect(result.location_card).toBeUndefined();
  });

  it.each(["ready", "late-inbound", "newer", "cancelled", "changed", "paused"])("仅补一次已核实场次的历史确认问题 %s", async change => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-16T12:00:00+08:00"));
    const { fixture, date } = registrationWithDeliveredSchedule();
    app.db.prepare("UPDATE agent_archive SET name='张小明',phone='13800138000' WHERE session_key=?").run(fixture.contact);
    app.db.prepare("UPDATE agent_messages SET wecom_inbound_id='456' WHERE device_code=? AND direction='inbound'").run(fixture.code);
    new DeviceBridgeStore(app.db).observeOutbound(fixture.code, fixture.contact + ":457", fixture.contact,
      "报名信息已收到，面试时间待安排。", "测试候选人", new Date().toISOString());
    if (change === "newer") fixture.recordInbound("458", "我不去了");
    if (change === "cancelled") app.db.prepare("UPDATE agent_archive SET interview_date=''").run();
    if (change === "changed") app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_time','每天9点')").run();
    queueDueRecontact(app.db, fixture.code, Date.now(), true, true);
    if (change === "paused") app.db.prepare("INSERT INTO agent_account_controls(device_code,paused,updated_at) VALUES (?,1,?)")
      .run(fixture.code, Date.now());
    queueDueRecontact(app.db, fixture.code, Date.now());
    const steps = app.db.prepare("SELECT content FROM recontact_steps").all();
    const prompt = "面试安排是" + date + " 12:00，你确定能来吗？";
    expect(steps).toEqual(["ready","late-inbound","paused"].includes(change) ? [{ content: prompt }] : []);
    expect(app.db.prepare("SELECT interview_confirmed,group_notified FROM agent_archive").get())
      .toMatchObject({ interview_confirmed: 0, group_notified: 0 });
    const bridge = new DeviceBridgeStore(app.db);
    const command = bridge.claim(fixture.code, "", true);
    if (change !== "ready" && change !== "late-inbound") {
      expect(command).toBeNull();
      return;
    }
    expect(command).toMatchObject({ contact_id: fixture.contact, content: prompt });
    bridge.receipt(fixture.code, command!.id, command!.lease_token, "succeeded", fixture.contact + ":458");
    bridge.observeOutbound(fixture.code, fixture.contact + ":458", fixture.contact, prompt, "测试候选人", new Date().toISOString());
    const point = { name: "工厂正门", address: "测试集合点", lng: 113.3, lat: 23.1 };
    app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_points',json(?)) WHERE id=?")
      .run(JSON.stringify([point]), positionId);
    bridge.saveGroups(fixture.code, [{ conv_id: "R:registration", name: "预约报名群" }], "account");
    app.db.prepare("UPDATE agent_devices SET data_json=json_set(data_json,'$.group_chat','R:registration') WHERE json_extract(data_json,'$.device_code')=?")
      .run(fixture.code);
    const answer = change === "late-inbound" ? "可以" : "好";
    const turn = { text: answer, turn_id: "459", ordered_reply: true, durable_appointment_delivery: true };
    const model = mockAgentReply({ skip: true });
    if (change === "late-inbound") {
      expect((await fixture.chat(turn)).json()).toMatchObject({
        ok: false, code: "reply_mode_pending", error: "appointment_inbound_pending",
      });
      expect(model).not.toHaveBeenCalled();
      expect(app.db.prepare("SELECT interview_confirmed FROM agent_archive").get()?.interview_confirmed).toBe(0);
    }
    fixture.recordInbound("459", answer);
    app.db.prepare("UPDATE agent_messages SET created_at=? WHERE device_code=? AND direction='inbound' AND content=?")
      .run(new Date().toISOString(), fixture.code, answer);
    const accepted = await fixture.chat(turn);
    expect(accepted.json().archive.interview_confirmed).toBe(true);
    expect(accepted.json()).toMatchObject({ appointment_confirmation: true, location_card: point });
    expect(app.db.prepare("SELECT contact_id,status FROM bridge_commands WHERE idempotency_key=?")
      .get("group-notify:" + fixture.contact)).toMatchObject({ contact_id: "R:registration", status: "queued" });
  });

  it.each(["missing", "no-card", "changed", "in-group", "newer", "paused"])("私聊确认后自动查漏补群 %s", async change => {
    const fixture = recontactFixture("要下周一才招聘吗？");
    const { code, contact } = fixture;
    const date = new Date(Date.now() + 86400000).toLocaleDateString("sv-SE", {timeZone:"Asia/Shanghai"});
    const point = { name: "工厂正门", address: "测试集合点", lng: 113.3, lat: 23.1 };
    app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_time','每天12:00-12:30','$.interview_points',json(?)) WHERE id=?")
      .run(JSON.stringify([point]), positionId);
    app.db.prepare("INSERT INTO agent_archive(session_key,position_id,name,phone,interview_date,interview_time) VALUES (?,?,?,?,?,?)")
      .run(contact, positionId, "张小明", "13800138000", date, "12:30");
    const bridge = new DeviceBridgeStore(app.db);
    mockAgentReply({messages:[{type:"text",content:"把名字和手机号发我一下。"}]});
    const prompt = (await fixture.chat()).json().reply.messages[0].content;
    observeRecruitmentText(fixture, prompt, "457");
    fixture.recordInbound("458", "好");
    app.db.prepare("UPDATE agent_messages SET wecom_inbound_id='458',created_at=? WHERE content='好'")
      .run(new Date().toISOString());
    mockAgentReply({ skip: true });
    const result = (await fixture.chat({ text:"好", turn_id:"458", ordered_reply:true, durable_appointment_delivery:true })).json();
    expect(result.appointment_confirmation).toBe(true);
    const stamp = Date.now();
    bridge.observeOutbound(code, contact+":459", contact, result.reply.messages[0].content, "测试候选人", new Date(stamp).toISOString());
    if (change !== "no-card") bridge.observeOutbound(code, contact+":460", contact, "[位置]", "测试候选人", new Date(stamp+1).toISOString());
    app.db.prepare("UPDATE agent_execution_trace SET delivery_status='sent',delivery_message_id=? WHERE trace_id=?")
      .run(contact+":460", result.trace_id);
    const group = "R:registration";
    bridge.saveGroups(code, [{ conv_id:group, name:"预约报名群" }], "account");
    app.db.prepare("UPDATE agent_devices SET data_json=json_set(data_json,'$.group_chat',?) WHERE json_extract(data_json,'$.device_code')=?")
      .run(group, code);
    if (change === "in-group") bridge.observeOutbound(code, group+":462", group, "张小明 13800138000", "预约报名群", new Date(stamp+2).toISOString());
    if (change === "newer") fixture.recordInbound("463", "取消面试");
    if (change === "changed") app.db.prepare("UPDATE agent_archive SET interview_time='13:00'").run();
    if (change === "paused") app.db.prepare("UPDATE agent_conversations SET takeover=1").run();
    const claimed = bridge.claim(code);
    if (change === "missing") {
      expect(claimed).toMatchObject({ contact_id:group, idempotency_key:"group-notify:"+contact });
      expect(claimed?.content).toContain("张小明 13800138000");
    } else expect(claimed).toBeNull();
    expect(new DeviceBridgeStore(app.db).claim(code)).toBeNull();
  });

  it.each(["unique", "duplicate", "different-group", "old", "changed", "no-time", "wrong-account"])(
    "群回执晚到时只用原账号在绑定群内唯一的真实出站核销 %s", change => {
      const { fixture, date } = registrationWithDeliveredSchedule();
      const { code, contact } = fixture;
      let now = Date.now();
      const bridge = new DeviceBridgeStore(app.db, () => now);
      const group = "R:registration";
      bridge.saveGroups(code, [{ conv_id: group, name: "预约报名群" }], "account");
      app.db.prepare("UPDATE agent_devices SET data_json=json_set(data_json,'$.group_chat',?) WHERE json_extract(data_json,'$.device_code')=?")
        .run(group, code);
      app.db.prepare("UPDATE agent_archive SET interview_confirmed=1,name='张小明',phone='13800138000' WHERE session_key=?").run(contact);
      const content = buildArchiveNoticeLine(app.db, { name: "张小明", phone: "13800138000", positionId,
        interviewDate: date, interviewTime: "12:00", interviewAddress: "" });
      const customerId = bridge.contact(code, group, "预约报名群");
      const cmd = bridge.enqueue({deviceCode:code, customerId, content, idempotencyKey:"group-notify:" + contact});
      const claimed = bridge.claim(code)!;
      expect(claimed.id).toBe(cmd.id);
      now += 12000;
      bridge.receipt(code, cmd.id, claimed.lease_token, "unknown");
      const target = change === "different-group" ? "R:other" : group;
      const stamp = new Date(now - (change === "old" ? 30000 : 700)).toISOString();
      bridge.observeOutbound(code, target + ":461", target, content, "预约报名群", change === "no-time" ? undefined : stamp);
      if (change === "duplicate") bridge.observeOutbound(code, target + ":462", target, content, "预约报名群", stamp);
      if (change === "changed") app.db.prepare("UPDATE agent_archive SET interview_time='13:00'").run();
      if (change === "wrong-account") app.db.prepare("UPDATE agent_conversations SET account_id='different' WHERE external_conversation_id=?").run(contact);
      const restarted = new DeviceBridgeStore(app.db, () => now);
      expect(restarted.claim(code)).toBeNull();
      expect(restarted.claim(code)).toBeNull();
      expect(restarted.command(cmd.id)).toMatchObject(change === "unique"
        ? { status: "succeeded", message_id: group + ":461" } : { status: "unknown" });
      expect(app.db.prepare("SELECT group_notified FROM agent_archive WHERE session_key=?").get(contact)?.group_notified)
        .toBe(Number(change === "unique"));
    });

  const factoryPoint = { name: "工厂正大门", address: "测试路28号", lat: 23.2, lng: 113.5 };
  const detailsRequest = "看下薪资，没问题的话，发给我“名字 手机号码”，可以约时间看车间。";
  function scheduledRegistration(input: string, now = "2026-12-24T10:22:19+08:00") {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(now));
    const fixture = recontactFixture(input);
    app.db.prepare("UPDATE service_positions SET data_json=? WHERE id=?").run(JSON.stringify({
      interview_time: "周一 下午12点-12点半准时到", interview_days: ["周一"], interview_points: [factoryPoint],
      interview_extra_slots: [{ date: "2027-01-03", start: "12:00", end: "12:30", point: factoryPoint.name }],
    }), positionId);
    new DeviceBridgeStore(app.db).saveGroups(fixture.code, [{ name: "预约报名群", conv_id: "R:registration" }], "account");
    app.db.prepare("UPDATE agent_devices SET data_json=json_set(data_json,'$.group_chat','R:registration') WHERE json_extract(data_json,'$.device_code')=?")
      .run(fixture.code);
    return fixture;
  }

  it.each(["分开发", "填表"])("岗位报名表%s后按唯一可约场次直接登记，只生成一份带地址的群名单", async mode => {
    const form = "麻烦填一下报名信息，好了发给我哈~（姓名和电话填一下就行）\n名字：\n年龄：\n电话：\n面试入职日期：";
    const f = scheduledRegistration("我想报名", "2026-12-29T14:00:00+08:00");
    const factory = app.db.prepare("INSERT INTO factories(factory_name) VALUES ('测试集合点') RETURNING id").get()!;
    const point = { ...factoryPoint, name: "测试集合点" };
    app.db.prepare("UPDATE service_positions SET factory_id=?,position_name=?,data_json=? WHERE id=?").run(
      factory.id, "测试集合点 · 普工", JSON.stringify({
        interview_time: "周一至周六 上午10点40分准时到", interview_points: [point], base_sections: { registration_form: form },
      }), positionId);
    const bridge = new DeviceBridgeStore(app.db);
    const group = () => app.db.prepare("SELECT content FROM bridge_commands WHERE contact_id='R:registration'").all();
    let turn = 456;
    const answer = async (prompt: string, text: string) => {
      vi.advanceTimersByTime(5000);
      bridge.observeOutbound(f.code, f.contact + ":" + ++turn, f.contact, prompt, "测试候选人", new Date().toISOString());
      vi.advanceTimersByTime(5000);
      f.recordInbound(String(++turn), text);
      return (await f.chat({ text, turn_id: String(turn), ordered_reply: true, durable_appointment_delivery: true })).json();
    };
    const ask = (await f.chat()).json();
    expect(ask.reply.messages[0].content).toBe(form);
    let offer;
    if (mode === "分开发") {
      const partial = await answer(form, "陈小雨");
      expect(partial.reply.messages[0].content).toBe("麻烦发一下你的手机号，我帮你登记面试。");
      offer = await answer(partial.reply.messages[0].content, "13800138000");
    } else {
      offer = await answer(form, "名字：陈小雨\n年龄：\n电话：13800138000\n面试入职日期：");
    }
    expect(offer.archive).toMatchObject({ name: "陈小雨", phone: "13800138000", interview_confirmed: true });
    expect(offer.reply.messages[0].content).toContain("2026-12-30 10:40");
    expect(offer.reply.messages[0].content).not.toMatch(/能来|确定|待安排/);
    expect(offer).toMatchObject({ appointment_confirmation: true, location_card: point });
    await answer(offer.reply.messages[0].content, "好");
    expect(group()).toEqual([{ content: "【已约面试】陈小雨 13800138000 · 测试集合点 · 普工 · 12/30 10:40 · " + point.address }]);
  });

  it.each(["指定日期", "主动填表", "当天休息", "当天多场", "人工接管", "后来取消", "3号", "本周日", "32号"])("带日期报名表核对岗位日历和最新消息 %s", async change => {
    const requested = ["3号","本周日","32号"].includes(change) ? change : "后天";
    const input = "名字：陈小雨\n年龄：23\n电话：13800138000\n面试入职日期：" + requested;
    const f = scheduledRegistration(input, "2026-12-29T14:00:00+08:00");
    app.db.prepare("UPDATE service_positions SET data_json=? WHERE id=?").run(JSON.stringify({
      interview_time: "每天10:40", interview_points: [factoryPoint],
      interview_extra_slots: change === "当天多场"
        ? [{ date: "2026-12-31", start: "14:00", end: "14:30", point: factoryPoint.name }] : [],
    }), positionId);
    if (change !== "主动填表") observeRecruitmentText(f, detailsRequest);
    if (change === "当天休息") app.db.prepare("INSERT INTO service_position_holidays(position_id,holiday_date) VALUES (?,'2026-12-31')").run(positionId);
    if (change === "人工接管") app.db.prepare("UPDATE agent_conversations SET takeover=1 WHERE device_code=?").run(f.code);
    if (change === "后来取消") {
      f.recordInbound("457", "取消报名");
      app.db.prepare("UPDATE agent_messages SET wecom_inbound_id='457' WHERE content='取消报名'").run();
    }
    const args = { ordered_reply: true, durable_appointment_delivery: true };
    const result = (await f.chat(args)).json();
    const booked = ["指定日期","主动填表","3号","本周日"].includes(change);
    if (booked) {
      expect(result).toMatchObject({ appointment_confirmation: true, location_card: factoryPoint,
        archive: { interview_confirmed: true, interview_date: requested === "后天" ? "2026-12-31" : "2027-01-03", interview_time: "10:40" } });
      expect((await f.chat(args)).json().trace_id).toBe(result.trace_id);
    } else expect(result.appointment_confirmation).toBeUndefined();
    expect(app.db.prepare("SELECT 1 FROM bridge_commands WHERE contact_id='R:registration'").all()).toHaveLength(booked ? 1 : 0);
  });

  function namedMeetingPoint(change: string) {
    const fixture = scheduledRegistration("陈雨13800138000", "2026-12-29T18:03:49+08:00");
    const point = { ...factoryPoint, name: "广州夏园集合点" };
    app.db.prepare("UPDATE service_positions SET data_json=? WHERE id=?").run(JSON.stringify({
      interview_time: "周一至周六 上午10点40分准时到", interview_days: ["周一","周二","周三","周四","周五","周六"],
      interview_points: [point],
    }), positionId);
    app.db.prepare("INSERT INTO agent_archive(session_key,position_id,interview_date,interview_time) VALUES (?,?,'2026-12-30','10:40')")
      .run(fixture.contact, positionId);
    const place = change === "other" ? "其他园区集合点" : point.name;
    const time = change === "time" ? "10点50分" : "10点40分";
    const when = change === "conditional" ? "如果有空，" : change === "negative" ? "别在" : "";
    const end = change === "question" ? "？" : change === "multiple" ? "，也可以到别的集合点，" : "，";
    observeRecruitmentText(fixture, `好嘞～那${when}明天（12月30日）上午${time}到${place}面试${end}带上身份证和行李哈，面试当天凭行李安排床位。报名的话麻烦发我一下你的姓名和手机号，我帮你登记预约。`);
    if (change === "closed") app.db.prepare("INSERT INTO service_position_holidays(position_id,holiday_date) VALUES (?,'2026-12-30')").run(positionId);
    return { ...fixture, point };
  }

  it.each(["ready", "other", "time", "conditional", "closed", "negative", "question", "multiple"])("带全名的集合点面试邀约收到姓名电话时核对原场次 %s", async change => {
    const f = namedMeetingPoint(change);
    setRecontactDevice(app.db, f.code, false);
    const result = (await f.chat({ ordered_reply: true, durable_appointment_delivery: true })).json();
    const booked = change === "ready";
    expect(result.archive).toMatchObject({ name: "陈雨", phone: "13800138000", interview_confirmed: booked });
    if (booked) expect(result).toMatchObject({ appointment_confirmation: true, location_card: f.point });
    expect(app.db.prepare("SELECT 1 FROM bridge_commands WHERE contact_id='R:registration'").all()).toHaveLength(booked ? 1 : 0);
  });

  function pendingMeetingPoint(change: string) {
    const f = namedMeetingPoint(change);
    const bridge = new DeviceBridgeStore(app.db);
    app.db.prepare("UPDATE agent_archive SET name='陈雨',phone='13800138000' WHERE session_key=?").run(f.contact);
    app.db.prepare("UPDATE agent_messages SET wecom_inbound_id='456' WHERE device_code=? AND direction='inbound'").run(f.code);
    vi.advanceTimersByTime(1000);
    bridge.observeOutbound(f.code, f.contact + ":457", f.contact, "报名信息已收到，面试时间待安排。", "测试候选人", new Date().toISOString());
    if (change === "human") bridge.observeOutbound(f.code, f.contact + ":458", f.contact, "已经联系过了", "测试候选人", new Date().toISOString());
    return { f, bridge };
  }

  it.each(["ready", "other", "closed", "human", "disabled"])("资料齐全时历史复聊不再询问能否到场 %s", async change => {
    const { f } = pendingMeetingPoint(change);
    if (change === "disabled") setRecontactDevice(app.db, f.code, false);
    for (let i = 0; i < 2; i++) queueDueRecontact(app.db, f.code, Date.now(), true);
    const commands = app.db.prepare("SELECT contact_id,content FROM bridge_commands").all();
    expect(commands).toEqual([]);
    expect(app.db.prepare("SELECT interview_confirmed,group_notified FROM agent_archive").get()).toMatchObject({ interview_confirmed: 0, group_notified: 0 });
  });

  it.each([
    ["ready", "好", true], ["ready", "几点面试？", true], ["late", "好", true],
    ["other", "好", false], ["closed", "好", false], ["human", "好", false],
    ["newer", "好", false], ["ready", "明天去不了", false],
  ] as const)("关闭复聊时客户主动回来直接登记仍可约的原场次 %s %s", async (change, input, booked) => {
    const { f } = pendingMeetingPoint(change);
    setRecontactDevice(app.db, f.code, false);
    const respond = async (id: string, text: string) => {
      vi.advanceTimersByTime(1000);
      if (change !== "late" || id !== "459") f.recordInbound(id, text);
      if (change === "newer") f.recordInbound("460", "去不了");
      return (await f.chat({ text, turn_id: id, ordered_reply: true, durable_appointment_delivery: true })).json();
    };
    mockAgentReply({ skip: true });
    const reply = await respond("459", input);
    const prompt = "面试安排是2026-12-30 10:40，你确定能来吗？";
    expect(reply.archive.interview_confirmed).toBe(booked);
    expect(app.db.prepare("SELECT 1 FROM bridge_commands").all()).toHaveLength(booked ? 1 : 0);
    if (!booked) {
      expect(reply.reply.messages).not.toContainEqual({ type: "text", content: prompt });
      return;
    }
    expect(reply).toMatchObject({ appointment_confirmation: true, location_card: f.point });
    expect(reply.reply.messages[0].content).toContain("2026-12-30 10:40");
    expect(reply.reply.messages[0].content).not.toMatch(/能来|确定|待安排/);
    expect(app.db.prepare("SELECT content FROM bridge_commands").get()?.content).toContain(f.point.address);
    expect(app.db.prepare("SELECT 1 FROM bridge_commands WHERE contact_id='R:registration'").all()).toHaveLength(1);
  });

  function saturdayBooking(input: string) {
    const fixture = scheduledRegistration(input, "2026-12-26T10:30:00+08:00");
    const slots = ["2026-12-26", "2026-12-27", "2027-01-03"].map(date =>
      ({ date, start: "12:00", end: "12:30", point: factoryPoint.name }));
    app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_extra_slots',json(?)) WHERE id=?")
      .run(JSON.stringify(slots), positionId);
    const bridge = new DeviceBridgeStore(app.db);
    mockAgentReply({ skip: true });
    const delivered = (text: string, id: number) => {
      vi.advanceTimersByTime(2000);
      bridge.observeOutbound(fixture.code, fixture.contact + ":" + id, fixture.contact, text, "测试候选人", new Date().toISOString());
    };
    const answer = async (text: string, id: number) => {
      vi.advanceTimersByTime(2000);
      fixture.recordInbound(String(id), text);
      return (await fixture.chat({ text, turn_id: String(id), ordered_reply: true, durable_appointment_delivery: true })).json();
    };
    const group = () => app.db.prepare("SELECT content FROM bridge_commands WHERE contact_id='R:registration'").all();
    return { ...fixture, delivered, answer, group };
  }

  it.each([
    ["明天吧，我现在没在广州", "2026-12-27"],
    ["可以1.3", "2027-01-03"],
    ["周一", "2026-12-28"],
    ["今天来不到，要明天\n周日", "2026-12-27"],
  ])("保留来信选定的临时面试 %s，资料齐后只通知一次", async (selection, date) => {
    const f = saturdayBooking("哪天有面试？");
    const options = selection.startsWith("今天")
      ? "有这些临时面试场次：2026-12-26 12:00–12:30（工厂正大门，仅当天）、2026-12-27 12:00–12:30（工厂正大门，仅当天）。你想约哪一场？"
      : "12月30日这边没有面试场次哦。最近能约的：2026-12-27（周日）12:00–12:30、2026-12-28（周一）12:00–12:30，地点都在工厂正大门；再往后是2027-01-03 12:00–12:30。你看哪天方便过来看车间？";
    mockAgentReply({ messages: [{ type: "text", content: options }] });
    const offer = (await f.chat()).json().reply.messages[0].content;
    f.delivered(offer, 457);
    const choice = await f.answer(selection, 458);
    expect(choice.archive).toMatchObject({ interview_date: date, interview_confirmed: true });
    expect(choice.reply.messages[0].content).toMatch(/姓名和手机号/);
    expect(choice.reply.messages[0].content).not.toMatch(/能来吗|能来面试吗/);
    f.delivered(choice.reply.messages[0].content, 459);
    const booked = await f.answer("张小明\n13800138000", 460);
    expect(booked).toMatchObject({ archive: { interview_confirmed: true, interview_date: date },
      appointment_confirmation: true, location_card: factoryPoint });
    f.delivered(booked.reply.messages[0].content, 461);
    f.delivered("[位置]", 462);
    mockAgentReply({ messages: [{ type: "text", content: "面试安排是2026-12-26 12:00，你确定能来吗？" }] });
    const again = await f.answer("好的👌🏻", 463);
    expect(again.archive).toMatchObject({ interview_confirmed: true, interview_date: date });
    expect(again.reply.messages).toEqual([]);
    expect(again.location_card).toBeUndefined();
    expect(f.group()).toHaveLength(1);
  });

  async function requestedContact(deliver = true) {
    const f = saturdayBooking("明天能面试吗？");
    const offer = (await f.chat()).json().reply.messages[0].content;
    expect(offer).toContain("2026-12-27");
    expect(offer).toContain("姓名和手机号");
    if (deliver) f.delivered(offer, 457);
    return f;
  }

  it.each(["张小明13800138000", "张小明\n13800138000"])("实发单场邀约后提交 %j 即报名，通知发卡和名单仅一次", async input => {
    const f = await requestedContact();
    const model = mockAgentReply({ skip: true });
    const booked = await f.answer(input, 458);
    expect(booked).toMatchObject({ appointment_confirmation: true, location_card: factoryPoint,
      archive: { interview_confirmed: true, interview_date: "2026-12-27", interview_time: "12:00",
        name: "张小明", phone: "13800138000" } });
    const notice = booked.reply.messages[0].content;
    expect(notice).toContain("2026-12-27");
    expect(notice).not.toMatch(/能来|能到|方便过来/);
    expect(model).not.toHaveBeenCalled();
    const retry = await f.chat({ text: input, turn_id: "458", ordered_reply: true, durable_appointment_delivery: true });
    expect(retry.json().trace_id).toBe(booked.trace_id);
    f.delivered(notice, 459);
    f.delivered("[位置]", 460);
    mockAgentReply({ messages: [{ type: "text", content: "离职时结清工资。面试安排是 2026-12-26 12:00。你能来面试吗？" }] });
    const answer = await f.answer("确定这个工资离职结清吗", 461);
    expect(answer.reply.messages).toEqual([{ type: "text", content: "离职时结清工资。" }]);
    expect(answer.archive).toMatchObject({ interview_confirmed: true, interview_date: "2026-12-27" });
    expect(answer.location_card).toBeUndefined();
    expect(f.group()).toEqual([{ content: expect.stringContaining("张小明 13800138000") }]);
  });

  it.each([
    ["张小明", "手机号", "13800138000"],
    ["13800138000", "姓名", "张小明"],
  ])("实发单场邀约后先交 %s 只问缺项，补齐即发卡转群", async (first, field, last) => {
    const f = await requestedContact();
    const partial = await f.answer(first, 458);
    expect(partial.reply.messages[0].content).toBe("麻烦发一下你的" + field + "，我帮你登记面试。");
    expect(partial.location_card).toBeUndefined();
    expect(f.group()).toHaveLength(0);
    f.delivered(partial.reply.messages[0].content, 459);
    const booked = await f.answer(last, 460);
    expect(booked).toMatchObject({ appointment_confirmation: true, location_card: factoryPoint,
      archive: { interview_confirmed: true, interview_date: "2026-12-27" } });
    expect(f.group()).toHaveLength(1);
  });

  it("实发单场邀约直接索取资料，核对草稿和到厂时间后不再追问", async () => {
    const f = saturdayBooking("怎么报名？");
    await f.chat();
    app.db.prepare("UPDATE agent_archive SET interview_date='2026-12-27',interview_time='12:00' WHERE session_key=?")
      .run(f.contact);
    f.delivered("面试安排是2026-12-27 12:00到厂面试，地点是工厂正大门。请发一下姓名和手机号。", 457);
    const booked = await f.answer("张小明13800138000", 458);
    expect(booked).toMatchObject({ appointment_confirmation: true, location_card: factoryPoint,
      archive: { interview_confirmed: true, interview_date: "2026-12-27" } });
    expect(f.group()).toHaveLength(1);
  });

  it.each(["未出站", "加场撤销", "不能来", "再考虑", "替朋友问"])("实发单场邀约及报名意愿必须同时成立 %s", async scenario => {
    const f = await requestedContact(scenario !== "未出站");
    if (scenario === "加场撤销") {
      app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_extra_slots',json('[]')) WHERE id=?")
        .run(positionId);
    }
    const suffix = ["未出站", "加场撤销"].includes(scenario) ? "" : "\n" + scenario;
    const reply = await f.answer("张小明13800138000" + suffix, 458);
    expect(reply.archive.interview_confirmed).toBe(false);
    expect(reply.location_card).toBeUndefined();
    expect(f.group()).toHaveLength(0);
  });

  it("实发单场邀约后不能把新号码和旧档案的姓名拼成一次报名", async () => {
    const f = await requestedContact();
    app.db.prepare("UPDATE agent_archive SET name='李四' WHERE session_key=?").run(f.contact);
    const result = await f.answer("13800138000", 458);
    expect(result.archive.interview_confirmed).toBe(false);
    expect(result.location_card).toBeUndefined();
    expect(f.group()).toHaveLength(0);
  });

  it("报名期间问工资保留答复，不能用模型顺带提到的场次覆盖邀约", async () => {
    const f = await requestedContact();
    mockAgentReply({ messages: [{ type: "text", content: "离职时结清工资。面试安排是 2026-12-26 12:00。你能来面试吗？" }] });
    const result = await f.answer("确定这个工资离职结清吗", 458);
    expect(result.reply.messages).toEqual([{ type: "text", content: "离职时结清工资。" }]);
    expect(result.archive).toMatchObject({ interview_confirmed: false, interview_date: "2026-12-27" });
    expect(f.group()).toHaveLength(0);
  });

  it("开场复聊回执衔接报名，答可以后收集资料和发卡转群", async () => {
    const f = saturdayBooking("想了解岗位");
    vi.advanceTimersByTime(5000);
    const { code, contact } = f;
    const now = Date.now();
    const bridge = new DeviceBridgeStore(app.db);
    app.db.prepare("UPDATE agent_messages SET wecom_inbound_id='456',created_at=? WHERE device_code=? AND direction='inbound'")
      .run(new Date(now - 3000).toISOString(), code);
    app.db.prepare(`INSERT INTO position_opening(position_id,seq,kind,content,status) VALUES
      (?,1,'text','岗位介绍','enabled'),(?,2,'location',?,'enabled')`).run(positionId, positionId, JSON.stringify(factoryPoint));
    const {version} = openingRecontactConfig(app.db, positionId);
    app.db.prepare(`INSERT INTO recontact_opening_rules
      (position_id,device_code,account_id,opening_version,enabled_at,wait_minutes,message)
      VALUES (?,?,'account',?,?,30,'找到工作了吗？你{最近面试时间}有没有时间过来厂里面找我面试、看车间？')`).run(positionId, code, version, now-5000);
    noteOpeningRecontact(app.db, code, positionId, "account", "", version, [{
      session_key: contact, inbound_id: "456", card_seq: 2, started_at: now-2000, delivered_at: now-1000, card_id: "458",
    }], now);
    queueDueRecontact(app.db, code, now);
    vi.advanceTimersByTime(30 * 60000);
    bridge.heartbeat(code, "online", "account");
    const command = bridge.claim(code, "", true)!;
    expect(command?.content).toContain("12月26号中午12点");
    bridge.receipt(code, command.id, command.lease_token, "succeeded", contact + ":459");
    f.delivered(command.content, 459);
    const choice = await f.answer("可以", 460);
    expect(choice.archive).toMatchObject({ interview_date: "2026-12-26", interview_confirmed: true });
    expect(choice.reply.messages[0].content).toContain("姓名和手机号");
    f.delivered(choice.reply.messages[0].content, 461);
    const booked = await f.answer("张三13800138000", 462);
    expect(booked).toMatchObject({ appointment_confirmation: true, location_card: factoryPoint });
    expect(f.group()).toHaveLength(1);
  });

  it.each(["未发出", "时段不符", "同日两场", "拒绝", "疑问", "改口"])("选择面试日期需核对原邀约和意愿 %s", async scenario => {
    const f = saturdayBooking("哪天有面试？");
    const time = scenario === "时段不符" ? "15:00" : scenario === "同日两场" ? "12:00、12:30" : "12:00";
    mockAgentReply({ messages: [{ type: "text", content: `面试可约2026-12-27 ${time}、2027-01-03 12:00，你看哪天方便？` }] });
    const offer = (await f.chat()).json().reply.messages[0].content;
    if (scenario !== "未发出") f.delivered(offer, 457);
    if (scenario === "改口") f.delivered("明天场次已取消。", 458);
    mockAgentReply({ skip: true });
    const choice = await f.answer(scenario === "拒绝" ? "明天不来" : scenario === "疑问" ? "明天吗？" : "明天吧", 459);
    expect(choice.archive.interview_confirmed).toBe(false);
    expect(f.group()).toHaveLength(0);
  });

  it.each(["能到", "确定啊", "能", "嗯"])("单一临时场次短邀约后接受 %s，随通知发卡并转群", async answer => {
    const f = saturdayBooking("张小明13800138000");
    const prompt = "面试安排是2026-12-27 12:00，你确定能来吗？";
    mockAgentReply({ capture: { name: "张小明", phone: "13800138000" }, messages: [{ type: "text", content: prompt }] });
    await f.chat();
    app.db.prepare("UPDATE agent_session SET context_json=? WHERE session_key=?")
      .run(JSON.stringify([{ role:"agent", reply:{ messages:[{ type:"text", content:prompt }] } }]), f.contact);
    f.delivered(prompt, 457);
    const result = await f.answer(answer, 458);
    expect(result).toMatchObject({ appointment_confirmation:true, location_card:factoryPoint,
      archive:{ interview_confirmed:true, interview_date:"2026-12-27" } });
    expect(f.group()).toHaveLength(1);
  });

  it("已确认的周日加场在咨询工作强度后保留，明确取消优先", async () => {
    const f = saturdayBooking("没有体力活岗位吧\n顶不住");
    app.db.prepare("INSERT INTO agent_archive(session_key,position_id,name,phone,interview_date,interview_time,interview_confirmed,group_notified) VALUES (?,?,'张三','13800138000','2026-12-27','12:00',1,1)")
      .run(f.contact, positionId);
    mockAgentReply({ messages:[{ type:"text", content:"主要做组装。面试安排是2026-12-27 12:00，你确定能来吗？" }],
      interview:{ date:"2026-12-27", time:"12:00", confirmed:true } });
    const reply = (await f.chat()).json();
    expect(reply.archive).toMatchObject({ interview_confirmed:true, interview_date:"2026-12-27" });
    expect(reply.reply.messages).toEqual([{ type:"text", content:"主要做组装。" }]);
    mockAgentReply({ messages:[{ type:"text", content:"有餐补。你确定能来吗？" }],
      interview:{ date:"2026-12-28", time:"12:00", confirmed:false } });
    const meal = await f.answer("有餐补吗", 457);
    expect(meal.archive).toMatchObject({ interview_confirmed:true, interview_date:"2026-12-27" });
    expect(meal.reply.messages).toEqual([{ type:"text", content:"有餐补。" }]);
    mockAgentReply({ messages:[{type:"text",content:"收到，这次面试先不安排。"}] });
    expect((await f.answer("我不去了", 458)).archive.interview_confirmed).toBe(false);
    expect(f.group()).toHaveLength(0);
  });

  it("只报明天，今天来不及，不应再列今天或回到今天", async () => {
    const f = saturdayBooking("你好，明天几点到？我好提前过去，今天来不及了");
    const reply = (await f.chat()).json();
    expect(reply.reply.messages[0].content).toContain("2026-12-27");
    expect(reply.reply.messages[0].content).not.toContain("2026-12-26");
    f.delivered(reply.reply.messages[0].content, 457);
    const choice = await f.answer("明天吧，我现在没在广州", 458);
    expect(choice.archive).toMatchObject({ interview_date: "2026-12-27", interview_confirmed: true });
    f.delivered(choice.reply.messages[0].content, 459);
    const confirmation = await f.answer("张三\n13800138000", 460);
    expect(confirmation).toMatchObject({ appointment_confirmation: true, location_card: factoryPoint });
    expect(f.group()).toHaveLength(1);
  });

  it("报名后一人明确说等下就过来，已发当场邀约直接走完整通知", async () => {
    const f = saturdayBooking("今天能面试吗？");
    const prompt = (await f.chat()).json().reply.messages[0].content;
    f.delivered(prompt, 457);
    const result = await f.answer("张三13800138000\n那我等下过来联系你。", 458);
    expect(result).toMatchObject({ appointment_confirmation:true, location_card:factoryPoint,
      archive:{ interview_confirmed:true, interview_date:"2026-12-26" } });
    expect(f.group()).toHaveLength(1);
  });

  it("实发单场邀约后两人提交资料即登记，无需再答能", async () => {
    const f = saturdayBooking("今天能面试吗？");
    const prompt = (await f.chat()).json().reply.messages[0].content;
    f.delivered(prompt, 457);
    const booked = await f.answer("张三13800138000\n李四13900139000", 458);
    expect(booked).toMatchObject({ appointment_confirmation:true, location_card:factoryPoint,
      archive:{ interview_confirmed:true, interview_date:"2026-12-26" } });
    expect(f.group()).toHaveLength(2);
    f.delivered(booked.reply.messages[0].content, 459);
    await f.answer("能", 460);
    expect(f.group()).toHaveLength(2);
  });


  it("两份完整报名后说等下过来，按当场发两条名单和一份通知定位", async () => {
    const f = saturdayBooking("今天能面试吗？");
    const offered = (await f.chat()).json().reply.messages[0].content;
    f.delivered(offered, 457);
    const result = await f.answer("张三13800138000\n李四13900139000\n那我等下过来联系你。", 458);
    expect(result).toMatchObject({ appointment_confirmation:true, location_card:factoryPoint,
      archive:{ interview_confirmed:true, interview_date:"2026-12-26" } });
    expect(f.group().map(row => row.content)).toEqual([expect.stringContaining("张三"),expect.stringContaining("李四")]);
    f.delivered(result.reply.messages[0].content, 459);
    f.delivered("[位置]", 460);
    const reply = await f.answer("就是今天噻\n等下就过来", 461);
    expect(reply.reply.messages).toEqual([]);
    expect(reply.archive.interview_confirmed).toBe(true);
    expect(f.group()).toHaveLength(2);
  });


  it("开场前的问候由已送达的开场承接，报名后先约最近场次，确认后发通知和卡片并转群一次", async () => {
    const fixture = scheduledRegistration("你好");
    const { code, contact } = fixture;
    const bridge = new DeviceBridgeStore(app.db);
    const model = mockAgentReply({ messages: [{ type: "text", content: "你好，这里是工厂招聘，包吃住。" }] });
    app.db.prepare("UPDATE agent_messages SET wecom_inbound_id='456' WHERE device_code=? AND direction='inbound'").run(code);
    vi.advanceTimersByTime(7000);
    bridge.observeOutbound(code, contact + ":457", contact, detailsRequest, "测试候选人", new Date().toISOString());
    app.db.prepare("INSERT INTO opening_log(session_key,device_code,position_id,seq,kind,status,created_at) VALUES (?,?,0,1,'text','sent',?)")
      .run(contact, code, new Date().toISOString());
    vi.advanceTimersByTime(6000);
    bridge.observeOutbound(code, contact + ":458", contact, "[位置]", "测试候选人", new Date().toISOString());
    const greeting = (await fixture.chat()).json();
    expect(greeting.reply).toMatchObject({ skip: true, messages: [] });
    vi.advanceTimersByTime(60_000);
    const text = "张小明 13800138000";
    fixture.recordInbound("459", text);
    const result = (await fixture.chat({ text, turn_id: "459" })).json();
    expect(result.archive).toMatchObject({ name: "张小明", phone: "13800138000", interview_date: "2026-12-28", interview_time: "12:00", interview_confirmed: false });
    const prompt = result.reply.messages[0].content;
    expect(prompt).toContain("2026-12-28");
    expect(prompt).toMatch(/能来面试吗/);
    expect(result.location_card).toBeUndefined();
    expect(model).not.toHaveBeenCalled();
    expect(app.db.prepare("SELECT COUNT(*) n FROM bridge_commands").get()?.n).toBe(0);
    vi.advanceTimersByTime(1000);
    bridge.observeOutbound(code, contact + ":460", contact, prompt, "测试候选人", new Date().toISOString());
    fixture.recordInbound("461", "好");
    const accepted = { text: "好", turn_id: "461", ordered_reply: true, durable_appointment_delivery: true };
    const response = (await fixture.chat(accepted)).json();
    expect(response).toMatchObject({ appointment_confirmation: true, location_card: factoryPoint, archive: { interview_confirmed: true } });
    expect((await fixture.chat(accepted)).json().trace_id).toBe(response.trace_id);
    expect(app.db.prepare("SELECT status FROM bridge_commands WHERE contact_id='R:registration'").all()).toEqual([{ status: "queued" }]);
  });

  it("常规休息日跳过后邀约临时场次，不能把报名当成确认", async () => {
    const fixture = scheduledRegistration("张小明 13800138000");
    observeRecruitmentText(fixture, detailsRequest);
    app.db.prepare("INSERT INTO service_position_holidays(position_id,holiday_date) VALUES (?,'2026-12-28')").run(positionId);
    const result = (await fixture.chat()).json();
    expect(result.archive).toMatchObject({ interview_date: "2027-01-03", interview_time: "12:00", interview_confirmed: false });
    expect(result.reply.messages[0].content).toContain("2027-01-03");
    expect(result.location_card).toBeUndefined();
  });

  it("报名邀约后新增休息日，客户确认时要重查场次", async () => {
    const fixture = scheduledRegistration("张小明 13800138000");
    observeRecruitmentText(fixture, detailsRequest);
    const offer = (await fixture.chat()).json().reply.messages[0].content;
    const bridge = new DeviceBridgeStore(app.db);
    bridge.observeOutbound(fixture.code, fixture.contact + ":457", fixture.contact, offer, "测试候选人", new Date().toISOString());
    app.db.prepare("INSERT INTO service_position_holidays(position_id,holiday_date) VALUES (?,'2026-12-28')").run(positionId);
    vi.advanceTimersByTime(5000);
    fixture.recordInbound("458", "好的");
    const result = (await fixture.chat({ text: "好的", turn_id: "458", ordered_reply: true, durable_appointment_delivery: true })).json();
    expect(result.archive.interview_confirmed).toBe(false);
    expect(result.reply.messages[0].content).toContain("2027-01-03");
    expect(result.location_card).toBeUndefined();
    expect(app.db.prepare("SELECT COUNT(*) n FROM bridge_commands").get()?.n).toBe(0);
  });

  it.each(["1月11日", "1月12日"])("跨句的常规场次与到厂问题日期须一致 %s", async date => {
    const fixture = scheduledRegistration("好的");
    const prompt = "好的，那按常规场次给你留名额：2027年1月11日（周一）中午12点-12点半，到工厂正大门（测试路28号），到了直接电话或发信息给我。带身份证，别穿拖鞋凉鞋短裤背心。\n\n" + date + "能到厂面试吗？";
    app.db.prepare("INSERT INTO agent_session(session_key,position_id,context_json) VALUES (?,?,?)")
      .run(fixture.contact, positionId, JSON.stringify([{ role: "agent", reply: { messages: [{ type: "text", content: prompt }] } }]));
    app.db.prepare("INSERT INTO agent_archive(session_key,position_id,name,phone,interview_date,interview_time) VALUES (?,?,'张小明','13800138000','2027-01-11','12:00')")
      .run(fixture.contact, positionId);
    observeRecruitmentText(fixture, prompt, "454");
    observeRecruitmentText(fixture, "[位置]");
    mockAgentReply({ skip: true });
    const result = (await fixture.chat({ ordered_reply: true, durable_appointment_delivery: true })).json();
    expect(result.archive.interview_confirmed).toBe(date === "1月11日");
    if (date === "1月11日") expect(result).toMatchObject({ appointment_confirmation: true, location_card: factoryPoint });
  });

  it.each(["ready", "human", "changed"])("无场次的待安排只补一次，发送前复核最新出站和排期 %s", async change => {
    const fixture = scheduledRegistration("张小明 13800138000");
    const { code, contact } = fixture;
    observeRecruitmentText(fixture, detailsRequest);
    app.db.prepare("INSERT INTO agent_archive(session_key,position_id,name,phone) VALUES (?,?,'张小明','13800138000')")
      .run(contact, positionId);
    app.db.prepare("UPDATE agent_messages SET wecom_inbound_id='456' WHERE device_code=? AND direction='inbound'").run(code);
    const bridge = new DeviceBridgeStore(app.db);
    vi.advanceTimersByTime(1000);
    bridge.observeOutbound(code, contact + ":457", contact, "报名信息已收到，面试时间待安排。", "测试候选人", new Date().toISOString());
    queueDueRecontact(app.db, code, Date.now(), true, true);
    if (change === "human") bridge.observeOutbound(code, contact + ":458", contact, "[引用]", "测试候选人", new Date().toISOString());
    if (change === "changed") app.db.prepare("INSERT INTO service_position_holidays(position_id,holiday_date) VALUES (?,'2026-12-28')").run(positionId);
    queueDueRecontact(app.db, code, Date.now());
    const command = bridge.claim(code, "", true);
    if (change !== "ready") return expect(command).toBeNull();
    expect(command).toMatchObject({ contact_id: contact, content: expect.stringContaining("2026-12-28") });
    expect(bridge.claim(code, "", true)).toBeNull();
    bridge.receipt(code, command!.id, command!.lease_token, "succeeded", contact + ":458");
    bridge.observeOutbound(code, contact + ":458", contact, command!.content, "测试候选人", new Date().toISOString());
    vi.advanceTimersByTime(2000);
    fixture.recordInbound("459", "好的");
    mockAgentReply({ skip: true });
    expect((await fixture.chat({ text: "好的", turn_id: "459", ordered_reply: true, durable_appointment_delivery: true })).json())
      .toMatchObject({ appointment_confirmation: true, location_card: factoryPoint, archive: { interview_confirmed: true } });
  });

  it.each(["duration","rest","shift","conflict","human","stale","takeover","unknown","changed","ended","newer","expired","no-faq","retry"])(
    "恢复长时间阻塞后仍未答复的岗位问题 %s", change => {
    const db = app.db;
    const question = change === "rest" ? "还是双休" : ["shift","conflict"].includes(change)
      ? "不能只上早班嘛" : change === "ended" ? "做不了，不去了" : "做到一月底，行不行。";
    const { code, contact, recordInbound } = scheduledRegistration(question, "2026-12-29T17:46:42+08:00");
    const bridge = new DeviceBridgeStore(db);
    const rest = "月休4天 上六休一 周六或者周日轮休";
    const short = "长期短期都可以，最少做满15天。";
    const shift = "两班倒岗位，先上白班适应，后续会倒班。";
    db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.hours_text',?) WHERE id=?")
      .run(rest + "\n" + (change === "conflict" ? "自由选择班次" : "两班倒"), positionId);
    const add = db.prepare("INSERT INTO kb_faq(question,answer,status,scope_level,scope_position_id) VALUES (?,?,'enabled','position',?)");
    if (change !== "no-faq") add.run("可以只做短期吗？", short, positionId);
    add.run("长白班还是两班倒？", shift, positionId);
    db.prepare("INSERT INTO agent_session(session_key,position_id) VALUES (?,?)").run(contact,positionId);
    db.prepare("UPDATE agent_messages SET wecom_inbound_id='456' WHERE device_code=? AND direction='inbound'").run(code);
    if (change === "takeover") db.prepare("UPDATE agent_conversations SET takeover=1 WHERE device_code=?").run(code);
    if (change === "changed") db.prepare("UPDATE agent_session SET position_id=123456 WHERE session_key=?").run(contact);
    vi.advanceTimersByTime(60_000);
    if (change === "newer") recordInbound("457", "不用了");
    if (change === "human") bridge.observeOutbound(code,contact+":457",contact,"已经答了","测试候选人",new Date().toISOString());
    vi.setSystemTime(new Date(change === "expired" ? "2027-01-02T11:15:00+08:00" : "2026-12-31T11:15:00+08:00"));
    bridge.heartbeat(code,"online","account");
    const now = Date.now() - (change === "stale" ? 180_000 : 0);
    const item = { conv_id:contact,message_id:"456",state:change === "unknown" ? "unknown" : "held",preview:question,
      error:change === "rest" ? "发送前无法核对企微当前会话，已保留待回复记录" : "消息已超过自动恢复时限，请人工核对" };
    db.prepare(`INSERT INTO client_reply_queue(device_code,account_id,epoch,sequence,observed_at,received_at,total,executable,items_json)
      VALUES (?,'account','run',1,?,?,1,0,?)`).run(code,now,now,JSON.stringify([item]));
    const claim = () => new DeviceBridgeStore(db).claim(code, "", true, false, false, false, true);
    const first = claim();
    if (!["shift","rest","duration","retry"].includes(change)) return expect(first).toBeNull();
    expect(first).toMatchObject({contact_id:contact,content:change === "rest" ? rest : change === "shift" ? shift : short,
      attachment:{kind:"text",account_id:"account"}});
    if (change === "retry") {
      bridge.receipt(code,first!.id,first!.lease_token,"failed","",false,"发送前无法核对企微当前会话，已保留待回复记录");
      vi.advanceTimersByTime(125000);
      db.prepare("UPDATE client_reply_queue SET observed_at=?,received_at=? WHERE device_code=?").run(Date.now(),Date.now(),code);
      bridge.heartbeat(code,"online","account");
      expect(claim()).toBeNull();
      const retry = () => bridge.claim(code,"",true,false,false,false,true,true);
      const next = retry();
      expect(next).toMatchObject({attachment:{recovery_anchor:{event:"456",last:"456",direction:"inbound"}}});
      bridge.receipt(code,next!.id,next!.lease_token,"failed","",false,"发送前无法核对企微当前会话，已保留待回复记录");
      vi.advanceTimersByTime(125000);
      db.prepare("UPDATE client_reply_queue SET observed_at=?,received_at=? WHERE device_code=?").run(Date.now(),Date.now(),code);
      expect(retry()).toBeNull();
      return;
    }
    bridge.receipt(code,first!.id,first!.lease_token,"succeeded",contact+":470");
    expect(claim()).toBeNull();
  });

  it.each(["normal", "questions", "weekday", "card", "split", "cancel", "takeover", "no-form", "no-receipt",
    "no-ack", "removed-slot", "after-queue", "unknown-card", "opening-card", "conditional", "unrelated-card", "retry-card",
    "wrong-day", "group", "ambiguous", "newer", "expired", "refuse", "same-day-past", "unrelated", "other-account"])(
    "原私聊已发面试时间后从真实报名恢复缺项 %s", change => {
    const form = change === "split" ? "张小明" : change === "no-form" ? "李小明 13800138001" : "张小明 13800138000";
    const { code, contact, recordInbound } = scheduledRegistration(form, "2026-12-29T17:46:42+08:00");
    const db = app.db;
    const bridge = new DeviceBridgeStore(db);
    const claim = () => new DeviceBridgeStore(db).claim(code, "", true, false, false, false, true);
    db.prepare("UPDATE agent_messages SET wecom_inbound_id='456' WHERE device_code=? AND direction='inbound'").run(code);
    db.prepare("INSERT INTO agent_archive(session_key,position_id,name,phone) VALUES (?,?,'张小明','13800138000')").run(contact,positionId);
    db.prepare("INSERT INTO position_opening(position_id,seq,kind,content,status) VALUES (?,99,'location',?,'enabled')")
      .run(positionId,JSON.stringify(factoryPoint));
    const send = (mid: string, content: string) => {
      vi.advanceTimersByTime(5000);
      bridge.observeOutbound(code, contact + ":" + mid, contact, content, "测试候选人", new Date().toISOString());
    };
    const receive = (mid: string, content: string) => {
      vi.advanceTimersByTime(6000);
      recordInbound(mid,content);
      db.prepare("UPDATE agent_messages SET wecom_inbound_id=? WHERE id=(SELECT max(id) FROM agent_messages)").run(mid);
    };
    const date = change === "wrong-day" ? "2号" : change === "weekday" ? "本周日" :
      change === "ambiguous" ? "3号或4号" : change === "same-day-past" ? "29号" : "3号";
    if (change === "split") receive("457","13800138000");
    if (change === "opening-card") bridge.observeOutbound(code, contact+":455", contact, "[位置]", "测试候选人", new Date(Date.now()-60000).toISOString());
    send(change === "split" ? "458" : "457", "面试时间" + date + "中午12点半带上身份证，不要穿短裤拖鞋，到厂门口给我发个信息");
    if (change === "no-receipt") db.prepare("DELETE FROM bridge_outbound WHERE device_code=?").run(code);
    if (change === "card") send("459","[位置]");
    if (change === "questions" || change === "conditional") {
      send("458","你可以先找找其他的，这两天要是3号没找到再过来厂里面也可以");
      receive("459","哦哦好的");
      if (change === "questions") send("460","我这边给你登记报名了");
      receive("461","要是有事方便请假的吗");
      send("462","[引用]");
      receive("463","还是双休");
    } else if (change !== "no-ack") receive("460",change === "refuse" ? "好的，不去了" : "好的");
    if (change === "unrelated-card") {
      vi.advanceTimersByTime(3600000);
      send("462","[位置]");
    }
    if (change === "takeover") db.prepare("UPDATE agent_conversations SET takeover=1 WHERE device_code=?").run(code);
    if (change === "other-account") db.prepare("UPDATE agent_conversations SET account_id='other' WHERE device_code=?").run(code);
    if (change === "cancel") receive("461","改天吧");
    if (change === "unrelated") send("461","这场临时取消，先不用来了");
    if (change === "group") bridge.observeOutbound(code,"R:registration:60","R:registration","张小明 13800138000","预约报名群",new Date().toISOString());
    vi.setSystemTime(new Date(change === "expired" ? "2027-01-03T13:01:10+08:00" : "2026-12-31T11:15:00+08:00"));
    bridge.heartbeat(code,"online","account");
    bridge.saveGroups(code,[{name:"预约报名群",conv_id:"R:registration"}],"account");
    if (change === "questions") {
      const rest = "月休4天 上六休一 周六或者周日轮休";
      db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.hours_text',?) WHERE id=?").run(rest,positionId);
      db.prepare("INSERT INTO agent_session(session_key,position_id) VALUES (?,?)").run(contact,positionId);
      const item = { conv_id:contact,message_id:"463",state:"held",preview:"还是双休",reply_preview:"月休4天",
        error:"发送前无法核对企微当前会话，已保留待回复记录" };
      db.prepare(`INSERT INTO client_reply_queue(device_code,account_id,epoch,sequence,observed_at,received_at,total,executable,items_json)
        VALUES (?,'account','run',1,?,?,1,0,?)`).run(code,Date.now(),Date.now(),JSON.stringify([item]));
      const answer = claim();
      expect(answer).toMatchObject({contact_id:contact,content:rest});
      bridge.receipt(code,answer!.id,answer!.lease_token,"succeeded",contact+":464");
      send("464",rest);
    }
    const first = claim();
    if (!["normal","questions","card","split","newer","weekday","no-ack","removed-slot","after-queue","unknown-card","opening-card","retry-card"].includes(change)) {
      expect(first).toBeNull();
      expect(db.prepare("SELECT count(*) n FROM bridge_commands WHERE device_code=?").get(code)?.n).toBe(0);
      return;
    }
    if (change !== "card") {
      expect(first).toMatchObject({contact_id:contact,attachment:{kind:"location", location:factoryPoint}});
      expect(claim()).toBeNull();
      if (change === "unknown-card") {
        bridge.receipt(code,first!.id,first!.lease_token,"unknown","");
        expect(claim()).toBeNull();
        expect(db.prepare("SELECT count(*) n FROM bridge_commands WHERE device_code=?").get(code)?.n).toBe(1);
        return;
      }
      let delivery = first!;
      if (change === "retry-card") {
        bridge.receipt(code,first!.id,first!.lease_token,"failed","",false,"发送前无法核对企微当前会话，已保留待回复记录");
        vi.advanceTimersByTime(125000);
        bridge.heartbeat(code,"online","account");
        expect(claim()).toBeNull();
        delivery = bridge.claim(code,"",true,false,false,false,true,true)!;
        expect(delivery).toMatchObject({attachment:{recovery_anchor:{event:"457",last:"460",direction:"outbound"}}});
      }
      bridge.receipt(code,delivery.id,delivery.lease_token,"succeeded",contact+":470");
      expect(claim()).toBeNull();
      send("470","[位置]");
    }
    if (change === "newer") receive("471","有事不去了");
    // The idle reconciliation pass queues the notice. A new lease is granted on the following poll.
    if (change !== "card") expect(claim()).toBeNull();
    if (change === "removed-slot") db.prepare("UPDATE service_positions SET data_json=json_remove(data_json,'$.interview_extra_slots') WHERE id=?").run(positionId);
    if (change === "after-queue") receive("471","有事不去了");
    const notice = claim();
    if (["newer","removed-slot","after-queue"].includes(change)) return expect(notice).toBeNull();
    expect(notice).toMatchObject({contact_id:"R:registration", content:expect.stringContaining("1/3 12:30")});
    expect(notice!.content).toContain("张小明 13800138000");
    bridge.receipt(code,notice!.id,notice!.lease_token,"succeeded","R:registration:480");
    expect(claim()).toBeNull();
    const expectedCommands = change === "card" ? 1 : ["questions","retry-card"].includes(change) ? 3 : 2;
    expect(db.prepare("SELECT count(*) n FROM bridge_commands WHERE device_code=?").get(code)?.n).toBe(expectedCommands);
    expect(db.prepare("SELECT * FROM agent_archive WHERE session_key=?").get(contact))
      .toMatchObject({interview_confirmed:1,group_notified:1,interview_date:"2027-01-03",interview_time:"12:30"});
  });

  it.each(["ready", "changed", "takeover", "no-proof", "newer", "holiday", "human", "unknown"])(
    "已跳过的常规场次确认只补缺失步骤，等真实私聊出站再转群 %s", change => {
    const { code, contact, recordInbound } = scheduledRegistration("好的");
    const bridge = new DeviceBridgeStore(app.db);
    const claim = () => new DeviceBridgeStore(app.db).claim(code, "", true, false, false, false, true);
    const prompt = "按常规场次给你留名额：2027年1月11日（周一）中午12点-12点半，到工厂正大门。带身份证。1月11日能到厂面试吗？";
    const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
    app.db.prepare("UPDATE agent_messages SET wecom_inbound_id='456' WHERE device_code=? AND direction='inbound'").run(code);
    app.db.prepare("INSERT INTO agent_archive(session_key,position_id,name,phone,interview_date,interview_time) VALUES (?,?,'张小明','13800138000','2027-01-11','12:00')")
      .run(contact, positionId);
    app.db.prepare("INSERT INTO position_opening(position_id,seq,kind,content,status) VALUES (?,99,'location',?,'enabled')")
      .run(positionId, JSON.stringify(factoryPoint));
    bridge.observeOutbound(code, contact + ":454", contact, prompt, "测试候选人", ago(20));
    bridge.observeOutbound(code, contact + ":455", contact, "[位置]", "测试候选人", ago(16));
    app.db.prepare(`INSERT INTO agent_execution_trace(trace_id,session_key,device_code,position_id,engine,status,request_text,reply_json,created_at,delivery_status,delivery_message_id)
      VALUES ('offer',?,?,?,'agent','succeeded','时间',?,?,'sent',?)`)
      .run(contact, code, positionId, JSON.stringify({ messages: [{ type: "text", content: prompt }], location_card: factoryPoint }), ago(24), contact + ":455");
    vi.advanceTimersByTime(35_000);
    if (change !== "no-proof") app.db.prepare(`INSERT INTO agent_execution_trace(trace_id,session_key,device_code,position_id,engine,status,request_text,reply_json,created_at)
      VALUES ('skip',?,?,?,'agent','succeeded','好的','{"skip":true,"messages":[]}',?)`).run(contact, code, positionId, ago(5));
    if (change === "takeover") app.db.prepare("UPDATE agent_conversations SET takeover=1 WHERE device_code=?").run(code);
    if (change === "changed") app.db.prepare("UPDATE agent_archive SET interview_date='2027-01-18' WHERE session_key=?").run(contact);
    if (change === "holiday") app.db.prepare("INSERT INTO service_position_holidays(position_id,holiday_date) VALUES (?,'2027-01-11')").run(positionId);
    if (change === "human") bridge.observeOutbound(code, contact + ":457", contact, "已登记", "测试候选人", ago(2));
    const text = claim();
    if (!["ready", "newer", "unknown"].includes(change)) return expect(text).toBeNull();
    expect(text).toMatchObject({ contact_id: contact, content: expect.stringContaining("2027-01-11 12:00"), attachment: { kind: "text" } });
    expect(claim()).toBeNull();
    if (change === "unknown") {
      bridge.receipt(code, text!.id, text!.lease_token, "unknown");
      return expect(claim()).toBeNull();
    }
    bridge.receipt(code, text!.id, text!.lease_token, "succeeded", contact + ":457");
    expect(claim()).toBeNull();
    bridge.observeOutbound(code, contact + ":457", contact, text!.content, "测试候选人", new Date().toISOString());
    if (change === "newer") recordInbound("458", "改天吧");
    const card = claim();
    if (change === "newer") return expect(card).toBeNull();
    expect(card).toMatchObject({ contact_id: contact, after_command_id: text!.id, attachment: { kind: "location", location: factoryPoint } });
    vi.advanceTimersByTime(5000);
    bridge.receipt(code, card!.id, card!.lease_token, "succeeded", contact + ":458");
    expect(claim()).toBeNull();
    bridge.observeOutbound(code, contact + ":458", contact, "[位置]", "测试候选人", new Date().toISOString());
    const group = claim() ?? claim();
    expect(group).toMatchObject({ contact_id: "R:registration", content: expect.stringContaining("张小明 13800138000") });
    bridge.receipt(code, group!.id, group!.lease_token, "succeeded", "R:registration:459");
    expect(claim()).toBeNull();
    expect(app.db.prepare("SELECT interview_confirmed,group_notified FROM agent_archive WHERE session_key=?").get(contact))
      .toMatchObject({ interview_confirmed: 1, group_notified: 1 });
    expect(app.db.prepare("SELECT count(*) n FROM bridge_commands WHERE device_code=?").get(code)?.n).toBe(3);
  });

  it("records separately submitted details without asking for a slot or promising an unbooked one", async () => {
    const fixture = recontactFixture("可以来面试");
    const model = mockAgentReply({ messages: [{ type: "text", content: "你哪天有空？" }] });
    const first = (await fixture.chat()).json();
    observeRecruitmentText(fixture, first.reply.messages[0].content, "457");
    fixture.recordInbound("458", "我叫张小明");
    const second = (await fixture.chat({ text: "我叫张小明", turn_id: "458" })).json();
    expect(second.reply.messages).toEqual([{ type: "text", content: "麻烦发一下你的手机号，我帮你登记面试。" }]);
    observeRecruitmentText(fixture, second.reply.messages[0].content, "459");
    fixture.recordInbound("460", "13800138000");
    expect((await fixture.chat({ text: "13800138000", turn_id: "460" })).json()).toMatchObject({
      reply: { messages: [{ type: "text", content: "报名信息已收到，面试时间待安排。" }] },
      archive: { name: "张小明", phone: "13800138000", interview_date: "", interview_time: "", interview_confirmed: false },
    });
    expect(model).not.toHaveBeenCalled();
  });

  it("keeps batched attendance and contact details pending when no real slot exists", async () => {
    const fixture = recontactFixture("好的，我可以来面试。\n我叫张小明\n13800138000");
    const model = mockAgentReply({ messages: [{ type: "text", content: "你哪天有空？" }] });
    const result = (await fixture.chat()).json();
    expect(result).toMatchObject({ reply: { messages: [{ type: "text", content: "报名信息已收到，面试时间待安排。" }] },
      archive: { name: "张小明", phone: "13800138000", interview_date: "", interview_time: "", interview_confirmed: false } });
    expect(result.location_card).toBeUndefined();
    expect(model).not.toHaveBeenCalled();
  });

  it.each(["可以来", "好的，可以"])("uses the delivered interview slot and asks only for details after %s", async (input) => {
    const fixture = recontactFixture(input);
    const date = new Date(Date.now() + 48 * 3600000).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
    const prompt = `面试安排是${date} 12:00，你能来面试吗？`;
    app.db.prepare("INSERT INTO agent_session(session_key,position_id,context_json) VALUES (?,?,?)").run(
      fixture.contact, positionId, JSON.stringify([{ role: "agent", reply: { messages: [{ type: "text", content: prompt }] } }]),
    );
    observeRecruitmentText(fixture, prompt);
    const model = mockAgentReply({ messages: [{ type: "text", content: "你确定能来吗？" }] });
    const first = (await fixture.chat()).json();
    expect(first).toMatchObject({
      reply: { messages: [{ type: "text", content: "麻烦发一下你的姓名和手机号，我帮你登记面试。" }] },
      archive: { interview_date: date, interview_time: "12:00", interview_confirmed: true },
    });
    const point = { name: "工厂正门", address: "测试集合点", lng: 113.3, lat: 23.1 };
    app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_points',json(?)) WHERE id=?")
      .run(JSON.stringify([point]), positionId);
    observeRecruitmentText(fixture, first.reply.messages[0].content, "457");
    fixture.recordInbound("458", "我叫张小明");
    const second = (await fixture.chat({ text: "我叫张小明", turn_id: "458" })).json();
    expect(second.reply.messages).toEqual([{ type: "text", content: "麻烦发一下你的手机号，我帮你登记面试。" }]);
    observeRecruitmentText(fixture, second.reply.messages[0].content, "459");
    fixture.recordInbound("460", "13800138000");
    expect((await fixture.chat({ text: "13800138000", turn_id: "460", ordered_reply: true, durable_appointment_delivery: true })).json()).toMatchObject({
      archive: { name: "张小明", phone: "13800138000", interview_date: date, interview_time: "12:00", interview_confirmed: true },
      location_card: point, appointment_confirmation: true,
    });
    expect(model).not.toHaveBeenCalled();
  });

  it.each(["我可以来面试吗？", "如果不加班我可以来面试", "我本来可以来面试，但现在来不了", "我可以来面试，但能改到周一吗？"])(
    "does not shortcut an uncertain or negative attendance message %j", async input => {
      const fixture = recontactFixture(input);
      const model = mockAgentReply({ messages: [{ type: "text", content: "收到。" }] });
      const result = (await fixture.chat()).json();
      expect(result.reply.messages).toEqual([{ type: "text", content: "收到。" }]);
      expect(model).toHaveBeenCalledOnce();
    });

  it.each([
    ["🙂", "你有意向报名这个岗位吗？我可以帮你登记面试。", "你是想报名面试吗？有意向的话，我可以帮你登记。"],
    ["害羞]", "可以的，这个是岗位面试说明视频，你先看一下～", "你有意向报名这个岗位吗？我可以帮你登记面试。"],
    ["[害羞]", "可以的，这个是岗位面试说明视频，你先看一下～", "你有意向报名这个岗位吗？我可以帮你登记面试。"],
    ["好的", "麻烦发一下你的姓名和手机号，我帮你登记面试。", "方便时把你的姓名和手机号发给我，我帮你登记面试。"],
  ])("clarifies the next step once when the customer replies %j", async (question, outbound, expected) => {
    const fixture = recontactFixture(question);
    observeRecruitmentText(fixture, outbound);
    mockAgentReply({ skip: true });
    const result = (await fixture.chat()).json();
    expect(result.reply).toMatchObject({ skip: false, messages: [{ type: "text", content: expected }] });
    expect(result.archive.interview_confirmed).toBe(false);
  });

  it.each([
    ["👍", "面试已安排，记得带上身份证。", "455"],
    ["🙂", "你是想报名面试吗？有意向的话，我可以帮你登记。", "455"],
    ["好的", "方便时把你的姓名和手机号发给我，我帮你登记面试。", "455"],
    ["👎", "工厂招聘装配工，早班08:00–20:00。", "455"],
    ["好，我再考虑一下", "工厂招聘装配工，早班08:00–20:00。", "455"],
    ["谢谢，再见", "工厂招聘装配工，早班08:00–20:00。", "455"],
    ["OK", "工厂招聘装配工，早班08:00–20:00。", "457"],
  ])("keeps a skipped reply outside the relevant recruiting step (%j after %j)", async (input, content, outboundId) => {
    const fixture = recontactFixture(input);
    observeRecruitmentText(fixture, content, outboundId);
    mockAgentReply({ skip: true });
    expect((await fixture.chat()).json()).toMatchObject({ ok: true, reply: { skip: true, messages: [] } });
  });

  it.each(["我不想报名", "我不感兴趣", "谢谢再见"])(
    "does not revive recruitment after %j and consecutive acknowledgements", async decline => {
      const fixture = recontactFixture(decline);
      observeRecruitmentText(fixture, "工厂招聘装配工，早班08:00–20:00。");
      fixture.recordInbound("457", "好的");
      fixture.recordInbound("458", "好的");
      const model = mockAgentReply({ messages: [{ type: "text", content: "报名吗？" }] });
      expect((await fixture.chat({ text: "好的", turn_id: "458" })).json()).toMatchObject({
        ok: true, reply: { skip: true, messages: [] },
      });
      expect(model).not.toHaveBeenCalled();
    },
  );

  it("rejects a later outbound when the current inbound event has not synced", async () => {
    const fixture = recontactFixture("OK");
    observeRecruitmentText(fixture, "工厂招聘装配工，早班08:00–20:00。");
    const model = mockAgentReply({ messages: [{ type: "text", content: "报名吗？" }] });
    expect((await fixture.chat({ turn_id: "454" })).json()).toMatchObject({ ok: true, reply: { skip: true, messages: [] } });
    expect(model).not.toHaveBeenCalled();
  });

  it("recognizes a confirmed legacy opening recorded as a media placeholder", async () => {
    const fixture = recontactFixture("好的");
    observeRecruitmentText(fixture, "[媒体]");
    app.db.prepare("INSERT INTO agent_execution_trace(trace_id,session_key,device_code,engine,stage,status,reply_json,delivery_status,delivery_message_id,delivery_at) VALUES (?,?,?,'agent','固定开场第 1 条','succeeded',?,'sent',?,CURRENT_TIMESTAMP)")
      .run("opening-receipt", fixture.contact, fixture.code, JSON.stringify({ kind: "text" }), fixture.contact + ":455");
    const model = mockAgentReply({ skip: true });
    expect((await fixture.chat()).json()).toMatchObject({
      ok: true, reply: { skip: false, messages: [{ type: "text", content: expect.stringContaining("有意向报名") }] },
    });
    expect(model).not.toHaveBeenCalled();
  });

  it("uses the last confirmed reply before message sync catches up", async () => {
    const fixture = recontactFixture("好");
    observeRecruitmentText(fixture, "这里是工厂招聘，主要做装配。");
    const first = (await fixture.chat()).json();
    expect(first.reply.skip).toBe(false);
    app.db.prepare("UPDATE agent_execution_trace SET delivery_status='sent', delivery_message_id=?, delivery_at=CURRENT_TIMESTAMP WHERE trace_id=?")
      .run(fixture.contact + ":457", first.trace_id);
    fixture.recordInbound("458", "OK");
    const second = (await fixture.chat({ text: "OK", turn_id: "458" })).json();
    expect(second.reply.messages[0].content).toBe("麻烦发一下你的姓名和手机号，我帮你登记面试。");
  });

  it("keeps a locally read refusal when sync only has a media placeholder", async () => {
    const fixture = recontactFixture("之前想了解岗位");
    observeRecruitmentText(fixture, "这里是工厂招聘，主要做装配。");
    fixture.recordInbound("457", "[媒体]");
    mockAgentReply({ skip: true, done: true });
    await fixture.chat({ text: "我不感兴趣", turn_id: "457" });
    fixture.recordInbound("458", "好的");
    expect((await fixture.chat({ text: "好的", turn_id: "458" })).json()).toMatchObject({
      ok: true, reply: { skip: true, messages: [] },
    });
  });

  it.each(["🙂", "🙂 🙂", "😕", "👎"])("does not book a delivered concrete appointment from %j", async emoji => {
    const fixture = recontactFixture("想来面试");
    const date = new Date(Date.now() + 86_400_000).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
    const prompt = "面试安排是" + date + " 12:00，你能到厂面试吗？";
    mockAgentReply({ messages: [{ type: "text", content: prompt }] });
    await fixture.chat();
    observeRecruitmentText(fixture, prompt, "457");
    fixture.recordInbound("458", emoji);
    mockAgentReply({ skip: true, interview: { date, time: "12:00", confirmed: true } });
    const result = (await fixture.chat({ text: emoji, turn_id: "458" })).json();
    expect(result.archive.interview_confirmed).toBe(false);
    expect(result.reply.messages[0].content).toContain("确定能来");
  });

  it.each([
    { workCoordinates: "23.1,113.4", previous: "", expected: "岗位工作地点", lng: 113.4 },
    { workCoordinates: "", previous: "", expected: undefined, lng: undefined },
    { workCoordinates: "23.1,113.4", previous: "公司在哪？", expected: "岗位工作地点", lng: 113.4 },
    { workCoordinates: "", previous: "公司在哪？", expected: undefined, lng: undefined },
  ])("sends a location card for 发一位置 ($expected, $previous)", async ({ workCoordinates, previous, expected, lng }) => {
    const fixture = recontactFixture("发一位置");
    app.db.prepare("UPDATE service_positions SET data_json=? WHERE id=?").run(JSON.stringify({
      work_address: "上班地址", work_coordinates: workCoordinates,
      interview_points: [
        { name: "未录坐标的集合点", address: "另一处地址" },
        { name: "万宝正门", address: "面试集合地址", lat: 23.2, lng: 113.5 },
        { name: "第二集合点", address: "另一个集合地址", lat: 23.3, lng: 113.6 },
      ],
    }), positionId);
    if (previous) {
      app.db.prepare("INSERT INTO agent_session(session_key,position_id,context_json) VALUES (?,?,?)").run(
        fixture.contact, positionId, JSON.stringify([{ role: "customer", text: previous }]),
      );
    }
    mockAgentReply({ messages: [{ type: "text", content: "你要上班地点还是面试集合点？" }] });
    const result = (await fixture.chat()).json();
    if (!expected) {
      expect(result.location_card).toBeUndefined();
      expect(result.reply.messages[0].content).toBe(previous ? "上班地址" : "你要的是上班地点还是面试集合点？");
      return;
    }
    const address = expected === "万宝正门" ? "面试集合地址" : "上班地址";
    expect(result.location_card).toMatchObject({ name: expected, address, lng });
    expect(result.reply).toMatchObject({ skip: false, messages: [{ type: "text", content: expected + "：" + address }] });
  });

  it("returns the configured address for a bare location request when there are no coordinates", async () => {
    const fixture = recontactFixture("发个位置");
    app.db.prepare("UPDATE service_positions SET data_json=? WHERE id=?").run(
      JSON.stringify({ work_address: "上班地址" }), positionId,
    );
    mockAgentReply({ skip: true });
    const result = (await fixture.chat()).json();
    expect(result.location_card).toBeUndefined();
    expect(result.reply).toMatchObject({ skip: false, messages: [{ type: "text", content: "上班地址" }] });
  });

  it("uses the sole configured location card for 发个位置 without asking which location", async () => {
    const fixture = recontactFixture("发个位置");
    app.db.prepare("UPDATE service_positions SET data_json=? WHERE id=?").run(JSON.stringify({
      work_address: "上班地址",
      interview_points: [{ name: "万宝正门", address: "面试集合地址", lat: 23.2, lng: 113.5 }],
    }), positionId);
    mockAgentReply({ messages: [{ type: "text", content: "你要上班地点还是面试集合点？" }] });
    const result = (await fixture.chat()).json();
    expect(result.location_card).toEqual({ name: "万宝正门", address: "面试集合地址", lat: 23.2, lng: 113.5 });
    expect(result.reply.messages).toEqual([{ type: "text", content: "万宝正门：面试集合地址" }]);
  });

  it.each([
    "你好把位置发给我，我现在在佛山这边",
    "现在我在佛山这边，发个定位给我",
    "定位发我一下我目前在佛山这边",
  ])("sends the configured card when the candidate also mentions their current city: %s", async question => {
    const fixture = recontactFixture(question);
    const point = { name: "万宝正门", address: "广州面试集合地址", lat: 23.2, lng: 113.5 };
    app.db.prepare("UPDATE service_positions SET data_json=? WHERE id=?")
      .run(JSON.stringify({ work_address: "上班地址", interview_points: [point] }), positionId);
    mockAgentReply({ messages: [{ type: "text", content: "定位发你了" }] });
    const body = (await fixture.chat()).json();
    expect(body.location_card).toEqual(point);
    expect(body.reply.messages).toEqual([{ type: "text", content: "万宝正门：广州面试集合地址" }]);
  });

  it("asks which location the candidate means when their requested destination is unknown", async () => {
    const fixture = recontactFixture("面试点是在佛山那边吗？");
    app.db.prepare("UPDATE service_positions SET data_json=? WHERE id=?").run(JSON.stringify({
      interview_points: [{ name: "万宝正门", address: "广州面试集合地址", lat: 23.2, lng: 113.5 }],
    }), positionId);
    mockAgentReply({ messages: [{ type: "text", content: "定位发你了" }] });
    const result = (await fixture.chat()).json();
    expect(result.location_card).toBeUndefined();
    expect(result.reply.messages).toEqual([{ type: "text", content: expect.stringContaining("你问的是万宝正门吗") }]);
  });

  it.each([
    "工厂在哪里？\n临时工多少钱一个小时",
    "临时工多少钱一个小时？上班地址在哪里？",
  ])("returns the work card and keeps the wage answer for %s", async query => {
    const fixture = recontactFixture(query);
    app.db.prepare("UPDATE service_positions SET data_json=? WHERE id=?").run(JSON.stringify({
      work_address: "测试厂区", work_coordinates: "23.1,113.4",
    }), positionId);
    mockAgentReply({ messages: [{ type: "text", content: "定位发你了。临时工的工价以岗位公示为准。" }] });
    const result = (await fixture.chat()).json();
    expect(result.location_card).toMatchObject({ address: "测试厂区", lat: 23.1, lng: 113.4 });
    expect(result.reply.messages).toEqual([
      { type: "text", content: "临时工的工价以岗位公示为准。" },
      { type: "text", content: "岗位工作地点：测试厂区" },
    ]);
    const row = app.db.prepare("SELECT reply_json,delivery_status FROM agent_execution_trace WHERE trace_id=?").get(result.trace_id);
    expect(JSON.parse(String(row?.reply_json)).location_card).toEqual(result.location_card);
    expect(row?.delivery_status).toBe("");
  });

  it.each(["增城哪个工厂？小时工工价多少？是否包吃住？是否真实", "哪个厂\n工价多少", "哪家工厂，还招吗"])(
    "attaches the workplace card to a factory question alongside other questions: %s", async question => {
      const fixture = recontactFixture(question);
      const point = { name: "厂区正大门", address: "番禺测试路28号", lat: 23.1, lng: 113.4 };
      app.db.prepare("UPDATE service_positions SET data_json=? WHERE id=?").run(JSON.stringify({
        work_address: point.address, work_coordinates: "23.1,113.4", work_location_name: point.name, interview_points: [point],
      }), positionId);
      const answer = "在番禺，岗位包吃住，工价按合同结算。";
      mockAgentReply({ messages: [{ type: "text", content: answer }] });
      const result = (await fixture.chat()).json();
      expect(result.location_card).toEqual(point);
      expect(result.reply.messages[0].content).toBe(answer);
    });

  it.each(["厂门口怎么找你", "不用发定位了", "宿舍在哪儿"])(
    "pairs a full configured gate label with its map only when appropriate for %s", async question => {
      const fixture = recontactFixture(question);
      const point = { name: "工厂正大门", address: "测试路28号", lat: 23.1, lng: 113.4 };
      app.db.prepare("UPDATE service_positions SET data_json=? WHERE id=?")
        .run(JSON.stringify({ interview_points: [point] }), positionId);
      mockAgentReply({ messages: [{ type: "text", content: "工厂正大门：测试路28号" }] });
      const result = (await fixture.chat()).json();
      expect(result.location_card).toEqual(question === "厂门口怎么找你" ? point : undefined);
    });

  it.each(["opening", "sent", "failed", "different", "ask", "other-chat"] as const)(
    "deduplicates only incidental navigation after a confirmed matching card: %s", async scenario => {
      const fixture = recontactFixture(scenario === "ask" ? "面试地址在哪？" : "面试需要带什么？");
      const point = { name: "工厂正大门", address: "测试路28号", lat: 23.1, lng: 113.4 };
      app.db.prepare("UPDATE service_positions SET data_json=? WHERE id=?")
        .run(JSON.stringify({ interview_points: [point] }), positionId);
      app.db.prepare("INSERT INTO position_opening(position_id,seq,kind,content,status) VALUES (?,52,'location',?,'enabled')")
        .run(positionId, JSON.stringify(point));
      const session = scenario === "other-chat" ? "S:account_other" : fixture.contact;
      const receipt = scenario === "opening" ? { kind: "location", seq: 52, status: "sent" }
        : { location_card: { ...point, lat: scenario === "different" ? 24 : point.lat } };
      app.db.prepare(`INSERT INTO agent_execution_trace(trace_id,session_key,device_code,position_id,status,
        delivery_status,delivery_message_id,delivery_at,reply_json) VALUES ('card-test',?,?,?,'succeeded',?,?,CURRENT_TIMESTAMP,?)`)
        .run(session, fixture.code, scenario === "opening" ? 0 : positionId, scenario === "failed" ? "failed" : "sent",
          session + ":123", JSON.stringify(receipt));
      mockAgentReply({ messages: [{ type:"text", content:"请带身份证到工厂正大门（测试路28号）。" }] });
      const result = (await fixture.chat()).json();
      expect(result.location_card).toEqual(["opening","sent"].includes(scenario) ? undefined : point);
      expect(result.reply.messages.length).toBeGreaterThan(0);
    });
  it.each([
    ["松下万宝(广州)空调有限公司-正大门（万宝北28号,36号）", true],
    ["松下万宝（广州）空调有限公司-正大门 (万宝北28号，36号)", true],
    ["松下万宝(广州)空调有限公司-正大门: 万宝北28号,36号", true],
    ["松下万宝(广州)空调有限公司-正大门（万宝北28号,37号）", false],
    ["其他厂门（万宝北28号,36号）", false],
    ["松下万宝(广州)空调有限公司-正大门：万宝北28号,36号之二", false],
  ] as const)("preserves the interview answer and checks both gate and address in %s", async (label, matched) => {
    const fixture = recontactFixture("面试几点？面试需要准备什么东西吗？");
    const point = { name: "松下万宝(广州)空调有限公司-正大门", address: "万宝北28号,36号", lat: 23.1, lng: 113.4 };
    app.db.prepare("UPDATE service_positions SET data_json=? WHERE id=?")
      .run(JSON.stringify({ interview_points: [{ ...point, location_message: "从正门进" }] }), positionId);
    const content = `面试是周一中午12点，地点在${label}。带上身份证原件。`;
    mockAgentReply({ messages: [{ type: "text", content }] });
    const result = (await fixture.chat()).json();
    expect(result.location_card).toEqual(matched ? point : undefined);
    expect(result.reply.messages).toEqual([{ type: "text", content }]);
  });

  it("avoids promising a reserved place when the candidate will decide later", async () => {
    const fixture = recontactFixture("看看先吧，到时没找工作再联系你呗。");
    mockAgentReply({ messages: [{ type: "text", content: "好的，没问题，你先看看，有想法随时联系我，名额我先帮你留着，祝你顺利~" }] });
    const result = (await fixture.chat()).json();
    expect(result.archive.interview_confirmed).toBe(false);
    expect(result.reply.messages[0].content).toContain("随时联系");
    expect(result.reply.messages[0].content).not.toMatch(/留着|报名信息已收到|预约成功/);
    expect(result.appointment_delivery).toBeUndefined();
  });

  it("keeps the recruitment answer but corrects an invitation on a non-interview weekday", async () => {
    const fixture = recontactFixture("明天还招吗");
    const tomorrow = new Date(Date.now() + 86400000).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
    const day = new Date(tomorrow + "T00:00:00Z").getUTCDay() === 1 ? "周二" : "周一";
    app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_time',?) WHERE id=?")
      .run(`${day} 下午12点-12点半准时到`, positionId);
    mockAgentReply({ messages: [{ type: "text", content: "还在招。明天（12月16日）下午12点-12点半能到厂里看车间面试吗？" }],
      interview: { date: tomorrow, time: "12:00", confirmed: true } });
    const result = (await fixture.chat()).json();
    const sent = result.reply.messages.map((item: { content: string }) => item.content).join("");
    expect(sent).toContain("还在招");
    expect(sent).toContain(day);
    expect(sent).not.toContain("明天");
    expect(result.archive.interview_confirmed).toBe(false);
    expect(result.archive.interview_date).not.toBe(tomorrow);
  });

  it("continues a delayed emoji response to an observed recruitment video without confirming a slot", async () => {
    const fixture = recontactFixture("害羞]");
    const bridge = new DeviceBridgeStore(app.db);
    const at = Date.now() - 2 * 86400000;
    bridge.observeOutbound(fixture.code, `${fixture.contact}:453`, fixture.contact, "这是岗位面试说明视频，你先看一下", "测试候选人", new Date(at).toISOString());
    bridge.observeOutbound(fixture.code, `${fixture.contact}:454`, fixture.contact, "[媒体]", "测试候选人", new Date(at + 3000).toISOString());
    mockAgentReply({ skip: true });
    const result = (await fixture.chat()).json();
    expect(result.reply.messages).toEqual([{ type: "text", content: expect.stringContaining("有意向报名") }]);
    expect(result.archive.interview_confirmed).toBe(false);
  });

  it("does not attach the factory card to a question about the dormitory", async () => {
    const fixture = recontactFixture("宿舍在哪里？\n工资是怎么发的？");
    app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.work_coordinates','23.1,113.4') WHERE id=?")
      .run(positionId);
    const answer = "宿舍地址请以入职通知为准。";
    mockAgentReply({ messages: [{ type: "text", content: answer }] });
    const result = (await fixture.chat()).json();
    expect(result.location_card).toBeUndefined();
    expect(result.reply.messages).toEqual([{ type: "text", content: answer }]);
  });

  it.each(["？", "...", "＊"])("replies to an unclear symbol %j without booking an interview", async symbol => {
    const fixture = recontactFixture(symbol);
    const date = new Date(Date.now() + 86_400_000).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
    observeRecruitmentText(fixture, `面试安排是${date} 12:00，你能到厂面试吗？`);
    const model = mockAgentReply({ skip: true });
    const result = (await fixture.chat()).json();
    expect(result.archive.interview_confirmed).toBe(false);
    expect(result.reply.messages).toEqual([{ type: "text", content: "你想了解哪一点？我给你说明一下。" }]);
    expect(model).not.toHaveBeenCalled();
  });

  it.each(["", "还早", "太早了"])("rejects timing feedback as a candidate name even when extracted as %j", async name => {
    const fixture = recontactFixture("还早\n太早了\n星期一\n我再找找别的");
    observeRecruitmentText(fixture, "麻烦发一下你的姓名和手机号，我帮你登记面试。");
    mockAgentReply({ messages: [{ type: "text", content: "好的" }], capture: { name, phone: "" } });
    const result = (await fixture.chat()).json();
    expect(result.archive).toMatchObject({ name: "", phone: "", interview_confirmed: false });
  });

  it("uses the delivered request for details to collect a name and phone in one line without model extraction", async () => {
    const fixture = recontactFixture("张小明13800138000");
    const prompt = "把名字和手机号码发我一下，我帮你先预留名额。";
    observeRecruitmentText(fixture, prompt);
    mockAgentReply({ messages: [{ type: "text", content: "好的" }] });
    expect((await fixture.chat()).json().archive).toMatchObject({ name: "张小明", phone: "13800138000" });
  });

  it("reads existing Agent registration details on the original conversation", async () => {
    const fixture = recontactFixture("你好");
    app.db.prepare("INSERT INTO agent_archive(session_key,position_id,name,phone) VALUES (?,?,?,?)")
      .run(fixture.contact, positionId, "张小明", "13800138000");
    const result = await app.inject({ method: "GET", url: "/api/v1/agent/conversations?device_code=" + fixture.code, headers: admin });
    expect(result.json().items).toEqual([expect.objectContaining({ name: "张小明", phone: "13800138000" })]);
    app.db.prepare("UPDATE agent_conversations SET name='人工校正' WHERE external_conversation_id=?").run(fixture.contact);
    const readConversations = () => app.inject({ method: "GET", url: "/api/v1/agent/conversations?device_code=" + fixture.code, headers: admin });
    expect((await readConversations()).json().items).toEqual([expect.objectContaining({ name: "人工校正", phone: "13800138000" })]);
    app.db.prepare("UPDATE agent_conversations SET account_id='old-account' WHERE external_conversation_id=?").run(fixture.contact);
    expect((await readConversations()).json().items).toEqual([expect.objectContaining({ name: "人工校正", phone: "" })]);
  });

  it("keeps saved registration details and asks for consent before claiming a slot or notifying the group", async () => {
    const fixture = recontactFixture("要下周一才招聘吗？");
    const date = new Date(Date.now() + 86_400_000).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
    const point = { name: "工厂正门", address: "测试集合点", lng: 113.3, lat: 23.1 };
    app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_time','每天12:00-12:30','$.interview_points',json(?)) WHERE id=?")
      .run(JSON.stringify([point]), positionId);
    new DeviceBridgeStore(app.db).saveGroups(fixture.code, [{ conv_id: "R:registration", name: "预约报名群" }], "account");
    app.db.prepare("UPDATE agent_devices SET data_json=json_set(data_json,'$.group_chat','R:registration') WHERE json_extract(data_json,'$.device_code')=?")
      .run(fixture.code);
    app.db.prepare("INSERT INTO agent_archive(session_key,position_id,name,phone,interview_date,interview_time) VALUES (?,?,?,?,?,?)")
      .run(fixture.contact, positionId, "张小明", "13800138000", date, "12:30");
    const notice = () => app.db.prepare("SELECT contact_id,status,content FROM bridge_commands WHERE idempotency_key=?")
      .get(`group-notify:${fixture.contact}`);
    mockAgentReply({
      capture: { name: "错误姓名", phone: "13900139000" },
      messages: [
        { type: "text", content: "把名字和手机号发我一下。" },
        { type: "text", content: "你的面试名额也帮你预留好了。" },
      ],
    });
    const awaiting = (await fixture.chat()).json();
    expect(awaiting.archive).toMatchObject({ name: "张小明", phone: "13800138000", interview_confirmed: false });
    const prompt = awaiting.reply.messages[0].content;
    expect(awaiting.reply.messages).toEqual([{ type: "text", content: `报名信息已收到。面试安排是${date} 12:30，你确定能来吗？` }]);
    expect(notice()).toBeUndefined();
    observeRecruitmentText(fixture, prompt, "457");
    fixture.recordInbound("458", "好");
    mockAgentReply({ skip: true });
    const accepted = { text: "好", turn_id: "458", ordered_reply: true, durable_appointment_delivery: true };
    const confirmed = (await fixture.chat(accepted)).json();
    expect(confirmed.archive.interview_confirmed).toBe(true);
    expect(confirmed).toMatchObject({ appointment_confirmation: true, location_card: point });
    expect(notice()).toMatchObject({ contact_id: "R:registration", status: "queued", content: expect.stringContaining("张小明 13800138000") });
    expect((await fixture.chat(accepted)).json()).toMatchObject({ location_card: point, trace_id: confirmed.trace_id });
    expect(app.db.prepare("SELECT COUNT(*) n FROM bridge_commands WHERE idempotency_key=?")
      .get(`group-notify:${fixture.contact}`)).toMatchObject({ n: 1 });
  });

  it.each(["verified", "simulated", "other-account", "other-time", "other-question", "later-decline"])(
    "checks an account-bound reminder outside model history before accepting a short reply (%s)", async scenario => {
      const fixture = recontactFixture("报名");
      const bridge = new DeviceBridgeStore(app.db);
      const date = new Date(Date.now() + 86400000).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
      const point = { name: "工厂正门", address: "测试集合点", lng: 113.3, lat: 23.1 };
      app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_time','每天12:00-12:30','$.interview_points',json(?)) WHERE id=?")
        .run(JSON.stringify([point]), positionId);
      const customerId = bridge.contact(fixture.code, fixture.contact, "测试候选人");
      app.db.prepare("INSERT INTO agent_archive(session_key,position_id,name,phone,interview_date,interview_time) VALUES (?,?,?,?,?,?)")
        .run(fixture.contact, positionId, "张小明", "13800138000", date, "12:30");
      app.db.prepare("UPDATE agent_messages SET created_at=datetime('now','-2 minutes') WHERE device_code=? AND customer_id=?")
        .run(fixture.code, customerId);
      const time = scenario === "other-time" ? "12:00" : "12:30";
      const prompt = `你的姓名和手机号已经登记了。${date} ${time}，工厂正门，你确定能来面试吗？`;
      const attachment = { kind: "text", account_id: scenario === "other-account" ? "other" : "account" };
      app.db.prepare(`INSERT INTO bridge_commands(id,device_code,customer_id,contact_id,content,idempotency_key,status,
        message_id,simulated,receipt_at,created_at,kind,attachment_json)
        VALUES ('reminder',?,?,?,?,'manual-reply:reminder','succeeded',?,?,?,?,'manual_attachment',?)`)
        .run(fixture.code, customerId, fixture.contact, prompt, `${fixture.contact}:457`, Number(scenario === "simulated"),
          Date.now() - 59000, Date.now() - 61000, JSON.stringify(attachment));
      observeRecruitmentText(fixture, prompt, "457");
      if (scenario === "other-question") observeRecruitmentText(fixture, "工资是按小时计的，你看可以吗？", "458");
      if (scenario === "later-decline") fixture.recordInbound("458", "我去不了");
      fixture.recordInbound("459", "好的");
      mockAgentReply({ skip: true });
      const result = (await fixture.chat({ text: "好的", turn_id: "459", ordered_reply: true, durable_appointment_delivery: true })).json();
      expect(result.archive.interview_confirmed).toBe(scenario === "verified");
      if (scenario === "verified") expect(result).toMatchObject({ appointment_confirmation: true, location_card: point });
    },
  );

  it("asks for attendance against a saved slot when an informal arrival reply was followed by a short acknowledgement", async () => {
    const fixture = recontactFixture("好");
    const date = new Date(Date.now() + 86400000).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
    const text = "可以的哈，带行李过来没问题。你" + date + "中午12点半前到厂门口给我发个信息就行。";
    const point = { name: "工厂正门", address: "测试集合点", lng: 113.3, lat: 23.1 };
    app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_time','每天12:00-12:30','$.interview_points',json(?)) WHERE id=?")
      .run(JSON.stringify([point]), positionId);
    const bridge = new DeviceBridgeStore(app.db);
    bridge.saveGroups(fixture.code, [{ conv_id: "R:registration", name: "预约报名群" }], "account");
    app.db.prepare("UPDATE agent_devices SET data_json=json_set(data_json,'$.group_chat','R:registration') WHERE json_extract(data_json,'$.device_code')=?")
      .run(fixture.code);
    const groupNotice = () => app.db.prepare("SELECT contact_id,status,content FROM bridge_commands WHERE idempotency_key=?")
      .get(`group-notify:${fixture.contact}`);
    app.db.prepare("INSERT INTO agent_archive(session_key,position_id,name,phone,interview_date,interview_time) VALUES (?,?,?,?,?,?)")
      .run(fixture.contact, positionId, "张小明", "13800138000", date, "12:30");
    app.db.prepare("INSERT INTO agent_session(session_key,position_id,context_json) VALUES (?,?,?)").run(
      fixture.contact, positionId, JSON.stringify([{ role: "agent", reply: { messages: [{ type: "text", content: text }] } }]),
    );
    observeRecruitmentText(fixture, text, "455");
    mockAgentReply({ skip: true });
    const clarification = (await fixture.chat()).json();
    expect(clarification.archive).toMatchObject({ interview_confirmed: false });
    expect(clarification.reply.messages).toEqual([{ type: "text", content: expect.stringContaining(date + " 12:30") }]);
    expect(clarification.reply.messages[0].content).toContain("确定能来");
    expect(groupNotice()).toBeUndefined();
    observeRecruitmentText(fixture, clarification.reply.messages[0].content, "457");
    fixture.recordInbound("458", "👍");
    const confirmed = (await fixture.chat({ text: "👍", turn_id: "458", ordered_reply: true, durable_appointment_delivery: true })).json();
    expect(confirmed.archive).toMatchObject({ name: "张小明", phone: "13800138000", interview_confirmed: true });
    expect(confirmed).toMatchObject({ appointment_confirmation: true, location_card: point, reply: {
      messages: [{ type: "text", content: expect.stringContaining(point.address) }],
    } });
    expect(groupNotice()).toMatchObject({ contact_id: "R:registration", status: "queued", content: expect.stringContaining("张小明 13800138000") });
  });

  it.each([false, true])("routes an observed one-time invitation through the real Agent confirmation path (removed=%s)", async removed => {
    vi.setSystemTime(new Date("2026-12-23T16:15:00+08:00"));
    const fixture = recontactFixture("1月3日能去面试吗？");
    const bridge = new DeviceBridgeStore(app.db);
    const point = { name: "万宝正大门", address: "面试集合地址", lat: 23.2, lng: 113.5 };
    app.db.prepare("UPDATE service_positions SET data_json=? WHERE id=?").run(JSON.stringify({
      interview_time: "周一 下午12点-12点半准时到", interview_days: ["周一"], interview_points: [point],
      interview_extra_slots: [{ date: "2027-01-03", start: "12:00", end: "12:30", point: point.name }],
    }), positionId);
    bridge.saveGroups(fixture.code, [{ name: "面试预约群", conv_id: "R:registration" }]);
    app.db.prepare("UPDATE agent_devices SET data_json=json_set(data_json,'$.group_chat','R:registration') WHERE json_extract(data_json,'$.device_code')=?")
      .run(fixture.code);
    mockAgentReply({ messages: [{ type: "text", content: "目前只在周一面试。" }] });
    const offer = (await fixture.chat()).json();
    expect(offer.reply.messages[0].content).toContain("2027-01-03 12:00–12:30");
    expect(offer.archive).toMatchObject({ interview_date: "2027-01-03", interview_time: "12:00", interview_confirmed: false });
    observeRecruitmentText(fixture, offer.reply.messages[0].content, "457");
    if (removed) app.db.exec("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_extra_slots',json('[]'))");
    const input = "好的\n张小明\n13800138000";
    fixture.recordInbound("458", input);
    mockAgentReply({ skip: true, capture: { name: "张小明", phone: "13800138000" } });
    const response = (await fixture.chat({ text: input, turn_id: "458", ordered_reply: true, durable_appointment_delivery: true })).json();
    expect(response.archive.interview_confirmed).toBe(!removed);
    if (!removed) {
      expect(response).toMatchObject({ appointment_confirmation: true, location_card: point });
      expect(app.db.prepare("SELECT content FROM bridge_commands WHERE contact_id='R:registration'").get())
        .toMatchObject({ content: expect.stringContaining("张小明") });
    }
  });

  it("prefers the available work card for a bare location request when both cards exist", async () => {
    const fixture = recontactFixture("发个位置");
    app.db.prepare("UPDATE service_positions SET data_json=? WHERE id=?").run(JSON.stringify({
      work_address: "上班地址", work_coordinates: "23.1,113.4",
      interview_points: [{ name: "万宝正门", address: "面试集合地址", lat: 23.2, lng: 113.5 }],
    }), positionId);
    mockAgentReply({ skip: true });
    const result = (await fixture.chat()).json();
    expect(result.location_card).toMatchObject({ name: "岗位工作地点", address: "上班地址", lng: 113.4 });
    expect(result.reply.messages[0].content).toBe("岗位工作地点：上班地址");
  });

  it.each(["长白班还是两班倒？", "是两班倒还是长白班"])("uses the confirmed shift FAQ verbatim for %s", async (question) => {
    const fixture = recontactFixture(question);
    const answer = "目前确认的班次时间是早班 08:00–20:00、夜班 20:00–08:00。是否能安排固定长白班，以现场确认为准。";
    app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_time',?) WHERE id=?")
      .run("周一 下午12点-12点半准时到", positionId);
    app.db.prepare("INSERT INTO kb_faq(question,answer,status,scope_level,scope_position_id) VALUES (?,?,'enabled','position',?)")
      .run("长白班还是两班倒？", answer, positionId);
    const model = mockAgentReply({ messages: [{ type: "text", content: "可以选长白班，早班 09:00–18:00。" }] });
    const result = (await fixture.chat()).json();
    expect(result.reply.messages).toEqual([{ type: "text", content: answer }]);
    expect(model).not.toHaveBeenCalled();
  });

  it.each([
    ["可以做短期吗", "可以只做短期吗？", "长期短期都可以，最少做满15天。", 502],
    ["工作内容是什么？", "工作内容", "家电零件组装、打包、质检。", 402],
    ["请问住宿几人间？", "宿舍情况", "宿舍每间四至六人。", 503],
  ])("recovers a single verified position FAQ for %s during a provider outage", async (input, question, answer, status) => {
    const fixture = recontactFixture(input);
    app.db.prepare(`INSERT INTO kb_faq(question,answer,keywords,status,scope_level,scope_position_id)
      VALUES (?,?,'["住宿几人间"]','enabled','position',?)`).run(question, answer, positionId);
    process.env.AGENT_LLM_API_KEY = "fixture-only";
    vi.stubGlobal("fetch", vi.fn(async () => new Response("upstream failure", { status })));
    const result = (await fixture.chat()).json();
    expect(result).toMatchObject({ ok: true, model: "", reply: { messages: [{ type: "text", content: answer }] } });
    expect(app.db.prepare("SELECT stage,delivery_status FROM agent_execution_trace WHERE trace_id=?").get(result.trace_id))
      .toMatchObject({ stage: "岗位问答（模型不可用）", delivery_status: "" });
    expect(jobs()).toEqual([]);
  });

  const payrollQuestion = "你不是劳务公司的吗？工资怎么直发";
  const payrollFacts = "小时工前期挂靠劳务（内部说明）\n后续转正签署的是我们厂里合同，不管前期还是转正工资都是我们厂里直接发的，不通过第三方，内部备注";
  it.each([
    [payrollQuestion, payrollFacts, true],
    ["工资由谁发？", payrollFacts, true],
    [payrollQuestion, "", false],
    [payrollQuestion, "小时工前期挂靠劳务，转正后工资由厂里直发", false],
    [payrollQuestion, payrollFacts + "，现改为劳务代发工资", false],
    [payrollQuestion + "，每月几号发？", payrollFacts, false],
    ["你们是劳务公司吗？", payrollFacts, false],
  ] as const)("checks the current position's payroll terms for %s (%#)", async (question, terms, eligible) => {
    const fixture = recontactFixture(question);
    app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.base_sections.social_insurance',?) WHERE id=?")
      .run(terms, positionId);
    process.env.AGENT_LLM_API_KEY = "fixture-only";
    vi.stubGlobal("fetch", vi.fn(async () => new Response("unavailable", { status: 502 })));
    const result = (await fixture.chat()).json();
    if (eligible) {
      expect(result.reply?.messages).toEqual([{ type: "text", content:
        "小时工前期挂靠劳务，转正后和工厂签合同。前期和转正后的工资都由工厂直接发，不经过第三方。" }]);
      expect(app.db.prepare("SELECT stage,delivery_status FROM agent_execution_trace WHERE trace_id=?").get(result.trace_id))
        .toMatchObject({ stage: "岗位薪资发放（模型不可用）", delivery_status: "" });
    } else {
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining("HTTP 502") });
    }
    expect(jobs()).toEqual([]);
  });

  it.each(["可以做短期吗，还包住吗", "不可以做短期吗", "可以做短期吗", "一天能做几小时", "住宿几人间", "有宿舍照片吗"])
    ("keeps an outage visible without one unambiguous text FAQ for %s", async input => {
      const fixture = recontactFixture(input);
      const add = app.db.prepare(`INSERT INTO kb_faq(question,answer,keywords,status,scope_level,scope_position_id,media)
        VALUES (?,'测试回答',?,?,'position',?,?)`);
      add.run("可以只做短期吗？", "[]", "enabled", positionId, "[]");
      add.run("可以做短期吗？", "[]", "enabled", positionId, "[]");
      add.run("一天能做几小时", "[]", "disabled", positionId, "[]");
      const other = app.db.prepare("INSERT INTO service_positions(position_name,status,data_json) VALUES ('其他岗位','enabled','{}')").run();
      add.run("住宿几人间", "[]", "enabled", other.lastInsertRowid, "[]");
      add.run("有宿舍照片吗", "[]", "enabled", positionId, '["asset:4:broken"]');
      process.env.AGENT_LLM_API_KEY = "fixture-only";
      vi.stubGlobal("fetch", vi.fn(async () => new Response("upstream failure", { status: 502 })));
      const result = (await fixture.chat()).json();
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining("HTTP 502") });
    });

  it.each([
    ["工作环境照片有吗", "raw.mp4", "现场视频"],
    ["有工作视频吗？", "raw.mp4", "现场资料"],
    ["宿舍照片发一下", "地铁宿舍.jpg", "参考图"],
    ["只要工作照片，不要视频", "", ""],
    ["工作视频不用了", "", ""],
    ["工作环境照片有吗？工资多少？", "", ""],
    ["发张工作照片", "", ""],
  ])("uses only verified media on a failed model call for %s", async (input, filename, note) => {
    const fixture = recontactFixture(input);
    addRecruitmentMedia();
    process.env.AGENT_LLM_API_KEY = "fixture-only";
    vi.stubGlobal("fetch", vi.fn(async () => new Response("upstream failure", { status: 502 })));
    const result = (await fixture.chat({ ordered_reply: true })).json();
    if (!filename) {
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining("HTTP 502") });
      return;
    }
    expect(result.reply.messages).toEqual([
      expect.objectContaining({ type: "text", content: expect.stringContaining(note) }),
      expect.objectContaining({ name: filename }),
    ]);
    expect(result.model).toBe("");
    expect(result.reply.interview.confirmed).toBeFalsy();
  });

  it("keeps the model failure visible with conflicting job media", async () => {
    const fixture = recontactFixture("工作环境照片有吗");
    const add = addRecruitmentMedia();
    add.run("second.mp4", "video", "second.mp4", "f".repeat(64), positionId, "enabled");
    process.env.AGENT_LLM_API_KEY = "fixture-only";
    vi.stubGlobal("fetch", vi.fn(async () => new Response("upstream failure", { status: 502 })));
    expect((await fixture.chat()).json()).toMatchObject({ ok: false, error: expect.stringContaining("HTTP 502") });
  });

  it.each([
    ["面试需要带行李吗", "带行李面试吗？", "行李按你自己方便来。"],
    ["最低可以做多久", "做少能做多久", "最少做满十五天。"],
    ["过来的路费是会报销的吧", "路费能报销吗？", "按财务审批结果发放。"],
  ])("matches a complete job FAQ during outages for %s", async (input, question, answer) => {
    const fixture = recontactFixture(input);
    app.db.prepare("INSERT INTO kb_faq(question,answer,status,scope_level,scope_position_id) VALUES (?,?,'enabled','position',?)")
      .run(question, answer, positionId);
    process.env.AGENT_LLM_API_KEY = "fixture-only";
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 502 })));
    const result = (await fixture.chat()).json();
    expect(result.reply?.messages).toEqual([{ type: "text", content: answer }]);
    expect(result.reply.interview.confirmed).toBeFalsy();
    expect(jobs()).toEqual([]);
  });

  it.each(["面试需要带行李吗，还要体检吗", "面试不需要带行李吗", "面试需要带行李吗"])(
    "keeps conflicting or compound luggage questions pending for %s", async input => {
      const fixture = recontactFixture(input);
      const insert = app.db.prepare("INSERT INTO kb_faq(question,answer,status,scope_level,scope_position_id) VALUES (?,?,'enabled','position',?)");
      insert.run("带行李面试吗？", "需要", positionId);
      insert.run("需要带行李吗？", "不需要", positionId);
      process.env.AGENT_LLM_API_KEY = "fixture-only";
      vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 502 })));
      expect((await fixture.chat()).json()).toMatchObject({ ok: false });
    });

  it("keeps a submitted contact pair when the next turn asks for tomorrow's interview during an outage", async () => {
    const fixture = recontactFixture("王小明，13800000001");
    fixture.recordInbound("457", "明天面试");
    process.env.AGENT_LLM_API_KEY = "fixture-only";
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 502 })));
    const result = (await fixture.chat({ text: "明天面试", turn_id: "457", ordered_reply: true, durable_appointment_delivery: true })).json();
    expect(result.reply?.messages).toEqual([{ type: "text", content: "你方便几点到厂面试？我帮你核对一下场次。" }]);
    expect(result.reply.capture).toMatchObject({ name: "王小明", phone: "13800000001" });
    expect(result.reply.interview.confirmed).toBeFalsy();
    expect(app.db.prepare("SELECT name,phone,interview_confirmed,group_notified FROM agent_archive WHERE session_key=?").get(fixture.contact))
      .toMatchObject({ name: "王小明", phone: "13800000001", interview_confirmed: 0, group_notified: 0 });
    expect(jobs()).toEqual([]);
  });

  it.each(["stale", "intervening", "different-number"])("avoids pairing a name across %s registration evidence", async change => {
    const fixture = recontactFixture("王小明，13800000001");
    if (change === "stale") app.db.prepare("UPDATE agent_messages SET created_at=datetime('now','-1 hour') WHERE device_code=?").run(fixture.code);
    if (change === "intervening") fixture.recordInbound("457", "再等等");
    if (change === "different-number") fixture.recordInbound("457", "13800000002");
    fixture.recordInbound("458", "明天面试");
    process.env.AGENT_LLM_API_KEY = "fixture-only";
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 502 })));
    const result = (await fixture.chat({ text: "明天面试", turn_id: "458", ordered_reply: true, durable_appointment_delivery: true })).json();
    expect(result.reply.capture.name).toBeFalsy();
    expect(result.reply.interview.confirmed).toBeFalsy();
    expect(jobs()).toEqual([]);
  });

  it("keeps an unconfirmed visit as a question when the model is unavailable", async () => {
    const fixture = recontactFixture("我明天找个时间过去");
    process.env.AGENT_LLM_API_KEY = "fixture-only";
    vi.stubGlobal("fetch", vi.fn(async () => new Response("upstream failure", { status: 502 })));
    const result = (await fixture.chat()).json();
    expect(result.reply.messages[0].content).toContain("几点");
    expect(result.reply.interview.confirmed).toBeFalsy();
    expect(jobs()).toEqual([]);
  });

  it("sends the manually saved location and accompanying text without a captured favorite", async () => {
    const fixture = recontactFixture("发一下面试位置");
    const point = { name: "松下东门", address: "广州测试路 8 号东门", lat: 23.2, lng: 113.5, location_message: "到了东门请联系我。" };
    const saved = await app.inject({ method: "PUT", url: `/api/v1/service-positions/${positionId}`, headers: admin,
      payload: { interview_points: [point] } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().interview_points).toEqual([expect.objectContaining(point)]);
    mockAgentReply({ messages: [{ type: "text", content: "模型生成的文字" }] });
    const result = (await fixture.chat()).json();
    expect(result.location_card).toEqual({ name: point.name, address: point.address, lat: point.lat, lng: point.lng });
    expect(result.reply.messages).toEqual([{type: "text", content: point.location_message + "\n松下东门：广州测试路 8 号东门"}]);
  });

  it.each([
    ["这个是在哪里的呢", "23.1,113.4", 502, true],
    ["这个是在哪里的呢", "", 503, true],
    ["你好把位置发给我，我现在在佛山这边", "23.1,113.4", 504, true],
    ["这个是在哪里的呢？要上夜班吗？", "23.1,113.4", 502, false],
    ["这个是在哪里的呢", "23.1,113.4", 401, false],
  ])("uses configured location when suitable for %s (coordinates %s, upstream HTTP %i)", async (question, coordinates, status, fallback) => {
    const fixture = recontactFixture(question);
    app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.work_coordinates',?) WHERE id=?")
      .run(coordinates, positionId);
    process.env.AGENT_LLM_API_KEY = "fixture-only";
    const model = vi.fn(async () => new Response("upstream failure", { status }));
    vi.stubGlobal("fetch", model);

    const result = (await fixture.chat()).json();
    expect(model).toHaveBeenCalledTimes(status >= 500 ? 3 : 1);
    expect(result.ok).toBe(fallback);
    if (fallback) {
      expect(result.reply).toMatchObject({ skip: false, messages: [{ type: "text", content: expect.stringContaining("陈村基地") }] });
      expect(result.location_card).toEqual(coordinates ? expect.objectContaining({ lng: 113.4, lat: 23.1 }) : undefined);
      expect(app.db.prepare("SELECT status,model,delivery_status FROM agent_execution_trace WHERE trace_id=?").get(result.trace_id))
        .toMatchObject({ status: "succeeded", model: "", delivery_status: "" });
      expect(jobs()).toEqual([]);
    } else {
      expect(result.error).toContain(`HTTP ${status}`);
      expect(result.location_card).toBeUndefined();
    }
  });

  it.each([
    ["然后把工作地点发一下", true, "岗位工作地点"],
    ["然后把工作地点发一下", false, undefined],
    ["公司在哪？", true, "岗位工作地点"],
    ["这活在哪做？", false, undefined],
    ["是万宝那边吗？", true, "万宝正门"],
    ["面试集合点发一下", true, "万宝正门"],
    ["面试定位发一下", false, "万宝正门"],
    ["发一下面试位置", false, "万宝正门"],
    ["发个上班位置", true, "岗位工作地点"],
    ["在哪里上班？", true, "岗位工作地点"],
    ["宿舍在哪里？", true, undefined],
    ["不用发面试地点了", true, undefined],
    ["我发一下我的定位", true, undefined],
    ["是别的厂那边吗？", true, undefined],
  ])("routes %s to the correct configured location", async (question, withWork, name) => {
    const fixture = recontactFixture(question);
    app.db.prepare("UPDATE service_positions SET data_json=? WHERE id=?").run(JSON.stringify({
      work_address: "上班地址",
      work_coordinates: withWork ? "23.1,113.4" : "",
      interview_points: [{ name: "万宝正门", address: "面试集合地址", lat: 23.2, lng: 113.5 }],
    }), positionId);
    mockAgentReply({ skip: true });
    const body = (await fixture.chat()).json();
    expect(body.ok).toBe(true);
    expect(body.location_card?.name).toBe(name);
    if (question === "然后把工作地点发一下" && !withWork) {
      expect(body.reply).toMatchObject({ skip: false, messages: [{ type: "text", content: "上班地址" }] });
    }
    if (name) {
      expect(body.location_card.lng).toBe(name === "岗位工作地点" ? 113.4 : 113.5);
      expect(body.reply).toMatchObject({ skip: false, messages: [{ type: "text" }] });
    }
  });

  it.each([
    ["公司在哪？", "在陈村基地上班。", "work_location"],
    ["这活在哪做？", "陈村那边。", "work_location"],
    ["这个岗位怎么报名？", "你想安排哪天来一趟？", "interview_invite"],
  ])("uses the Agent follow-up decision for %s after a matching delivery", async (question, answer, stage) => {
    const fixture = recontactFixture(question);
    const decision = { ...workFollowup, stage };
    const messages = [{ type: "text", content: answer }];
    const model = mockAgentReply({ messages, followup: decision });
    const response = await fixture.chat();
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toMatchObject({ ok: true, reply: { messages } });
    expect(model).toHaveBeenCalledTimes(1);
    const request = JSON.parse(String(model.mock.calls[0][1].body));
    expect(request.messages[0].content).toContain('"followup":{"needed":false}');
    expect(body.reply).not.toHaveProperty("followup");
    expect(JSON.parse(body.raw)).not.toHaveProperty("followup");
    const trace = app.db.prepare("SELECT reply_json FROM agent_execution_trace WHERE trace_id=?")
      .get(body.trace_id) as { reply_json: string };
    expect(JSON.parse(trace.reply_json)).toMatchObject({ messages, followup: decision });
    expect(anchors()).toEqual([{ trace_id: body.trace_id, stage, delivered_at: null }]);
    expect(jobs()).toEqual([]);
    for (const status of ["failed", "unknown", "skipped"]) {
      expect((await fixture.delivery(body.trace_id, status)).statusCode).toBe(200);
      expect(anchors()[0].delivered_at).toBeNull();
      expect(jobs()).toEqual([]);
    }
    expect((await fixture.delivery(body.trace_id, "sent", "S:account_other")).statusCode).toBe(403);
    const otherCode = "other-followup-device";
    app.db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES ('另一台设备','enabled',?)")
      .run(JSON.stringify({ device_code: otherCode, agent_position_id: positionId }));
    const otherToken = new DeviceBridgeStore(app.db).pair(otherCode);
    const otherDevice = await app.inject({ method: "POST", url: `/api/v1/agent/execution-traces/${body.trace_id}/delivery`,
      headers: { authorization: `Bearer ${otherToken}` },
      payload: { status: "sent", device_code: fixture.code, session_key: fixture.contact } });
    expect(otherDevice.statusCode).toBe(403);
    expect(app.db.prepare("SELECT session_key,delivery_status FROM agent_execution_trace WHERE trace_id=?").get(body.trace_id))
      .toMatchObject({ session_key: fixture.contact, delivery_status: "skipped" });
    expect(anchors()[0].delivered_at).toBeNull();
    expect(jobs()).toEqual([]);
    expect((await fixture.delivery(body.trace_id, "sent")).statusCode).toBe(200);
    const deliveredAt = anchors()[0].delivered_at;
    expect(deliveredAt).toBeTypeOf("number");
    expect((await fixture.delivery(body.trace_id, "sent")).statusCode).toBe(200);
    expect(anchors()[0].delivered_at).toBe(deliveredAt);
    expect(jobs()).toEqual([{ stage, due_at: expect.any(Number) }]);
  });

  it.each([
    ["地点卡", "23.1,113.4", "sent", ""],
    ["服务端补出的文字地址", "", "sent", ""],
    ["模型答出的文字地址", "", "sent", "你好，上班地点在陈村 基地。"],
    ["送达不明", "23.1,113.4", "unknown", ""],
  ])("starts the single-round work location timer only after delivery: %s", async (_case, coordinates, status, generated) => {
    const fixture = recontactFixture("可以发一下上班地点吗？");
    app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.work_coordinates',?) WHERE id=?")
      .run(coordinates, positionId);
    mockAgentReply({ ...(generated ? { messages: [{ type: "text", content: generated }] } : { skip: true }),
      followup: { needed: false } });
    const response = await fixture.chat();
    const body = response.json();
    expect(body).toMatchObject({ ok: true, reply: { skip: false, messages: [{ type: "text" }] } });
    if (coordinates) expect(body.location_card?.address).toBe("陈村基地");
    else expect(body.reply.messages[0].content).toBe(generated || "陈村基地");
    expect(anchors()).toEqual([{ trace_id: body.trace_id, stage: "work_location", delivered_at: null }]);
    expect(jobs()).toEqual([]);
    expect((await fixture.delivery(body.trace_id, status)).statusCode).toBe(200);
    expect(jobs()).toHaveLength(status === "sent" ? 1 : 0);
  });

  it.each([
    ["absent", {}],
    ["false", { followup: { needed: false } }],
    ["invalid", { followup: { ...workFollowup, needed: "true" } }],
    ["unknown stage", { followup: { ...workFollowup, stage: "work_location_answered" } }],
    ["handoff", { followup: workFollowup, handoff: true }],
    ["done", { followup: workFollowup, done: true }],
    ["confirmed", { followup: workFollowup, interview: { confirmed: true } }],
  ])("keeps the original answer without a follow-up when the decision is %s", async (_case, output) => {
    const fixture = recontactFixture("在哪里上班？");
    const messages = [{ type: "text", content: ["handoff", "done", "confirmed"].includes(_case)
      ? "在陈村基地上班。" : "我先帮你确认一下上班地点。" }];
    mockAgentReply({ messages, ...output });
    const response = await fixture.chat();
    expect(response.json()).toMatchObject({ ok: true, reply: { messages } });
    expect(anchors()).toEqual([]);
    expect(jobs()).toEqual([]);
  });

  it("leaves skip, preview and dry runs free of follow-up anchors", async () => {
    const fixture = recontactFixture("嗯");
    const model = mockAgentReply({ skip: true, followup: workFollowup });
    expect((await fixture.chat()).json()).toMatchObject({ ok: true, reply: { skip: true, messages: [] } });
    const preview = await app.inject({ method: "POST", url: "/api/v1/agent/chat", headers: admin,
      payload: { position_id: positionId, text: "公司在哪？", preview: true } });
    expect(preview.json()).toMatchObject({ ok: true, preview: true });
    expect((await fixture.chat({ dry: true })).json()).toMatchObject({ ok: true, dry: true });
    expect(model).toHaveBeenCalledTimes(1);
    expect(anchors()).toEqual([]);
    expect(jobs()).toEqual([]);
  });

  it("blocks scheduling when another inbound overtakes the reply receipt", async () => {
    const fixture = recontactFixture("公司在哪？");
    mockAgentReply({ messages: [{ type: "text", content: "在陈村上班。" }], followup: workFollowup });
    const body = (await fixture.chat()).json();
    expect(anchors()).toHaveLength(1);
    fixture.recordInbound("457", "我晚点再联系你。");
    expect((await fixture.delivery(body.trace_id, "sent")).statusCode).toBe(200);
    expect(jobs()).toEqual([]);
  });

  it("does not replace a disabled stage with another enabled rule", async () => {
    const fixture = recontactFixture("在哪里上班？");
    app.db.prepare("UPDATE recontact_rules SET enabled=0 WHERE position_id=? AND stage='interview_invite'").run(positionId);
    const messages = [{ type: "text", content: "在陈村基地上班。方便过来面试吗？" }];
    mockAgentReply({ messages, followup: { ...workFollowup, stage: "interview_invite" } });
    expect((await fixture.chat()).json()).toMatchObject({ ok: true, reply: { messages } });
    expect(anchors()).toEqual([]);
  });

  it.each(["【图片:现场图.jpg】", "【视频:现场视频.mp4】"])("does not treat a legacy inline media reply as fully verifiable: %s", async (media) => {
    const fixture = recontactFixture("公司在哪？");
    const messages = [{ type: "text", content: `在陈村基地上班。${media}` }];
    mockAgentReply({ messages, followup: workFollowup });
    const body = (await fixture.chat()).json();
    expect(body).toMatchObject({ ok: true, reply: { messages } });
    expect((await fixture.delivery(body.trace_id, "sent")).statusCode).toBe(200);
    expect(anchors()).toEqual([]);
    expect(jobs()).toEqual([]);
  });

  it("keeps unreadable model metadata in the admin diagnostics", async () => {
    const fixture = recontactFixture("公司在哪？");
    process.env.AGENT_LLM_API_KEY = "fixture-only";
    const raw = '{"followup":内部判定}';
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ choices: [{ message: { content: raw } }] })));
    const device = (await fixture.chat()).json();
    expect(device).toMatchObject({ ok: false, code: "bad_json" });
    expect(device).not.toHaveProperty("raw");
    expect(device.error).not.toContain("内部判定");
    const diagnostic = await app.inject({ method: "POST", url: "/api/v1/agent/chat", headers: admin,
      payload: { position_id: positionId, text: "公司在哪？" } });
    expect(diagnostic.json()).toMatchObject({ ok: false, code: "bad_json", raw });
    expect(anchors()).toEqual([]);
  });

  it("同文件的停用记录不阻止本岗位已启用视频，明确要实拍时不代发通用图", async () => {
    const fixture = recontactFixture("有车间视频和本厂宿舍实拍照片吗？工资多少？");
    const add = app.db.prepare("INSERT INTO media_assets(name,kind,storage_path,sha256,position_id,status) VALUES (?,?,?,?,?,?)");
    add.run("外厂宿舍.jpg", "image", "d.jpg", "d".repeat(64), 0, "enabled");
    add.run("旧岗位车间.mp4", "video", "v.mp4", "a".repeat(64), 0, "disabled");
    add.run("副本.mp4", "video", "copy.mp4", "a".repeat(64), positionId, "enabled");
    mockAgentReply({ messages: [
      { type: "text", content: "22元/小时。刚给你发了车间参观的视频，你看看收到没？宿舍和饭堂的图我这边再试着发一次～" },
      { type: "image", name: "外厂宿舍.jpg" }, { type: "video", name: "副本.mp4" },
    ] });
    const result = (await fixture.chat({ ordered_reply: true })).json();
    expect(result.reply.messages).toEqual([{ type: "text", content: "22元/小时。" }, {type:"video", name:"副本.mp4"}]);
    const session = app.db.prepare("SELECT context_json FROM agent_session WHERE session_key=?").get(fixture.contact);
    expect(String(session?.context_json)).not.toMatch(/刚给你发|外厂宿舍|旧岗位车间/);
  });

  function addRecruitmentMedia() {
    const add = app.db.prepare("INSERT INTO media_assets(name,kind,storage_path,sha256,position_id,status) VALUES (?,?,?,?,?,?)");
    add.run("地铁宿舍.jpg", "image", "room.jpg", "a".repeat(64), 0, "enabled");
    add.run("饭堂伙食.jpg", "image", "food.jpg", "b".repeat(64), 0, "enabled");
    add.run("raw.mp4", "video", "work.mp4", "c".repeat(64), positionId, "enabled");
    add.run("宿舍旧视频.mp4", "video", "old.mp4", "d".repeat(64), positionId, "disabled");
    add.run("外厂宿舍.mp4", "video", "other.mp4", "e".repeat(64), positionId + 10, "enabled");
    return add;
  }

  it.each([
    ["住宿的话，能给我安排下铺嘛？\n宿舍发个视频给我看看", ["地铁宿舍.jpg"]],
    ["那宿舍环境呢", ["地铁宿舍.jpg"]],
    ["工作环境是怎么样的", ["raw.mp4"]],
    ["车间环境怎么样啊？", ["raw.mp4"]],
    ["宿舍环境是什么样的？", ["地铁宿舍.jpg"]],
    ["宿舍怎么样\n可以发个视频给我看看吗", ["地铁宿舍.jpg"]],
    ["工作视频不用了，宿舍照片发一张", ["地铁宿舍.jpg"]],
    ["住宿可以安排下铺吗，发个工作视频", ["raw.mp4"]],
    ["有宿舍和工作视频吗", ["地铁宿舍.jpg", "raw.mp4"]],
    ["工作和宿舍视频发一下", ["地铁宿舍.jpg", "raw.mp4"]],
    ["有住宿环境工作视频这些的吗\n有的话可以发几个我看看", ["地铁宿舍.jpg", "raw.mp4"]],
    ["有车间视频和宿舍照片吗？工资多少？", ["地铁宿舍.jpg", "raw.mp4"]],
    ["发一下饭堂照片", ["饭堂伙食.jpg"]],
  ] as const)("按请求分别选取公用参考图和本岗位视频 %s", async (input, names) => {
    const fixture = recontactFixture(input);
    addRecruitmentMedia();
    mockAgentReply({ messages: [
      { type: "text", content: "22元/小时。这是咱们厂的宿舍实拍。这个岗位的现场图片或视频还需要核实。" },
      { type: "image", name: "地铁宿舍.jpg" }, { type: "image", name: "地铁宿舍.jpg" },
      { type: "video", name: "raw.mp4" },
    ] });
    const { reply } = (await fixture.chat({ ordered_reply: true })).json();
    expect(reply.messages.slice(1).map((item: { name: string }) => item.name)).toEqual(names);
    expect(reply.messages[0].content).toContain("22元");
    if (names.some(name => name.endsWith(".jpg"))) expect(reply.messages[0].content).toContain("参考");
    expect(reply.messages[0].content).not.toMatch(/咱们厂|核实|已发|查收/);
    if (/宿舍.*视频/.test(input)) expect(reply.messages[0].content).toContain("暂无宿舍视频");
  });

  it("客户问工作环境时保留岗位视频，模型误判为确认面试也不能覆盖本轮问题", async () => {
    const fixture = recontactFixture("工作环境是怎么样的");
    addRecruitmentMedia();
    mockAgentReply({
      messages: [{ type: "text", content: "面试已确认。" }],
      interview: { date: "2099-12-21", time: "12:30", confirmed: true },
    });
    const { reply } = (await fixture.chat({ ordered_reply: true })).json();
    expect(reply.messages).toContainEqual({ type: "video", name: "raw.mp4" });
    expect(reply.messages[0].content).toMatch(/工作|车间/);
    expect(reply.messages[0].content).not.toMatch(/面试|报名/);
    expect(reply.interview.confirmed).toBe(false);
  });

  it("宿舍有专属视频时优先使用，工作视频独立保留", async () => {
    const fixture = recontactFixture("宿舍视频和工作视频都发一下");
    addRecruitmentMedia().run("本厂宿舍.mp4", "video", "room.mp4", "f".repeat(64), positionId, "enabled");
    mockAgentReply({ messages: [{ type: "text", content: "可以的。" }] });
    const { reply } = (await fixture.chat()).json();
    expect(reply.messages.slice(1)).toEqual([
      { type: "video", name: "本厂宿舍.mp4" }, { type: "video", name: "raw.mp4" },
    ]);
  });

  it("接着上一句宿舍问题要照片，使用启用的参考图", async () => {
    const fixture = recontactFixture("宿舍几人间");
    addRecruitmentMedia();
    fixture.recordInbound("457", "有照片吗\n能看看不");
    mockAgentReply({ messages: [{ type: "text", content: "这个岗位的现场图片或视频还需要核实。" }] });
    const { reply } = (await fixture.chat({ text: "有照片吗\n能看看不", turn_id: "457" })).json();
    expect(reply.messages).toEqual([
      { type: "text", content: expect.stringContaining("宿舍参考图") },
      { type: "image", name: "地铁宿舍.jpg" },
    ]);
  });

  it.each(["宿舍几人间", "不用发宿舍照片了", "宿舍视频收到了", "宿舍只要视频，不要照片", "能视频面试吗", "宿舍有监控视频吗",
    "工作视频看完了", "宿舍的照片挺好的", "工作视频发一下，算了不用了", "我拍了宿舍视频", "上班要带照片吗", "宿舍发个视频，不要参考图"])(
    "公用素材不能触发无关或拒绝的请求 %s", async input => {
      const fixture = recontactFixture(input);
      addRecruitmentMedia();
      mockAgentReply({ messages: [{ type: "text", content: "好的。" }] });
      const { reply } = (await fixture.chat()).json();
      expect(reply.messages.filter((item: { type: string }) => item.type !== "text")).toEqual([]);
    },
  );

  it("工作视频和宿舍照片分开发来时只选各自所需的素材", async () => {
    const fixture = recontactFixture("发个工作视频");
    addRecruitmentMedia();
    mockAgentReply({ messages: [{ type: "text", content: "可以。" }] });
    const first = (await fixture.chat()).json().reply;
    expect(first.messages.slice(1)).toEqual([{ type: "video", name: "raw.mp4" }]);
    fixture.recordInbound("457", "那宿舍有图吗");
    const second = (await fixture.chat({ text: "那宿舍有图吗", turn_id: "457" })).json().reply;
    expect(second.messages.slice(1)).toEqual([{ type: "image", name: "地铁宿舍.jpg" }]);
  });

  it.each([
    ["有工作视频吗？", true], ["发个车间视频", true], ["不用发工作视频了", false],
    ["有宿舍视频吗？", false], ["能视频面试吗", false], ["收到视频了", false],
  ])("只有一个岗位工作视频时按本轮意图选取 %s", async (input, send) => {
    const fixture = recontactFixture(input);
    const insert = app.db.prepare("INSERT INTO media_assets(name,kind,storage_path,sha256,position_id,status) VALUES (?,'video',?,?,?,?)");
    insert.run("停用车间.mp4", "old.mp4", "b".repeat(64), positionId, "disabled");
    insert.run("raw.mp4", "raw.mp4", "b".repeat(64), positionId, "enabled");
    mockAgentReply({messages:[{type:"text",content:"这个岗位的现场图片或视频还需要核实。"}]});
    const result = (await fixture.chat({ordered_reply:true})).json();
    expect(result.reply.messages.filter((item:{type:string})=>item.type==="video"))
      .toEqual(send ? [{type:"video", name:"raw.mp4"}] : []);
    if (send) expect(result.reply.messages[0].content).not.toMatch(/核实|面试说明/);
  });

  it("干活的视频按工作现场选取，发送前保留食宿回答并去掉已发断言", async () => {
    const fixture = recontactFixture("有干活的视频吗 吃饭全免费吗");
    app.db.prepare("INSERT INTO media_assets(name,kind,storage_path,sha256,position_id,status) VALUES ('raw.mp4','video','raw.mp4',?,?,'enabled')")
      .run("a".repeat(64), positionId);
    mockAgentReply({messages:[{type:"text",content:"干活的视频就是刚才发的那条车间视频，你再刷新看看；饭和汤免费续。"}]});
    const result = (await fixture.chat({ordered_reply:true})).json();
    expect(result.reply.messages).toEqual([{type:"text",content:"饭和汤免费续。"}, {type:"video",name:"raw.mp4"}]);
  });

  it.each([true, false])("工作视频缺失时移除面试视频承诺，保留其余回答，带附件 %s", async (attached) => {
    const fixture = recontactFixture("有工作视频吗？工资多少？");
    app.db.prepare("INSERT INTO media_assets(name,kind,storage_path,sha256,position_id) VALUES (?,?,?,?,?)")
      .run("面试说明.mp4", "video", "intro.mp4", "c".repeat(64), positionId);
    mockAgentReply({ messages: [
      { type: "text", content: "22元/小时。有的，这是咱们这个岗位的面试说明视频，你先看下车间环境和岗位情况~" },
      ...(attached ? [{ type: "video", name: "面试说明.mp4" }] : []),
    ] });
    const result = (await fixture.chat({ ordered_reply: true })).json();
    expect(result.reply.messages).toEqual([{ type: "text", content: "22元/小时。这个岗位的现场图片或视频还需要核实。" }]);
    const session = app.db.prepare("SELECT context_json FROM agent_session WHERE session_key=?").get(fixture.contact);
    expect(String(session?.context_json)).not.toMatch(/面试说明视频|面试说明.mp4|有的，这是/);
  });

  it("当前岗位的素材仍可发送，回执前不声称客户已收到", async () => {
    const fixture = recontactFixture("宿舍照片没收到");
    app.db.prepare("INSERT INTO media_assets(name,kind,storage_path,sha256,position_id) VALUES (?,?,?,?,?)")
      .run("本岗宿舍.jpg", "image", "img.jpg", "b".repeat(64), positionId);
    mockAgentReply({ messages: [{ type: "text", content: "重新发你了，往上翻看一下" }, { type: "image", name: "本岗宿舍.jpg" }] });
    expect((await fixture.chat({ ordered_reply: true })).json().reply.messages).toEqual([
      { type: "text", content: "这是这个岗位的现场资料。" }, { type: "image", name: "本岗宿舍.jpg" },
    ]);
  });

  it("上下文把岗位事实整理成 facts，空字段不出现", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/v1/agent/context?position_id=${positionId}`,
      headers: admin,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.facts).toMatchObject({ job_title: "地铁安检员", wage_text: "22元/小时", place: "陈村基地" });
    // data_json 里没写的键不能凭空出现
    expect(body.facts.interview_time).toBeUndefined();
    expect(body.opening).toEqual([]);
    expect(body.llm.configured).toBe(false);
  });

  it("only plans images and video when the model adopts the unique matched FAQ", async () => {
    process.env.AGENT_LLM_API_KEY = "fixture-only";
    const sha = "b".repeat(64);
    const insert = app.db.prepare("INSERT INTO media_assets(name,kind,storage_path,sha256,bytes,status,position_id) VALUES (?,?,?,?,1,'enabled',?) RETURNING id");
    const video = insert.get("现场.mp4", "video", "b.mp4", sha, positionId) as { id: number };
    const picture = insert.get("现场.png", "image", "b.png", sha, 0) as { id: number };
    const answer = "请看现场实拍。";
    const faq = await app.inject({ method: "POST", url: "/api/v1/kb-faqs", headers: admin, payload: {
      question: "现场什么样？", answer, keywords: ["实拍"], media: [`asset:${video.id}:${sha}`, `asset:${picture.id}:${sha}`],
      scope_level: "position", scope_position_id: positionId,
    } });
    expect(faq.statusCode).toBe(201);
    let modelAnswer = answer;
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ model: "deepseek-chat", choices: [{ message: {
      content: JSON.stringify({ messages: [{ type: "text", content: modelAnswer }] }),
    } }] })));
    try {
      const preview = async () => (await app.inject({ method: "POST", url: "/api/v1/agent/chat", headers: admin,
        payload: { position_id: positionId, text: "实拍", preview: true } })).json();
      const adopted = await preview();
      expect(adopted.reply.faq).toMatchObject({ id: faq.json().id });
      expect(adopted.reply.messages.map((message: { type: string }) => message.type)).toEqual(["text", "image", "video"]);
      modelAnswer = "请先确认你想看的地点。";
      expect((await preview()).reply).not.toHaveProperty("faq");
      modelAnswer = answer;
      app.db.prepare("UPDATE media_assets SET status='disabled' WHERE id=?").run(video.id);
      expect((await preview()).reply.messages).toEqual([{ type:"text", content:answer }]);
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([
    { label: "both capabilities", capabilities: { faq_media: true, ordered_reply: true }, mediaExpected: true },
    { label: "legacy client", capabilities: {}, mediaExpected: false },
    { label: "FAQ capability only", capabilities: { faq_media: true }, mediaExpected: false },
    { label: "ordered capability only", capabilities: { ordered_reply: true }, mediaExpected: false },
  ])("negotiates scoped FAQ image and video over device-authenticated Agent chat: $label", async ({ capabilities, mediaExpected }) => {
    process.env.AGENT_LLM_API_KEY = "fixture-only";
    const code = "agent-faq-device";
    app.db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES ('问答测试设备','enabled',?)")
      .run(JSON.stringify({ device_code: code, position_id: positionId }));
    const bridge = new DeviceBridgeStore(app.db);
    const device = { authorization: `Bearer ${bridge.pair(code)}` };
    bridge.heartbeat(code, "online", "test-account");
    const sha = "e".repeat(64);
    const insert = app.db.prepare("INSERT INTO media_assets(name,kind,storage_path,sha256,bytes,status,position_id) VALUES (?,?,?,?,1,'enabled',?) RETURNING id");
    const picture = insert.get("岗位现场.jpg", "image", "e.jpg", sha, positionId) as { id: number };
    const video = insert.get("岗位现场.mp4", "video", "e.mp4", sha, positionId) as { id: number };
    const answer = "请看这个岗位的现场实拍。";
    const faq = await app.inject({ method: "POST", url: "/api/v1/kb-faqs", headers: admin, payload: {
      question: "现场实拍", answer, scope_level: "position", scope_position_id: positionId,
      media: [`asset:${video.id}:${sha}`, `asset:${picture.id}:${sha}`],
    } });
    expect(faq.statusCode).toBe(201);
    const model = vi.fn(async () => new Response(JSON.stringify({ model: "deepseek-chat", choices: [{ message: {
      content: JSON.stringify({ messages: [{ type: "text", content: answer }] }),
    } }] })));
    vi.stubGlobal("fetch", model);
    try {
      const response = await app.inject({ method: "POST", url: "/api/v1/agent/chat", headers: device,
        payload: { device_code: code, session_key: "S:test-account_faq", text: "现场实拍", ...capabilities } });
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.ok).toBe(true);
      if (mediaExpected) {
        expect(body.reply.faq).toEqual({ id: faq.json().id, question: "现场实拍" });
        expect(body.reply.messages).toEqual([
          { type: "text", content: answer },
          { type: "image", name: `dify-asset-${picture.id}-${sha}.jpg`, content: "图片 · 岗位现场.jpg" },
          { type: "video", name: `dify-asset-${video.id}-${sha}.mp4`, content: "视频 · 岗位现场.mp4" },
        ]);
        expect(body.reply.delays_before_ms).toHaveLength(3);
        expect(body.reply.delays_before_ms[0]).toBe(0);
        const validateMedia = (headers = device) => app.inject({ method: "POST",
          url: "/api/v1/agent/faq-media/validate", headers, payload: { device_code: code,
            trace_id: body.trace_id, session_key: "S:test-account_faq", name: body.reply.messages[1].name } });
        expect((await validateMedia()).json()).toEqual({ ok: true });
        const otherCode = "other-faq-device";
        app.db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES ('另一个设备','enabled',?)")
          .run(JSON.stringify({ device_code: otherCode, position_id: positionId }));
        expect((await validateMedia({ authorization: `Bearer ${bridge.pair(otherCode)}` })).statusCode).toBe(403);
        app.db.prepare("UPDATE media_assets SET status='disabled' WHERE id=?").run(picture.id);
        expect((await validateMedia()).statusCode).toBe(409);
        app.db.prepare("UPDATE media_assets SET status='enabled' WHERE id=?").run(picture.id);
        app.db.prepare("UPDATE kb_faq SET status='disabled' WHERE id=?").run(faq.json().id);
        expect((await validateMedia()).statusCode).toBe(409);
      } else {
        expect(body.reply.messages).toEqual([{ type: "text", content: answer }]);
        expect(body.reply).not.toHaveProperty("faq");
        expect(body.reply).not.toHaveProperty("delays_before_ms");
      }
      expect(model).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it("city defaults are copied once to new position facts read by the agent", async () => {
    const city = await app.inject({
      method: "POST",
      url: "/api/v1/cities",
      headers: admin,
      payload: {
        city_name: "模板测试城",
        salary: { raw: "22元/小时，综合月薪6500元" },
        work_hours: { raw: "两班倒，每天工作10小时" },
        requirements: { raw: "年龄18-40岁，身体健康" },
        social_insurances: "转正后缴纳五险",
        interview: { time: "周一至周六上午", location: "测试招聘点" },
      },
    });
    expect(city.statusCode).toBe(200);

    const created = await app.inject({
      method: "POST",
      url: "/api/v1/service-positions",
      headers: admin,
      payload: {
        position_name: "模板岗位",
        city_id: city.json().id,
        age_range: "",
        address: "",
        interview_time: "",
        base_sections: { salary_detail: "", work_hours: "", requirements: "" },
      },
    });
    expect(created.statusCode).toBe(200);

    const context = await app.inject({
      method: "GET",
      url: `/api/v1/agent/context?position_id=${created.json().id}`,
      headers: admin,
    });
    expect(context.statusCode).toBe(200);
    expect(context.json().facts).toMatchObject({
      wage_text: "22元/小时，综合月薪6500元",
      hours_text: "两班倒，每天工作10小时",
      basic_requirements: "年龄18-40岁，身体健康",
      welfare_text: "转正后缴纳五险",
      interview_time: "周一至周六上午",
      interview_address: "测试招聘点",
    });
  });

  it("maps existing position form fields into the agent fact card", async () => {
    const updated = await app.inject({
      method: "PUT",
      url: `/api/v1/service-positions/${positionId}`,
      headers: admin,
      payload: {
        age_range: "18-38岁",
        height_require: "男170cm以上",
        accommodation: "包住，水电平摊",
        address: "广州市番禺区招聘点",
        base_sections: {
          salary_detail: "底薪3000元，综合月薪6500元",
          work_hours: "两班倒，每天10小时",
          requirements: "身体健康，无犯罪记录",
          work_content: "地铁站安全检查",
          dorm_env: "宿舍4人间，空调热水器齐全",
        },
      },
    });
    expect(updated.statusCode).toBe(200);

    const context = await app.inject({
      method: "GET",
      url: `/api/v1/agent/context?position_id=${positionId}`,
      headers: admin,
    });
    expect(context.json().facts).toMatchObject({
      age_text: "18-38岁",
      height_text: "男170cm以上",
      welfare_text: "包住，水电平摊",
      place: "广州市番禺区招聘点",
      wage_text: "底薪3000元，综合月薪6500元",
      hours_text: "两班倒，每天10小时",
      basic_requirements: "身体健康，无犯罪记录",
      job_content: "地铁站安全检查",
      additional_info: expect.stringContaining("宿舍4人间，空调热水器齐全"),
    });

    const dry = await app.inject({
      method: "POST",
      url: "/api/v1/agent/chat",
      headers: admin,
      payload: { position_id: positionId, text: "面试在哪里", dry: true },
    });
    expect(dry.json().messages[0].content).toContain("- 面试地址（interview_address）：广州市番禺区招聘点");
    expect(dry.json().messages[0].content).toContain("- 基本招聘要求（basic_requirements）：身体健康，无犯罪记录");
  });

  it("blocks live replies from a disabled position while allowing dry QA", async () => {
    await app.inject({
      method: "PUT",
      url: `/api/v1/service-positions/${positionId}`,
      headers: admin,
      payload: { is_active: false },
    });
    const live = await app.inject({
      method: "POST",
      url: "/api/v1/agent/chat",
      headers: admin,
      payload: { position_id: positionId, text: "多少钱" },
    });
    expect(live.statusCode).toBe(409);
    expect(live.json().detail).toContain("已停用");
    const dry = await app.inject({
      method: "POST",
      url: "/api/v1/agent/chat",
      headers: admin,
      payload: { position_id: positionId, text: "多少钱", dry: true },
    });
    expect(dry.statusCode).toBe(200);
  });

  it("does not return opening messages for a disabled position", async () => {
    const deviceCode = "opening-disabled-test";
    app.db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES ('测试设备','enabled',?)")
      .run(JSON.stringify({ device_code: deviceCode, position_id: positionId }));
    app.db.prepare("INSERT INTO position_opening(position_id,seq,kind,content) VALUES (?,1,'text','欢迎了解岗位')")
      .run(positionId);

    const enabled = await app.inject({
      method: "GET",
      url: `/api/v1/agent/opening?device_code=${deviceCode}`,
      headers: admin,
    });
    expect(enabled.json().items).toHaveLength(1);

    await app.inject({
      method: "PUT",
      url: `/api/v1/service-positions/${positionId}`,
      headers: admin,
      payload: { is_active: false },
    });
    const disabled = await app.inject({
      method: "GET",
      url: `/api/v1/agent/opening?device_code=${deviceCode}`,
      headers: admin,
    });
    expect(disabled.json()).toMatchObject({ position_id: positionId, persona: "", items: [], detail: "岗位已停用" });
  });

  // 账号级急停（agent_account_controls.paused）只拦 /agent/chat 是不够的：
  // 固定开场是客户端拿着这份清单自己发的，不经过 chat。这里锁死「急停后一条开场都不下发」。
  it("stops handing out the opening list while the account is paused", async () => {
    const deviceCode = "opening-paused-test";
    app.db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES ('测试设备','enabled',?)")
      .run(JSON.stringify({ device_code: deviceCode, position_id: positionId }));
    app.db.prepare("INSERT INTO position_opening(position_id,seq,kind,content) VALUES (?,1,'text','欢迎了解岗位')")
      .run(positionId);

    const before = await app.inject({ method: "GET", url: `/api/v1/agent/opening?device_code=${deviceCode}`, headers: admin });
    expect(before.json().items).toHaveLength(1);
    expect(before.json().paused).toBeUndefined();

    const now = Date.now();
    app.db.prepare(`INSERT INTO agent_account_controls(device_code,tenant_id,paused,paused_at,resumed_at,updated_by,updated_at)
      VALUES (?,?,1,?,NULL,'test',?)`).run(deviceCode, 1, now, now);

    const paused = await app.inject({ method: "GET", url: `/api/v1/agent/opening?device_code=${deviceCode}`, headers: admin });
    expect(paused.json()).toMatchObject({ position_id: positionId, persona: "", items: [], paused: true });
    expect(paused.json().detail).toContain("已暂停");

    // 恢复后开场清单必须原样回来：急停不能把客户的开场永久吃掉。
    app.db.prepare("UPDATE agent_account_controls SET paused=0,paused_at=NULL WHERE device_code=?").run(deviceCode);
    const resumed = await app.inject({ method: "GET", url: `/api/v1/agent/opening?device_code=${deviceCode}`, headers: admin });
    expect(resumed.json().items).toHaveLength(1);
  });

  it("uses only applicable enabled FAQ knowledge and renders facts in dry QA", async () => {
    const insert = (scope: string, pid: number | null, question: string, answer: string, status = 'enabled') => {
      app.db.prepare("INSERT INTO kb_faq(tenant_id,scope_level,scope_position_id,question,answer,keywords,media,status) VALUES (1,?,?,?,?, '[]','[]',?)")
        .run(scope, pid, question, answer, status);
    };
    insert('global', null, '工资多少', '{wage_text}');
    insert('global', null, '怎么称呼', '叫我陈姐就好');
    insert('global', null, '旧错误工资', '工资999元');
    insert('position', positionId, '集合后做什么', '到岗先联系带队老师');
    const other = app.db.prepare("INSERT INTO service_positions(position_name) VALUES ('另一个岗位') RETURNING id").get() as { id: number };
    insert('position', other.id, '其他岗位', '另一个厂的秘密答案');
    insert('position', positionId, '停用答案', '此答案不能发送', 'disabled');
    insert('global', null, '缺失字段', '{height_text}');
    const res = await app.inject({ method: 'POST', url: '/api/v1/agent/chat', headers: admin,
      payload: { position_id: positionId, text: '工资多少', dry: true } });
    expect(res.statusCode).toBe(200);
    expect(res.json().knowledge).toEqual(expect.arrayContaining([
      expect.objectContaining({ question: '工资多少', answer: '22元/小时' }),
      expect.objectContaining({ question: '集合后做什么', answer: '到岗先联系带队老师' }),
    ]));
    const prompt = res.json().messages[0].content;
    expect(prompt).toContain('叫我陈姐就好');
    expect(prompt).toContain('到岗先联系带队老师');
    for (const forbidden of ['另一个厂的秘密答案', '工资999元', '此答案不能发送', '缺失字段']) expect(prompt).not.toContain(forbidden);
  });

  it('requires admin for generated previews and never accepts a live session for preview', async () => {
    const res = await app.inject({method:'POST',url:'/api/v1/agent/chat',headers:admin,
      payload:{position_id:positionId,text:'你好',preview:true,session_key:'real-customer'}});
    expect(res.statusCode).toBe(422);
    expect(res.json().detail).toContain('模拟');
  });

  it('generates a preview without recording a session, archive or send command', async () => {
    process.env.AGENT_LLM_API_KEY = 'local-test-placeholder';
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({model:'deepseek-chat',choices:[{message:{content:JSON.stringify({
      messages:[{type:'text',content:'先联系带队老师'}],capture:{name:'测试',phone:'13800000000'},
      interview:{date:'2026-12-01',time:'10:00',confirmed:true},handoff:false,done:false,
    })}}]}),{status:200}));
    const count = (table:string) => (app.db.prepare(`SELECT COUNT(*) n FROM ${table}`).get() as {n:number}).n;
    const tables=['agent_session','agent_archive','bridge_commands'];
    const before=tables.map(count);
    try {
      const res=await app.inject({method:'POST',url:'/api/v1/agent/chat',headers:admin,
        payload:{position_id:positionId,text:'集合后做什么',preview:true}});
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ok:true,preview:true,reply:{messages:[{type:'text',content:'先联系带队老师'}]}});
      expect(tables.map(count)).toEqual(before);
    } finally { vi.unstubAllGlobals(); }
  });

  it("非管理员读不到上下文，也调不了对话", async () => {
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/v1/agent/context?position_id=${positionId}`,
          headers: customer,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/agent/chat",
          headers: customer,
          payload: { position_id: positionId, text: "多少钱" },
        })
      ).statusCode,
    ).toBe(403);
  });

  it("dry 模式不调模型，返回 system + 历史 + 当前这句", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/agent/chat",
      headers: admin,
      payload: {
        position_id: positionId,
        text: "有没有夜班",
        dry: true,
        history: [
          { role: "customer", text: "多少钱一小时" },
          { role: "agent", text: "22 一小时" },
        ],
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.dry).toBe(true);
    expect(body.messages[0].role).toBe("system");
    // 事实必须真的进了 system，而不是只在接口响应里
    expect(body.messages[0].content).toContain("22元/小时");
    expect(body.messages[1]).toEqual({ role: "user", content: "多少钱一小时" });
    expect(body.messages[2].role).toBe("assistant");
    // assistant 历史装回完整 JSON 信封（与输出规范同构：含 capture/interview
    // 占位，模型才不会把字段丢掉）
    expect(body.messages[2].content).toBe(
      JSON.stringify({
        messages: [{ type: "text", content: "22 一小时" }],
        capture: {},
        interview: {},
        handoff: false,
        done: false,
      }),
    );
    expect(body.messages[3]).toEqual({ role: "user", content: "有没有夜班" });
  });

  it("dry prompt 包含可用素材和完整面试事实，不混入其他岗位素材", async () => {
    const interviewFacts = {
      interview_time_text: "周一至周六上午9点到下午4点，周日休息",
      interview_address: "深圳测试基地一楼面试室",
      interview_material: "携带身份证和无犯罪证明",
      basic_requirements: "身体健康，无外露纹身",
      onboarding_notes: "面试通过后统一安排住宿",
    };
    app.db.prepare("UPDATE service_positions SET data_json=? WHERE id=?")
      .run(JSON.stringify({ wage_text: "22元/小时", ...interviewFacts }), positionId);
    const otherPosition = app.db.prepare("INSERT INTO service_positions(position_name,status) VALUES (?,?) RETURNING id")
      .get("其他城市安检员", "enabled") as { id: number };
    const addMedia = app.db.prepare(`INSERT INTO media_assets(name,kind,storage_path,sha256,position_id,status)
      VALUES (?,?,?,?,?,?)`);
    for (const [name, kind] of [["通用工作照片.jpg", "image"], ["通用宿舍照片.jpg", "image"], ["通用安检视频.mp4", "video"]]) {
      addMedia.run(name, kind, `test/${name}`, "test-sha", 0, "enabled");
    }
    addMedia.run("深圳专属面试地点.jpg", "image", "test/shenzhen.jpg", "test-sha", positionId, "enabled");
    addMedia.run("深圳专属面试说明.mp4", "video", "test/shenzhen.mp4", "test-sha", positionId, "enabled");
    addMedia.run("其他岗位面试地点.jpg", "image", "test/other.jpg", "test-sha", Number(otherPosition.id), "enabled");
    addMedia.run("已停用通用图片.jpg", "image", "test/disabled.jpg", "test-sha", 0, "disabled");

    const response = await app.inject({
      method: "POST", url: "/api/v1/agent/chat", headers: admin,
      payload: { position_id: positionId, session_key: "S:dry-full-facts", text: "发下宿舍和面试地点图，什么时候面试？", dry: true },
    });
    expect(response.statusCode).toBe(200);
    const result = response.json();
    expect(result.dry).toBe(true);
    expect(result.facts).toMatchObject({
      ...interviewFacts,
      media_catalog: "通用工作照片.jpg、通用宿舍照片.jpg、通用安检视频.mp4",
      interview_address_image: "深圳专属面试地点.jpg",
      interview_video: "深圳专属面试说明.mp4",
    });
    const systemPrompt = result.messages[0].content as string;
    for (const [field, value] of Object.entries({
      ...interviewFacts,
      media_catalog: result.facts.media_catalog,
      interview_address_image: result.facts.interview_address_image,
      interview_video: result.facts.interview_video,
    })) {
      expect(systemPrompt).toContain(`（${field}）：${value}`);
    }
    expect(systemPrompt).not.toContain("其他岗位面试地点.jpg");
    expect(systemPrompt).not.toContain("已停用通用图片.jpg");
    expect(app.db.prepare("SELECT COUNT(*) AS n FROM agent_session").get()).toEqual({ n: 0 });
  });

  it("没配 key 时返回结构化失败，不抛 500", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/agent/chat",
      headers: admin,
      payload: { position_id: positionId, text: "多少钱" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(false);
    expect(body.code).toBe("no_api_key");
    expect(String(body.error)).toContain("AGENT_LLM_API_KEY");
  });

  it("开场序列注入为 assistant 历史：客户问「第二条说的工资」时模型看得到", async () => {
    app.db
      .prepare(
        `INSERT INTO position_opening(position_id, seq, kind, content, media_name, delay_ms, status)
         VALUES (?,?,?,?,?,?,?)`,
      )
      .run(positionId, 1, "text", "招聘要求：男女不限，18-35岁", "", 2000, "enabled");
    app.db
      .prepare(
        `INSERT INTO position_opening(position_id, seq, kind, content, media_name, delay_ms, status)
         VALUES (?,?,?,?,?,?,?)`,
      )
      .run(positionId, 2, "image", "", "宿舍照片.jpg", 2000, "enabled");

    const res = await app.inject({
      method: "POST",
      url: "/api/v1/agent/chat",
      headers: admin,
      payload: { position_id: positionId, text: "你发的第二条是什么", dry: true },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    // system 之后紧跟开场序列（assistant JSON 信封），再才是当前这句
    expect(body.messages[1].role).toBe("assistant");
    expect(body.messages[1].content).toBe(
      JSON.stringify({
        messages: [{ type: "text", content: "招聘要求：男女不限，18-35岁" }],
        capture: {},
        interview: {},
        handoff: false,
        done: false,
      }),
    );
    expect(body.messages[2].role).toBe("assistant");
    expect(body.messages[2].content).toBe(
      JSON.stringify({
        messages: [{ type: "image", name: "宿舍照片.jpg" }],
        capture: {},
        interview: {},
        handoff: false,
        done: false,
      }),
    );
    expect(body.messages[3]).toEqual({ role: "user", content: "你发的第二条是什么" });
  });

  it("session_key 模式：上下文存服务端，成功后累积、失败不写", async () => {
    // 没配 key：失败不入会话
    const first = await app.inject({
      method: "POST",
      url: "/api/v1/agent/chat",
      headers: admin,
      payload: { position_id: positionId, session_key: "S:test-session", text: "多少钱" },
    });
    expect(first.json().ok).toBe(false);
    expect(
      app.db.prepare("SELECT COUNT(*) AS n FROM agent_session").get(),
    ).toEqual({ n: 0 });

    // dry 不写会话，但能看到当前（空）上下文
    const dry = await app.inject({
      method: "POST",
      url: "/api/v1/agent/chat",
      headers: admin,
      payload: { position_id: positionId, session_key: "S:test-session", text: "在吗", dry: true },
    });
    expect(dry.json().session_key).toBe("S:test-session");
    expect(
      app.db.prepare("SELECT COUNT(*) AS n FROM agent_session").get(),
    ).toEqual({ n: 0 });
  });

  it("session_key 绑到别的岗位时上下文重置，不串会话", async () => {
    app.db
      .prepare(
        "INSERT INTO agent_session(session_key, position_id, context_json, updated_at) VALUES (?,?,?,CURRENT_TIMESTAMP)",
      )
      .run(
        "S:other-pos",
        positionId + 1,
        JSON.stringify([{ role: "customer", text: "旧会话的这句话" }]),
      );
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/agent/chat",
      headers: admin,
      payload: { position_id: positionId, session_key: "S:other-pos", text: "你好", dry: true },
    });
    expect(res.statusCode).toBe(200);
    // 旧上下文不该出现：messages 里只有 system + 当前这句
    const body = res.json();
    expect(body.messages).toHaveLength(2);
    expect(body.messages[1]).toEqual({ role: "user", content: "你好" });
  });

  it("岗位不存在时 404", async () => {
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/agent/context?position_id=99999",
          headers: admin,
        })
      ).statusCode,
    ).toBe(404);
  });
});
