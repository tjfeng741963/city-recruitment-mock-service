import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";
import { DeviceBridgeStore } from "../src/modules/messaging/device-bridge.js";
import { appointmentDispatchState, noteAppointmentConfirmation, queueAppointmentDispatch, validRemarkTemplate } from "../src/modules/agent/appointment-dispatch.js";
import { queueDifyGroupNotification } from "../src/modules/dify/dify-group-notification.js";
import { queueDueRecontact, setRecontactDevice } from "../src/modules/recontact/recontact.js";

describe("confirmed appointment remark then group notice", () => {
  const code = "local-device-001", account = "1688858000000001", cid = `S:${account}_7881300000000002`;
  const priorityScenario = "runs the confirmed appointment's remark and notifications before an already queued reminder";
  let app: FastifyInstance, bridge: DeviceBridgeStore, admin: Record<string,string>, device: Record<string,string>, deviceId: number, position: number;
  let interviewDate: string;
  const call = (suffix: string, body: object = {}) => app.inject({ method: "POST", url: `/api/v1/bridge/devices/${code}/${suffix}`, headers: device, payload: body });
  const configure = (payload: object) => app.inject({ method: "PUT", url: `/api/v1/agent/devices/${deviceId}`, headers: admin, payload });
  const archive = (key = cid, confirmed = 1) => {
    app.db.prepare(`INSERT INTO agent_archive(session_key,position_id,name,phone,city,interview_date,interview_time,interview_confirmed)
      VALUES (?,?,'张三','13800138000','广州',?,'14:00',?)`).run(key,position,interviewDate,confirmed);
    noteAppointmentConfirmation(app.db, code, key);
    return key;
  };
  const claim = async () => (await call("claim?appointment=2")).json().command;
  const proof = (remark = "张三13800138000") => JSON.stringify({ account_id: account, conversation_id: cid, remark });
  const receipt = (cmd: {id:string;lease_token:string}, payload: object) => call("receipts", { command_id: cmd.id, lease_token: cmd.lease_token, ...payload });
  beforeEach(async ({ task }) => {
    if (task.name === priorityScenario) {
      // The bridge routes capture Date.now at server creation.
      vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-13T18:00:00+08:00"));
    }
    interviewDate = new Date(Date.now() + 86_400_000).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
    vi.stubEnv("REA_DATABASE_PATH", ":memory:");
    app = buildServer(); await app.ready();
    const login = await app.inject({method:"POST",url:"/api/v1/auth/login",payload:{username:"local-admin",password:"local-demo-only"}});
    admin = { authorization: `Bearer ${login.json().access_token}` };
    const pair = await app.inject({method:"POST",url:`/api/v1/bridge/devices/${code}/pair`,headers:admin});
    device = { authorization: `Bearer ${pair.json().device_token}` };
    bridge = new DeviceBridgeStore(app.db);
    await call("heartbeat",{state:"online",account_id:account});
    bridge.contact(code,cid,"小张");
    bridge.saveGroups(code,[{conv_id:"R:registration",name:"报名群"},{conv_id:"R:other",name:"另一个群"}],account);
    deviceId = Number(app.db.prepare("SELECT id FROM agent_devices WHERE json_extract(data_json,'$.device_code')=?").get(code)!.id);
    position = Number(app.db.prepare("SELECT id FROM service_positions WHERE status='enabled' LIMIT 1").get()!.id);
    const saved = await configure({group_chat:"R:registration",appointment_dispatch_enabled:true,appointment_remark_template:"{姓名}{手机号}"});
    expect(saved.statusCode,saved.body).toBe(200);
  });
  afterEach(async () => { await app.close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it(priorityScenario, async () => {
    const clock = vi.spyOn(Date,"now").mockReturnValue(Date.parse("2026-12-13T18:00:00+08:00"));
    try {
      expect((await configure({position_id:position,agent_position_id:position})).statusCode).toBe(200);
      bridge = new DeviceBridgeStore(app.db,()=>Date.now());
      bridge.heartbeat(code,"online",account);
      const claimShared = () => bridge.claim(code,"",true,true,false,true);
      expect(claimShared()).toBeNull();
      expect(setRecontactDevice(app.db,code,true,Date.now())).toBe(true);
      expect((await call("inbound",{event_id:cid+":1",contact_id:cid,nickname:"小张",content:"我确认参加面试"})).statusCode).toBe(200);
      app.db.prepare(`INSERT INTO agent_archive(session_key,position_id,name,phone,city,interview_date,interview_time,interview_confirmed)
        VALUES (?,?,'张三','13800138000','广州','2026-12-14','14:00',1)`).run(cid,position);
      app.db.prepare("INSERT INTO interview_reminder_rules(position_id,enabled,send_minute,template) VALUES (?,1,1080,'{姓名}，明天{面试时间}参加面试。')").run(position);
      queueDueRecontact(app.db,code,Date.now(),true);
      expect(app.db.prepare("SELECT status FROM bridge_commands WHERE kind='recontact'").get()?.status).toBe("queued");
      clock.mockReturnValue(Date.now()+1);
      noteAppointmentConfirmation(app.db,code,cid);
      expect(queueAppointmentDispatch(app.db,code,cid)).toBe(true);

      const remark = claimShared()!;
      expect(remark?.kind).toBe("appointment_remark");
      expect(claimShared()).toBeNull();
      bridge.receipt(code,remark.id,remark.lease_token,"succeeded",proof());
      const notifications = [claimShared()!,claimShared()!];
      expect(notifications.map(cmd=>cmd.kind).sort()).toEqual(["appointment_notice","group-notify"]);
      expect(claimShared()).toBeNull();
      for (const notification of notifications) {
        bridge.receipt(code,notification.id,notification.lease_token,"succeeded",notification.contact_id+":2");
      }
      expect(claimShared()).toMatchObject({kind:"recontact",content:"张三，明天14:00参加面试。"});
    } finally {
      clock.mockRestore();
    }
  });

  it("waits for explicit confirmation even when the model already supplied a date and time", async () => {
    vi.stubEnv("AGENT_LLM_API_KEY", "local-test-placeholder");
    await configure({position_id:position});
    app.db.prepare("UPDATE service_positions SET data_json=? WHERE id=?")
      .run(JSON.stringify({interview_time_text:"每天14:00面试"}),position);
    let confirmed = false;
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({model:"deepseek-chat",choices:[{message:{content:JSON.stringify({
      messages:[{type:"text",content:"好的"}],capture:{name:"张三",phone:"13800138000"},
      interview:{date:interviewDate,time:"14:00",confirmed},handoff:false,done:false,
    })}}]}),{status:200}));
    const chat = () => app.inject({method:"POST",url:"/api/v1/agent/chat",headers:device,
      payload:{device_code:code,position_id:position,session_key:cid,text:"明天14点"}});
    const pending = await chat(); expect(pending.statusCode,pending.body).toBe(200);
    expect(pending.json(),pending.body).toMatchObject({ok:true});
    expect(app.db.prepare("SELECT interview_confirmed FROM agent_archive WHERE session_key=?").get(cid)).toMatchObject({interview_confirmed:0});
    expect(await claim()).toBeNull();
    confirmed = true;
    const booked = await chat(); expect(booked.json(),booked.body).toMatchObject({ok:true});
    expect((await claim())?.kind).toBe("appointment_remark");
    await chat();
    expect(app.db.prepare("SELECT COUNT(*) n FROM appointment_dispatch").get()).toMatchObject({n:1});
  });

  it.each([[true, false], [false, false], [true, true], [false, true]])("handles acknowledgement of a delivered window (matches configuration: %s, separated instructions: %s)", async (matching, separated) => {
    vi.stubEnv("AGENT_LLM_API_KEY", "local-test-placeholder");
    await configure({position_id:position,appointment_dispatch_enabled:false});
    const point = {name:"正门",address:"工厂正门集合点",lng:113.3,lat:23.1};
    app.db.prepare("UPDATE service_positions SET data_json=? WHERE id=?")
      .run(JSON.stringify({interview_time:matching?"每天12:00-12:30":"每天13:00-13:30",interview_points:[point]}),position);
    app.db.prepare("INSERT INTO agent_archive(session_key,position_id,name,phone,interview_date,interview_time) VALUES (?,?,'张三','13800138000',?,'12:00')")
      .run(cid,position,interviewDate);
    const prompt = separated
      ? `面试安排：${interviewDate}下午12点到12点半准时到厂里看车间面试，到了厂门口直接给我发信息。记得带上身份证，别穿拖鞋凉鞋短裤背心。这个面试点你确认能到吗？`
      : `最近一场面试是${interviewDate}下午12点到12点半，你看这天方便过来吗？`;
    app.db.prepare("INSERT INTO agent_session(session_key,position_id,context_json) VALUES (?,?,?)")
      .run(cid,position,JSON.stringify([{role:"agent",reply:{messages:[{type:"text",content:prompt}]}}]));
    bridge.observeOutbound(code,`${cid}:10`,cid,prompt,"小张");
    const model = vi.fn(async () => new Response(JSON.stringify({choices:[{message:{content:'{"skip":true}'}}]})));
    vi.stubGlobal("fetch",model);
    const chat = () => app.inject({method:"POST",url:"/api/v1/agent/chat",headers:device,
      payload:{device_code:code,session_key:cid,text:"好的，可以",turn_id:"20",ordered_reply:true,durable_appointment_delivery:true}});
    const result=(await chat()).json();
    expect(result).toMatchObject({ok:true,archive:{interview_confirmed:matching},reply:{skip:false}});
    expect(model).not.toHaveBeenCalled();
    if (matching) {
      expect(result.location_card).toEqual(point);
      expect((await chat()).json().trace_id).toBe(result.trace_id);
    } else expect(result.reply.messages[0].content).toContain("再确认一下");
    expect(app.db.prepare("SELECT COUNT(*) n FROM bridge_commands WHERE idempotency_key=?").get(`group-notify:${cid}`))
      .toMatchObject({n:matching?1:0});
    if (!matching) {
      const listed = await app.inject({url:"/api/v1/agent/archive/list",headers:admin});
      expect(listed.json().items.find((item:{session_key:string})=>item.session_key===cid))
        .toMatchObject({notify_status:"awaiting-confirmation"});
    }
  });

  it.each(["complete", "no-card-receipt", "new-inbound", "changed-after-queue", "group-written-after-queue"])("recovers only the missing group notification with private delivery evidence (%s)", async scenario => {
    await configure({position_id:position,appointment_dispatch_enabled:false});
    const point = {name:"正门",address:"工厂正门集合点",lng:113.3,lat:23.1};
    app.db.prepare("UPDATE service_positions SET data_json=? WHERE id=?")
      .run(JSON.stringify({interview_time:"每天12:00-12:30",interview_points:[point]}),position);
    archive(cid, 0);
    app.db.prepare("UPDATE agent_archive SET interview_time='12:00' WHERE session_key=?").run(cid);
    const customerId = bridge.contact(code,cid,"小张");
    const sentAt = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
    bridge.observeOutbound(code,`${cid}:10`,cid,`面试是${interviewDate} 12:00到12:30，你能到厂面试吗？`,"小张",sentAt(60));
    const inbound = (id: number, content: string, seconds: number) => {
      const source = bridge.inboundEvent(code,`${cid}:${id}`,cid,content);
      app.db.prepare("INSERT INTO agent_messages(device_code,customer_id,direction,content,status,created_at,source_event_id) VALUES (?,?,'inbound',?,'received',?,?)")
        .run(code,customerId,content,sentAt(seconds),source);
    };
    inbound(20,"好的，可以",45);
    app.db.prepare("INSERT INTO agent_execution_trace(trace_id,session_key,device_code,position_id,engine,status,request_text,reply_json,created_at) VALUES ('skipped-invite',?,?,?,'agent','succeeded','好的，可以','{\"skip\":true}',?)")
      .run(cid,code,position,sentAt(40));
    const notice = `张三你好，面试安排：${interviewDate} 12:00，地点：工厂正门集合点。到了请出示身份证，找不到请联系招聘老师。`;
    const text = bridge.enqueue({deviceCode:code,customerId,content:notice,idempotencyKey:"manual-confirmation"},{
      attachmentJson:JSON.stringify({kind:"text",account_id:account}),
    });
    const card = bridge.enqueue({deviceCode:code,customerId,content:"[位置卡] 正门",idempotencyKey:"manual-card"},{
      attachmentJson:JSON.stringify({kind:"location",account_id:account,location:point}),afterCommandId:text.id,
    });
    const acceptDelivery = (id:string,eventId:string,content:string,seconds:number) => {
      app.db.prepare("UPDATE bridge_commands SET status='succeeded',message_id=?,receipt_at=? WHERE id=?")
        .run(eventId,Date.now(),id);
      bridge.observeOutbound(code,eventId,cid,content,"小张",sentAt(seconds));
    };
    acceptDelivery(text.id,`${cid}:30`,notice,30);
    if (scenario !== "no-card-receipt") acceptDelivery(card.id,`${cid}:31`,"[位置]",25);
    if (scenario === "new-inbound") inbound(32,"我改天再来",20);
    const recover = () => app.inject({method:"POST",url:`/api/v1/agent/archive/${encodeURIComponent(cid)}/recover-group-notice`,headers:admin,
      payload:{device_code:code,text_command_id:text.id,location_command_id:card.id}});
    const result = await recover();
    const queued = ["complete","changed-after-queue","group-written-after-queue"].includes(scenario);
    expect(result.statusCode,result.body).toBe(queued ? 202 : 409);
    expect(app.db.prepare("SELECT interview_confirmed,group_notified FROM agent_archive WHERE session_key=?").get(cid))
      .toMatchObject({interview_confirmed:queued ? 1 : 0,group_notified:0});
    if (!queued) return;
    expect((await recover()).json().command_id).toBe(result.json().command_id);
    expect(app.db.prepare("SELECT COUNT(*) n FROM bridge_commands").get()).toMatchObject({n:3});
    if (scenario !== "complete") {
      if (scenario === "changed-after-queue") inbound(32,"我改天再来",20);
      else bridge.observeOutbound(code,"R:registration:33","R:registration","张三 138-0013-8000 松下工厂","报名群",sentAt(10));
      expect(await claim()).toBeNull();
      expect(app.db.prepare("SELECT status FROM bridge_commands WHERE id=?").get(result.json().command_id)).toMatchObject({status:"failed"});
      return;
    }
    const group = await claim();
    expect(group).toMatchObject({id:result.json().command_id,contact_id:"R:registration",
      content:expect.stringContaining("【已约面试】张三 13800138000 · 本地示例工厂 · 本地示例岗位 · ")});
    expect(group.content).toContain("12:00");
    expect((await receipt(group,{status:"succeeded",message_id:"R:registration:101"})).statusCode).toBe(200);
    expect(app.db.prepare("SELECT group_notified FROM agent_archive WHERE session_key=?").get(cid)).toMatchObject({group_notified:1});
  });

  it("keeps the appointment automation off when the setting is absent or false, without blocking normal replies", async () => {
    app.db.prepare("UPDATE agent_devices SET data_json=json_remove(data_json,'$.appointment_dispatch_enabled') WHERE id=?").run(deviceId);
    archive();
    expect((await app.inject({url:"/api/v1/agent/devices",headers:admin})).json().items.find((x:{id:number})=>x.id===deviceId))
      .toMatchObject({appointment_dispatch_enabled:false});
    expect(queueAppointmentDispatch(app.db,code,cid)).toBe(false);
    expect(app.db.prepare("SELECT COUNT(*) n FROM appointment_dispatch").get()).toMatchObject({n:0});
    const customer = bridge.contact(code,`S:${account}_default-off-peer`,"普通回复客户");
    bridge.enqueue({deviceCode:code,customerId:customer,content:"正常自动回复",idempotencyKey:"default-off-normal"});
    expect((await call("claim")).json().command).toMatchObject({kind:"message",content:"正常自动回复"});
    await configure({appointment_dispatch_enabled:false});
    expect(queueAppointmentDispatch(app.db,code,"manual:default-off")).toBe(false);
  });

  it("generates ordinary Agent replies with the automation disabled and leaves the appointment workflow unused",async()=>{
    vi.stubEnv("AGENT_LLM_API_KEY","local-test-placeholder");
    await configure({position_id:position,appointment_dispatch_enabled:false});
    const model=vi.fn(async(_url:unknown,options:any)=>{
      const prompt=JSON.parse(options.body).messages[0].content;
      expect(prompt).toContain("预约口语确认");
      return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({messages:[{type:"text",content:"你好，想了解哪个方面？"}],capture:{},interview:{},skip:false})}}]}));
    });
    vi.stubGlobal("fetch",model);
    const response=await app.inject({method:"POST",url:"/api/v1/agent/chat",headers:device,payload:{device_code:code,session_key:cid,text:"你好，介绍一下工作"}});
    expect(response.json(),response.body).toMatchObject({ok:true,reply:{skip:false,messages:[{type:"text",content:"你好，想了解哪个方面？"}]}});
    expect(model).toHaveBeenCalledOnce();
    expect(app.db.prepare("SELECT COUNT(*) n FROM appointment_dispatch").get()).toMatchObject({n:0});
    expect(app.db.prepare("SELECT COUNT(*) n FROM bridge_commands WHERE kind IN ('appointment_remark','appointment_notice')").get()).toMatchObject({n:0});
  });

  it.each([true, false])("delivers the configured confirmation and card once with remark automation off (registration complete: %s)", async completeRegistration => {
    vi.stubEnv("AGENT_LLM_API_KEY", "local-test-placeholder");
    const point = { name:"东门", address:"工厂东门集合点", lng:113.3, lat:23.1 };
    expect((await configure({
      position_id:position, appointment_dispatch_enabled:false, group_chat:"",
      appointment_notice_template:"{姓名}，请于{面试日期} {面试时间}到{面试地址}面试。",
    })).statusCode).toBe(200);
    app.db.prepare("UPDATE service_positions SET data_json=? WHERE id=?").run(JSON.stringify({
      interview_time_text:"每天14:00-16:00", interview_points:[point],
    }), position);
    app.db.prepare(`INSERT INTO agent_archive(session_key,position_id,name,phone,interview_date,interview_time)
      VALUES (?,?,'张三',?,?,'14:00')`).run(cid, position, completeRegistration ? "13800138000" : "", interviewDate);
    const prompt = `面试安排是${interviewDate} 14:00，你确定能来吗？`;
    app.db.prepare("INSERT INTO agent_session(session_key,position_id,context_json) VALUES (?,?,?)").run(cid,position,JSON.stringify([
      {role:"agent",reply:{messages:[{type:"text",content:prompt}],interview:{date:interviewDate,time:"14:00",confirmed:false}}},
    ]));
    bridge.observeOutbound(code,`${cid}:10`,cid,prompt,"小张");
    const model = vi.fn(async () => new Response(JSON.stringify({ choices:[{message:{content:JSON.stringify({skip:true,messages:[],interview:{}})}}] })));
    vi.stubGlobal("fetch", model);
    const chat = async (query: string, turn: string) => (await app.inject({method:"POST",url:"/api/v1/agent/chat",
      headers:device,payload:{device_code:code,session_key:cid,text:query,turn_id:turn,ordered_reply:true,durable_appointment_delivery:true}})).json();
    const first = await chat("好的", "20");
    if (!completeRegistration) {
      expect(first).toMatchObject({ok:true,reply:{messages:[{type:"text",content:"麻烦发一下你的手机号，我帮你登记面试。"}]}});
      expect(first.location_card).toBeUndefined();
      bridge.observeOutbound(code,`${cid}:20`,cid,first.reply.messages[0].content,"小张");
    }
    const sent = completeRegistration ? first : await chat("13800138000", "21");
    const invitation = `张三，请于${interviewDate} 14:00到工厂东门集合点面试。`;
    expect(sent).toMatchObject({ok:true,reply:{skip:false,messages:[{type:"text",content:invitation}]},location_card:point,appointment_confirmation:true});
    const retry = completeRegistration ? await chat("好的", "20") : await chat("13800138000", "21");
    expect(retry).toMatchObject({ok:true,trace_id:sent.trace_id,reply:{messages:[{content:invitation}]},location_card:point,appointment_confirmation:true});
    expect(model).not.toHaveBeenCalled();
    const receiptPayload = {
      device_code: code, session_key: cid, status: "sent", message_id: `${cid}:30`,
    };
    const deliver = (payload: object) => app.inject({
      method:"POST",url:`/api/v1/agent/execution-traces/${sent.trace_id}/delivery`,headers:device,payload,
    });
    expect((await deliver({ ...receiptPayload, session_key:`S:${account}_another` })).statusCode).toBe(403);
    if (completeRegistration) {
      app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_points[0].lng',113.9) WHERE id=?").run(position);
      expect(await chat("好的", "20")).toMatchObject({ok:false,code:"appointment_confirmation_changed"});
      app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_points[0].lng',113.3) WHERE id=?").run(position);
    }
    expect((await deliver(receiptPayload)).statusCode).toBe(200);
    const recorded = completeRegistration ? await chat("好的", "20") : await chat("13800138000", "21");
    expect(recorded).toMatchObject({ok:true,reply:{skip:true,messages:[]}});
    expect(recorded.location_card).toBeUndefined();
    expect(recorded.appointment_confirmation).toBeUndefined();
    const later = await chat("好的", "22");
    expect(later.reply.messages).not.toContainEqual({type:"text",content:invitation});
    expect(later.location_card).toBeUndefined();
    expect(app.db.prepare("SELECT COUNT(*) n FROM bridge_commands WHERE kind LIKE 'appointment_%'").get()).toMatchObject({n:0});
  });

  it("validates and round-trips settings, rejects unknown fields and missing group", async () => {
    const listed = await app.inject({url:"/api/v1/agent/devices",headers:admin});
    expect(listed.json().items.find((x:{id:number})=>x.id===deviceId)).toMatchObject({appointment_dispatch_enabled:true,appointment_remark_template:"{姓名}{手机号}"});
    for (const template of ["{姓名}","{姓名}{手机号}{随便}","{姓名}{手机号}\n", "{姓名}{手机号}{"]) {
      expect((await configure({appointment_remark_template:template})).statusCode).toBe(422);
    }
    expect(validRemarkTemplate("{城市}-{姓名}-{手机号}")).toBe(true);
    expect((await configure({group_chat:""})).statusCode).toBe(422);
  });

  it("checks live private appointment delivery without exposing the booking", async () => {
    const point = { name:"东门", address:"工厂东门集合点", lng:113.3, lat:23.1 };
    expect((await configure({ position_id:position, appointment_dispatch_enabled:false, group_chat:"" })).statusCode).toBe(200);
    app.db.prepare("UPDATE service_positions SET data_json=? WHERE id=?")
      .run(JSON.stringify({interview_time_text:"每天14:00-16:00",interview_points:[point]}),position);
    archive(cid,0);
    const prompt = `面试安排是${interviewDate} 14:00，你确定能来吗？`;
    app.db.prepare("INSERT INTO agent_session(session_key,position_id,context_json) VALUES (?,?,?)")
      .run(cid,position,JSON.stringify([{role:"agent",reply:{messages:[{type:"text",content:prompt}]}}]));
    bridge.observeOutbound(code,`${cid}:10`,cid,prompt,"小张");
    const model = vi.fn();
    vi.stubGlobal("fetch",model);
    const chat = await app.inject({ method:"POST", url:"/api/v1/agent/chat", headers:device, payload:{
      device_code:code,session_key:cid,text:"我可以来面试",turn_id:"20",ordered_reply:true,durable_appointment_delivery:true,
    }});
    const traceId = chat.json().trace_id;
    expect(chat.json(),chat.body).toMatchObject({ok:true,location_card:point,appointment_confirmation:true});
    expect(model).not.toHaveBeenCalled();
    const check = (headers = device, deviceCode = code, sessionKey = cid, trace = traceId) => app.inject({
      method:"GET",url:`/api/v1/agent/execution-traces/${trace}/appointment-delivery`,headers,
      query:{device_code:deviceCode,session_key:sessionKey},
    });
    const active = async (value: boolean) => {
      const response = await check();
      expect(response.statusCode,response.body).toBe(200);
      expect(response.json()).toEqual({ok:true,active:value});
      expect(response.headers["cache-control"]).toBe("no-store");
    };
    const untouched = () => app.db.prepare("SELECT * FROM agent_execution_trace WHERE trace_id=?").get(traceId);
    const before = untouched();
    await active(true);
    expect(untouched()).toEqual(before);
    expect((await check(admin)).statusCode).toBe(403);
    expect((await check({})).statusCode).toBe(403);
    expect((await check(device,code,"S:wrong")).json()).toEqual({ok:true,active:false});
    expect((await check(device,code,"")).json()).toEqual({ok:true,active:false});
    expect((await check(device,code,cid,"missing-trace")).json()).toEqual({ok:true,active:false});
    app.db.prepare(`INSERT INTO agent_execution_trace(trace_id,device_code,session_key,position_id,engine,status,reply_json)
      SELECT 'legacy-trace',device_code,session_key,position_id,engine,status,json_remove(reply_json,'$.appointment_delivery')
      FROM agent_execution_trace WHERE trace_id=?`).run(traceId);
    expect((await check(device,code,cid,"legacy-trace")).json()).toEqual({ok:true,active:false});
    const otherCode = "other-appointment-device";
    app.db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES ('Other','enabled',?)")
      .run(JSON.stringify({device_code:otherCode}));
    const otherPair = await app.inject({method:"POST",url:`/api/v1/bridge/devices/${otherCode}/pair`,headers:admin});
    expect(otherPair.statusCode,otherPair.body).toBe(200);
    const other = {authorization:`Bearer ${otherPair.json().device_token}`};
    expect((await check(other)).statusCode).toBe(403);
    expect((await check(other,otherCode)).json()).toEqual({ok:true,active:false});

    const longitude = (value: number) => app.db.prepare(
      "UPDATE service_positions SET data_json=json_set(data_json,'$.interview_points[0].lng',?) WHERE id=?",
    ).run(value,position);
    longitude(113.9);
    await active(false);
    longitude(point.lng);
    const confirmed = (value: number) => app.db.prepare("UPDATE agent_archive SET interview_confirmed=? WHERE session_key=?").run(value,cid);
    confirmed(0);
    await active(false);
    confirmed(1);
    app.db.prepare("UPDATE agent_conversations SET takeover=1 WHERE device_code=? AND external_conversation_id=?").run(code,cid);
    await active(false);
    app.db.prepare("UPDATE agent_conversations SET takeover=0 WHERE device_code=? AND external_conversation_id=?").run(code,cid);
    app.db.prepare("INSERT INTO agent_account_controls(device_code,paused,updated_at) VALUES (?,1,?)").run(code,Date.now());
    await active(false);
    app.db.prepare("DELETE FROM agent_account_controls WHERE device_code=?").run(code);
    app.db.prepare("UPDATE bridge_devices SET account_id='replacement' WHERE device_code=?").run(code);
    await active(false);
    app.db.prepare("UPDATE bridge_devices SET account_id=? WHERE device_code=?").run(account,code);
    app.db.prepare(`INSERT INTO reply_mode_transition(device_code,generation,effective,target,updated_at) VALUES (?,'new-generation','agent','agent',?)
      ON CONFLICT(device_code) DO UPDATE SET generation=excluded.generation`).run(code,Date.now());
    await active(false);
    app.db.prepare("UPDATE reply_mode_transition SET generation='' WHERE device_code=?").run(code);
    await active(true);
    app.db.prepare("UPDATE agent_execution_trace SET delivery_status='unknown' WHERE trace_id=?").run(traceId);
    await active(true);
    app.db.prepare("UPDATE agent_execution_trace SET delivery_status='sent' WHERE trace_id=?").run(traceId);
    await active(false);
  });

  it.each([
    {query:"好的",evidence:"sent",confirmed:true},
    {query:"👌",evidence:"sent",confirmed:true},
    {query:"我会准时到的",evidence:"sent",confirmed:true},
    {query:"好的，但是我不一定能去",evidence:"sent",confirmed:false},
    {query:"不去了",evidence:"sent",confirmed:false},
    {query:"可以明天去吗？",evidence:"sent",confirmed:false},
    {query:"好的",evidence:"salary",confirmed:false},
    {query:"好的",evidence:"missing",confirmed:false},
    {query:"好的",evidence:"stale",confirmed:false},
    {query:"好的",evidence:"simulated",confirmed:false},
    {query:"好的",evidence:"changed",confirmed:false},
    {query:"好的",evidence:"slot-full",confirmed:false},
    {query:"我可以来面试",evidence:"cancelled-later",confirmed:false},
  ])("Agent handles $query with $evidence context without relying on a model confirmation flag",async({query,evidence,confirmed})=>{
    vi.stubEnv("AGENT_LLM_API_KEY","local-test-placeholder");
    await configure({position_id:position});
    app.db.prepare("UPDATE service_positions SET data_json=? WHERE id=?").run(JSON.stringify({
      interview_time_text:"每天14:00-16:00", interview_points:[
        {name:"东门",address:"工厂东门集合点",lng:113.3,lat:23.1},
        {name:"西门",address:"工厂西门集合点",lng:113.4,lat:23.2},
      ],
    }),position);
    app.db.prepare(`INSERT INTO agent_archive(session_key,position_id,name,phone,interview_date,interview_time)
      VALUES (?,?,'张三','13800138000',?,'14:00')`).run(cid,position,interviewDate);
    const prompt=evidence==="slot-full" ? `${interviewDate} 14:00 面试名额已经满了，你可以后天来吗？`
      : `面试安排是${interviewDate} 14:00 到东门，你确定能来吗？`;
    app.db.prepare("INSERT INTO agent_session(session_key,position_id,context_json) VALUES (?,?,?)").run(cid,position,JSON.stringify([
      {role:"agent",reply:{messages:[{type:"text",content:prompt}],interview:{date:interviewDate,time:"14:00",confirmed:false}}},
    ]));
    if(evidence!=="missing") bridge.observeOutbound(code,`${cid}:prompt`,cid,prompt,"小张",evidence==="stale" ? new Date(Date.now()-2*86400000).toISOString() : undefined);
    if(evidence==="salary") bridge.observeOutbound(code,`${cid}:salary`,cid,"这个工资安排能接受吗？","小张");
    if(evidence==="cancelled-later") bridge.observeOutbound(code,`${cid}:cancelled`,cid,"刚收到通知，这场面试已经取消了。","小张");
    if(evidence==="simulated") app.db.prepare("UPDATE agent_messages SET status='simulated'").run();
    vi.stubGlobal("fetch",async()=>new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({
      skip:true,messages:[],interview:evidence==="changed" ? {date:interviewDate,time:"15:00",confirmed:true}
        : /不一定|不去|吗/.test(query) ? {confirmed:true} : {},
    })}}]})));
    const chat=()=>app.inject({method:"POST",url:"/api/v1/agent/chat",headers:device,payload:{device_code:code,session_key:cid,text:query,
      ...(evidence==="slot-full" || evidence==="cancelled-later" ? {turn_id:"20",ordered_reply:true,durable_appointment_delivery:true} : {})}});
    const result=await chat(); expect(result.json(),result.body).toMatchObject({ok:true,archive:{interview_confirmed:confirmed}});
    expect(app.db.prepare("SELECT interview_point,interview_address FROM agent_archive WHERE session_key=?").get(cid))
      .toMatchObject({interview_point:confirmed ? "东门" : "",interview_address:confirmed ? "工厂东门集合点" : ""});
    expect(Boolean(await claim())).toBe(confirmed);
    const memory=JSON.parse(String(app.db.prepare("SELECT context_json FROM agent_session WHERE session_key=?").get(cid)?.context_json));
    expect(memory.at(-1).reply.interview.confirmed).toBe(confirmed);
    if(confirmed){await chat();expect(app.db.prepare("SELECT COUNT(*) n FROM appointment_dispatch").get()).toMatchObject({n:1});}
  });

  it.each(["好的","没问题，谢谢","👌","我会准时到的","好的，但我不一定能去","未送达","工资认可"])("Dify accepts contextual confirmation: %s",async query=>{
    const inserted=app.db.prepare("INSERT INTO service_positions(position_name,status,data_json) VALUES ('测试面试岗','enabled',?) RETURNING id").get(JSON.stringify({
      wage_text:"22元/小时",hours_text:"长白班",interview_days:["周一","周二","周三","周四","周五","周六","周日"],interview_time:"每天14:00-16:00",
      interview_points:[{name:"东门",address:"广州测试路1号"}],
    }))!;
    await configure({position_id:Number(inserted.id)});
    bridge.heartbeat(code,"offline");
    const mode=await app.inject({method:"PUT",url:`/api/v1/agent/devices/${code}/reply-provider`,headers:admin,payload:{provider:"dify",fresh_client_state_confirmed:true}});
    expect(mode.statusCode,mode.body).toBe(200); bridge.heartbeat(code,"online",account);
    const chat=(text:string)=>app.inject({method:"POST",url:"/api/v1/agent/chat",headers:device,payload:{device_code:code,session_key:cid,text}});
    const review=await chat(`姓名：张三 电话：13800138000 日期：${interviewDate} 时间：14:00 面试点：东门`);
    expect(review.json(),review.body).toMatchObject({ok:true});
    const prompt=review.json().reply.messages[0].content;
    expect(prompt).toContain("这样安排可以吗");
    expect(prompt).not.toContain("确认报名");
    if(query!=="未送达") bridge.observeOutbound(code,`${cid}:review`,cid,prompt,"小张");
    if(query==="工资认可") {
      vi.stubGlobal("fetch",async()=>new Response(JSON.stringify({answer:"22元/小时",conversation_id:"fixture"})));
      await chat("工资多少"); bridge.observeOutbound(code,`${cid}:salary`,cid,"22元/小时","小张");
    }
    const result=await chat(["未送达","工资认可"].includes(query) ? "好的" : query);
    const expected=!["好的，但我不一定能去","未送达","工资认可"].includes(query);
    expect(result.json(),result.body).toMatchObject({ok:true});
    expect(Boolean(app.db.prepare("SELECT 1 FROM agent_archive WHERE interview_confirmed=1").get())).toBe(expected);
    expect((await claim())?.kind ?? null).toBe(expected ? "appointment_remark" : null);
  });

  it.each(["accept","invalid-proof","changed-arrangement","provider-error","account-change","facts-change","takeover","other-question"])("Dify interprets free-form consent with %s",async outcome=>{
    const inserted=app.db.prepare("INSERT INTO service_positions(position_name,status,data_json) VALUES ('测试面试岗','enabled',?) RETURNING id").get(JSON.stringify({
      wage_text:"22元/小时",hours_text:"长白班",interview_days:["周一","周二","周三","周四","周五","周六","周日"],interview_time:"每天14:00-16:00",
      interview_points:[{name:"东门",address:"广州测试路1号"}],
    }))!;
    await configure({position_id:Number(inserted.id)});
    bridge.heartbeat(code,"offline");
    await app.inject({method:"PUT",url:`/api/v1/agent/devices/${code}/reply-provider`,headers:admin,payload:{provider:"dify",fresh_client_state_confirmed:true}});
    bridge.heartbeat(code,"online",account);
    const chat=(text:string)=>app.inject({method:"POST",url:"/api/v1/agent/chat",headers:device,payload:{device_code:code,session_key:cid,text}});
    const review=await chat(`姓名：张三 电话：13800138000 日期：${interviewDate} 时间：14:00 面试点：东门`);
    bridge.observeOutbound(code,`${cid}:review`,cid,review.json().reply.messages[0].content,"小张");
    vi.stubEnv("AGENT_LLM_API_KEY","local-test-placeholder");
    if(outcome==="other-question") {vi.stubEnv("REA_DIFY_BASE_URL","http://127.0.0.1:5999/v1");vi.stubEnv("REA_DIFY_API_KEY","local-test-placeholder");}
    const query=outcome==="other-question" ? "我身上有纹身" : "这个时间对我来说挺合适的";
    const model=vi.fn(async(_url:unknown,options:any)=>{
      if(String(_url).endsWith("/chat-messages")) return new Response(JSON.stringify({answer:"可以先了解岗位要求。",conversation_id:"fixture"}));
      const input=JSON.parse(JSON.parse(options.body).messages[1].content);
      expect(input.arrangement).toEqual({date:interviewDate,time:"14:00",point:"东门"});
      if(outcome==="provider-error") throw new Error("offline");
      if(outcome==="account-change") bridge.heartbeat(code,"online","other-account");
      if(outcome==="facts-change") app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_points[0].address','另一地址') WHERE id=?").run(inserted.id!);
      if(outcome==="takeover") app.db.prepare("UPDATE agent_conversations SET takeover=1 WHERE external_conversation_id=?").run(cid);
      return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({intent:outcome==="other-question"?"other":"accept",quote:outcome==="invalid-proof"?"不在原话的依据":"这个时间对我来说挺合适的",changes_arrangement:outcome==="changed-arrangement"})}}]}));
    });
    vi.stubGlobal("fetch",model);
    const result=await chat(query);
    expect(result.statusCode,result.body).toBe(200);
    const calls: Record<string, number> = { "provider-error": 3, "other-question": 2 };
    expect(model).toHaveBeenCalledTimes(calls[outcome] ?? 1);
    if(outcome==="other-question") expect(result.json(),result.body).toMatchObject({ok:true,reply:{messages:[{type:"text",content:"可以先了解岗位要求。"}]}});
    expect(Boolean(app.db.prepare("SELECT 1 FROM agent_archive WHERE interview_confirmed=1").get())).toBe(outcome==="accept");
    expect(app.db.prepare("SELECT COUNT(*) n FROM appointment_dispatch").get()).toMatchObject({n:outcome==="accept"?1:0});
  });

  it("rechecks a time corrected by the schedule guard rather than confirming a different time",async()=>{
    vi.stubEnv("AGENT_LLM_API_KEY","local-test-placeholder");
    await configure({position_id:position});
    app.db.prepare("UPDATE service_positions SET data_json=? WHERE id=?").run(JSON.stringify({interview_time:"14:00",interview_time_text:"每天14:00面试"}),position);
    vi.stubGlobal("fetch",async()=>new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({
      messages:[{type:"text",content:"好的，明天16点来面试。"}],capture:{name:"张三",phone:"13800138000"},
      interview:{date:interviewDate,time:"16:00",confirmed:true},
    })}}]})));
    const result=await app.inject({method:"POST",url:"/api/v1/agent/chat",headers:device,payload:{device_code:code,session_key:cid,text:"明天16点过去"}});
    expect(result.json(),result.body).toMatchObject({ok:true,archive:{interview_confirmed:false,interview_time:"14点"}});
    expect(result.json().reply.messages[0].content).toContain("你确定能来吗");
    expect(await claim()).toBeNull();
  });

  it("queues once, isolates old clients, and creates one private notice plus one group notice after verified readback", async () => {
    archive();
    app.db.prepare("INSERT INTO recipient_bindings VALUES (?,?,?,'verified','CR-old')").run(code,account,cid);
    expect(queueAppointmentDispatch(app.db,code,cid)).toBe(true);
    queueAppointmentDispatch(app.db,code,cid);
    expect(app.db.prepare("SELECT COUNT(*) n FROM appointment_dispatch").get()).toMatchObject({n:1});
    expect((await call("claim")).json().command).toBeNull();
    expect((await call("claim?appointment=1")).json().command).toBeNull();
    expect((await call("claim?only=appointment_remark")).json().command).toBeNull();
    const cmd = await claim(); expect(cmd.kind).toBe("appointment_remark");
    expect((await call("appointment-check",{command_id:cmd.id,lease_token:cmd.lease_token})).json().ok).toBe(true);
    expect((await receipt(cmd,{status:"succeeded",message_id:proof("wrong")})).statusCode).toBe(422);
    // 备注读回验证前，私聊通知和群通知都还没入队。
    expect(app.db.prepare("SELECT COUNT(*) n FROM bridge_commands WHERE kind IN ('appointment_notice','group-notify')").get()).toMatchObject({n:0});
    const result = await receipt(cmd,{status:"succeeded",message_id:proof()}); expect(result.statusCode,result.body).toBe(200);
    expect((await receipt(cmd,{status:"succeeded",message_id:proof()})).statusCode).toBe(200);
    expect(app.db.prepare("SELECT * FROM recipient_bindings WHERE conversation_id=?").get(cid)).toMatchObject({status:"verified",remark:"张三13800138000"});
    expect(appointmentDispatchState(app.db,code,cid)).toMatchObject({status:"notice_pending",verified:true});
    // 群通知是独立的 group-notify 指令：普通 claim 只领非预约指令，先拿到它。
    const group = (await call("claim")).json().command;
    expect(group).toMatchObject({kind:"group-notify",contact_id:"R:registration",idempotency_key:`group-notify:${cid}`,content:`【已约面试】张三 13800138000 · 本地示例工厂 · 本地示例岗位 · ${Number(interviewDate.slice(5,7))}/${Number(interviewDate.slice(8))} 14:00`});
    // 私聊通知走 appointment_notice，发给客户本人，正文用面试通知模板。
    const notice = await claim();
    expect(notice).toMatchObject({kind:"appointment_notice",contact_id:cid,appointment_account_id:account,appointment_conversation_id:cid});
    expect(notice.content).toBe(`张三你好，面试安排：${interviewDate} 14:00，地点：待招聘老师确认。到了请出示身份证，找不到请联系招聘老师。`);
    // 私聊通知不能是模拟回执，且 message_id 必须对应该私聊会话。
    expect((await receipt(notice,{status:"succeeded",message_id:"simulated:1",simulated:true})).statusCode).toBe(422);
    expect((await receipt(notice,{status:"succeeded",message_id:"R:wrong:1"})).statusCode).toBe(422);
    expect((await receipt(notice,{status:"succeeded",message_id:`${cid}:1`})).statusCode).toBe(200);
    // 群通知必须用目标群的真实回执。
    expect((await receipt(group,{status:"succeeded",message_id:"R:wrong:1"})).statusCode).toBe(422);
    expect((await receipt(group,{status:"succeeded",message_id:"R:registration:1"})).statusCode).toBe(200);
    expect(appointmentDispatchState(app.db,code,cid)?.status).toBe("sent");
    expect(app.db.prepare("SELECT COUNT(*) n FROM bridge_commands WHERE kind='appointment_notice'").get()).toMatchObject({n:1});
    expect(app.db.prepare("SELECT COUNT(*) n FROM bridge_commands WHERE kind='group-notify'").get()).toMatchObject({n:1});
    // 备注 + 私聊通知 + 群通知，共 3 条。
    expect(app.db.prepare("SELECT COUNT(*) n FROM bridge_commands").get()).toMatchObject({n:3});
    const listed = await app.inject({url:"/api/v1/agent/archive/list",headers:admin});
    expect(listed.json().items.find((item:{session_key:string})=>item.session_key===cid)).toMatchObject({
      notify_status:"sent",group_chat:"报名群",appointment_dispatch:{verified:true,remark:"张三13800138000"},
    });
  });

  it.each(["sent", "card-retry", "takeover", "unknown-text"])("delivers the private notice and location independently: %s", async (scenario) => {
    const location = { name: "东门", address: "工厂东门集合点", lng: 113.3, lat: 23.1 };
    app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_points',json(?)) WHERE id=?")
      .run(JSON.stringify([location]),position);
    archive();
    expect(queueAppointmentDispatch(app.db,code,cid)).toBe(true);
    const remark = await claim();
    expect((await receipt(remark,{status:"succeeded",message_id:proof()})).statusCode).toBe(200);
    const group = (await call("claim")).json().command;
    expect(group.kind).toBe("group-notify");
    const claimLegacy = async () => (await call("claim?appointment=1")).json().command;
    expect(await claimLegacy()).toBeNull();
    const notice = await claim();
    expect(notice).toMatchObject({kind:"appointment_notice",contact_id:cid,appointment_remark:"张三13800138000"});
    expect(notice.content).toContain("工厂东门集合点");
    expect(await claim()).toBeNull();
    if (scenario === "unknown-text") {
      expect((await receipt(notice,{status:"unknown"})).statusCode).toBe(200);
      expect(appointmentDispatchState(app.db,code,cid)).toMatchObject({status:"unknown",text_status:"unknown",location_status:"waiting_text"});
      expect(await claim()).toBeNull();
    }
    expect((await receipt(notice,{status:"succeeded",message_id:`${cid}:1`})).statusCode).toBe(200);
    expect((await receipt(notice,{status:"succeeded",message_id:`${cid}:1`})).statusCode).toBe(200);
    expect(appointmentDispatchState(app.db,code,cid)).toMatchObject({status:"location_pending"});
    expect(await claimLegacy()).toBeNull();
    expect(await claim()).toBeNull();
    app.db.prepare("UPDATE bridge_commands SET retry_at=0 WHERE after_command_id=?").run(notice.id);
    let card = await claim();
    expect(card).toMatchObject({kind:"appointment_location",contact_id:cid,after_command_id:notice.id,attachment:{kind:"location",location}});
    const retryCard = () => app.inject({method:"POST",url:`/api/v1/agent/devices/${code}/queue/${card.id}/retry`,headers:admin});
    if (scenario === "takeover") {
      app.db.prepare("UPDATE agent_conversations SET takeover=1 WHERE device_code=? AND external_conversation_id=?").run(code,cid);
      expect((await call("appointment-check",{command_id:card.id,lease_token:card.lease_token})).json()).toEqual({ok:false});
      expect((await receipt(card,{status:"failed",error:"未开始发送"})).statusCode).toBe(200);
      expect((await retryCard()).statusCode).toBe(409);
      expect(appointmentDispatchState(app.db,code,cid)).toMatchObject({status:"location_failed",text_status:"succeeded",location_status:"failed"});
      return;
    }
    if (scenario === "card-retry") {
      expect((await receipt(card,{status:"failed",error:"企微窗口未就绪，素材未发送"})).statusCode).toBe(200);
      expect(appointmentDispatchState(app.db,code,cid)).toMatchObject({status:"location_failed",text_status:"succeeded",location_status:"failed"});
      expect((await retryCard()).statusCode).toBe(200);
      const retry = await claim();
      expect(retry).toMatchObject({id:card.id,kind:"appointment_location"});
      card = retry;
    }
    expect((await receipt(card,{status:"succeeded",message_id:"S:wrong:2"})).statusCode).toBe(422);
    expect((await receipt(card,{status:"succeeded",message_id:`${cid}:1`})).statusCode).toBe(409);
    if (scenario === "card-retry") bridge.observeOutbound(code,`${cid}:2`,cid,"[位置]", "小张");
    expect((await receipt(card,{status:"succeeded",message_id:`${cid}:2`})).statusCode).toBe(200);
    if (scenario !== "card-retry") bridge.observeOutbound(code,`${cid}:2`,cid,"[位置]", "小张");
    expect(app.db.prepare("SELECT content FROM agent_messages WHERE device_code=? AND customer_id=? AND direction='outbound' ORDER BY id")
      .all(code,notice.customer_id)).toEqual([{content:notice.content},{content:"[位置卡] 东门"}]);
    expect(appointmentDispatchState(app.db,code,cid)).toMatchObject({status:"sent",text_status:"succeeded",location_status:"succeeded"});
    expect(await claim()).toBeNull();
  });

  it("sends the template without an empty address or a guessed location when the point is ambiguous", async () => {
    app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_points',json(?)) WHERE id=?")
      .run(JSON.stringify(["东门", {name:"西门",address:"西门集合点",lng:113.3,lat:23.1}]),position);
    archive();
    queueAppointmentDispatch(app.db,code,cid);
    expect((await receipt(await claim(),{status:"succeeded",message_id:proof()})).statusCode).toBe(200);
    const notice = await claim();
    expect(notice.content).toContain("地点：待招聘老师确认");
    expect(appointmentDispatchState(app.db,code,cid)).toMatchObject({text_status:"claimed",location_status:"not_configured"});
    expect(app.db.prepare("SELECT COUNT(*) n FROM bridge_commands WHERE kind='appointment_location'").get()).toMatchObject({n:0});
  });

  it("requires confirmation, complete identity and valid rendered length", () => {
    archive(cid,0); queueAppointmentDispatch(app.db,code,cid);
    expect(appointmentDispatchState(app.db,code,cid)).toBeUndefined();
    app.db.prepare("UPDATE agent_archive SET interview_confirmed=1,name='' WHERE session_key=?").run(cid);
    queueAppointmentDispatch(app.db,code,cid); expect(appointmentDispatchState(app.db,code,cid)).toBeUndefined();
    app.db.prepare("UPDATE agent_archive SET name=? WHERE session_key=?").run("张".repeat(30),cid);
    queueAppointmentDispatch(app.db,code,cid); expect(appointmentDispatchState(app.db,code,cid)).toBeUndefined();
    archive("manual:test"); queueAppointmentDispatch(app.db,code,"manual:test");
    expect(appointmentDispatchState(app.db,code,"manual:test")).toBeUndefined();
  });

  it("stops safely if another recipient binding already owns the planned remark", async()=>{
    archive(); queueAppointmentDispatch(app.db,code,cid);
    app.db.prepare("INSERT INTO recipient_bindings VALUES (?,?,?,'verified',?)")
      .run("other-device","other-account","S:other-account_peer","张三13800138000");
    expect(await claim()).toBeNull();
    expect(appointmentDispatchState(app.db,code,cid)?.status).toBe("failed");
    expect(app.db.prepare("SELECT COUNT(*) n FROM bridge_commands WHERE kind='appointment_notice'").get()).toMatchObject({n:0});
  });

  it.each(["unknown","failed"])("does not notify or retry when remark outcome is %s", async status => {
    archive(); queueAppointmentDispatch(app.db,code,cid); const cmd=await claim();
    expect((await receipt(cmd,{status})).statusCode).toBe(200);
    queueAppointmentDispatch(app.db,code,cid); expect(await claim()).toBeNull();
    expect(appointmentDispatchState(app.db,code,cid)?.status).toBe(status);
    expect(app.db.prepare("SELECT COUNT(*) n FROM bridge_commands WHERE kind='appointment_notice'").get()).toMatchObject({n:0});
  });

  it.each(["account","template","group","cancel","phone","disabled"])("stops a pending task after %s changes and leaves ordinary messages executable", async change => {
    archive(); queueAppointmentDispatch(app.db,code,cid);
    if (change === "account") {
      expect((await call("heartbeat",{state:"online",account_id:"other"})).statusCode).toBe(409);
      expect(await claim()).toBeNull();
      expect(appointmentDispatchState(app.db,code,cid)?.status).not.toBe("failed");
      // Simulate an independently migrated account to exercise the legacy dispatch guard.
      bridge.heartbeat(code,"online","other");
      bridge.clearRuntimeHealth(code);
    }
    if(change==="template") await configure({appointment_remark_template:"{姓名}-{手机号}"});
    if(change==="group") await configure({group_chat:"R:other"});
    if(change==="cancel") app.db.prepare("UPDATE agent_archive SET interview_confirmed=0").run();
    if(change==="phone") app.db.prepare("UPDATE agent_archive SET phone='13900139000'").run();
    if(change==="disabled") await configure({appointment_dispatch_enabled:false});
    expect(await claim()).toBeNull();
    expect(appointmentDispatchState(app.db,code,cid)?.status).toBe("failed");
    const customer=bridge.contact(code,`S:${change==="account"?"other":account}_999`,"另一个人");
    bridge.enqueue({deviceCode:code,customerId:customer,content:"正常人工回复",idempotencyKey:"ordinary"});
    expect(await claim()).toMatchObject({kind:"message",content:"正常人工回复"});
  });

  it("keeps the verified search binding after disable during input, without sending a notice",async()=>{
    archive(); queueAppointmentDispatch(app.db,code,cid);
    app.db.prepare("INSERT INTO recipient_bindings VALUES (?,?,?,'verified','CR-old')").run(code,account,cid);
    const cmd=await claim(); await configure({appointment_dispatch_enabled:false});
    expect((await receipt(cmd,{status:"succeeded",message_id:proof()})).statusCode).toBe(200);
    expect(app.db.prepare("SELECT remark FROM recipient_bindings WHERE conversation_id=?").get(cid)?.remark).toBe("张三13800138000");
    expect(await claim()).toBeNull();
  });

  it("does not backfill an existing confirmation or revive a handled booking through the old path", async()=>{
    archive(); app.db.prepare("DELETE FROM appointment_confirmations").run();
    expect(queueAppointmentDispatch(app.db,code,cid)).toBe(true);
    expect(await claim()).toBeNull();
    noteAppointmentConfirmation(app.db,code,cid); queueAppointmentDispatch(app.db,code,cid);
    const cmd=await claim(); await receipt(cmd,{status:"succeeded",message_id:proof()});
    // 备注验证后会同时生成私聊通知和群通知，两条都要用真实回执处理掉。
    const notice=await claim(); await receipt(notice,{status:"succeeded",message_id:`${cid}:123`});
    const group=await claim(); await receipt(group,{status:"succeeded",message_id:"R:registration:123"});
    await configure({appointment_dispatch_enabled:false});
    expect(queueAppointmentDispatch(app.db,code,cid)).toBe(true);
    // 备注 + 私聊通知 + 群通知共 3 条；关闭后不再补发旧路径。
    expect(app.db.prepare("SELECT COUNT(*) n FROM bridge_commands").get()).toMatchObject({n:3});
  });

  it("blocks notification if settings change after remark verification",async()=>{
    archive(); queueAppointmentDispatch(app.db,code,cid);
    const cmd=await claim(); await receipt(cmd,{status:"succeeded",message_id:proof()});
    await configure({group_chat:"R:other"});
    expect(await claim()).toBeNull();
    expect(appointmentDispatchState(app.db,code,cid)?.status).toBe("failed");
  });

  it("respects human takeover and does not leak simulated success into real group tasks",async()=>{
    archive(); queueAppointmentDispatch(app.db,code,cid);
    const cmd=await claim();
    expect((await receipt(cmd,{status:"succeeded",message_id:proof(),simulated:true})).statusCode).toBe(422);
    app.db.prepare("UPDATE agent_conversations SET takeover=1 WHERE external_conversation_id=?").run(cid);
    expect((await call("appointment-check",{command_id:cmd.id,lease_token:cmd.lease_token})).json().ok).toBe(false);
    await receipt(cmd,{status:"failed"}); expect(await claim()).toBeNull();
  });

  it("replaces the Dify notice path while enabled and preserves the old path while disabled",async()=>{
    const key="dify:test"; archive(key);
    app.db.prepare("UPDATE agent_archive SET dify_device_code=?,dify_account_id=?,dify_external_session=? WHERE session_key=?").run(code,account,cid,key);
    queueDifyGroupNotification(app.db,code,key);
    expect((await claim()).kind).toBe("appointment_remark");
    expect(app.db.prepare("SELECT COUNT(*) n FROM bridge_commands WHERE idempotency_key LIKE 'dify-group-notify:%'").get()).toMatchObject({n:0});
    await configure({appointment_dispatch_enabled:false});
    const another="dify:legacy"; archive(another);
    app.db.prepare("UPDATE agent_archive SET dify_device_code=?,dify_account_id=?,dify_external_session=?,remark='企微昵称' WHERE session_key=?").run(code,account,cid,another);
    queueDifyGroupNotification(app.db,code,another);
    expect(app.db.prepare("SELECT content FROM bridge_commands WHERE idempotency_key=?").get(`dify-group-notify:${another}`))
      .toMatchObject({content:`【已约面试】张三 13800138000 · 本地示例工厂 · 本地示例岗位 · ${Number(interviewDate.slice(5,7))}/${Number(interviewDate.slice(8))} 14:00`});
  });
});
