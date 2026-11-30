import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";
import { DeviceBridgeStore } from "../src/modules/messaging/device-bridge.js";
import { appointmentDispatchState, noteAppointmentConfirmation, queueAppointmentDispatch, validRemarkTemplate } from "../src/modules/agent/appointment-dispatch.js";
import { queueDifyGroupNotification } from "../src/modules/dify/dify-group-notification.js";

describe("confirmed appointment remark then group notice", () => {
  const code = "local-device-001", account = "1688858000000001", cid = `S:${account}_7881300000000002`;
  let app: FastifyInstance, bridge: DeviceBridgeStore, admin: Record<string,string>, device: Record<string,string>, deviceId: number, position: number;
  const call = (suffix: string, body: object = {}) => app.inject({ method: "POST", url: `/api/v1/bridge/devices/${code}/${suffix}`, headers: device, payload: body });
  const configure = (payload: object) => app.inject({ method: "PUT", url: `/api/v1/agent/devices/${deviceId}`, headers: admin, payload });
  const archive = (key = cid, confirmed = 1) => {
    app.db.prepare(`INSERT INTO agent_archive(session_key,position_id,name,phone,city,interview_date,interview_time,interview_confirmed)
      VALUES (?,?,'张三','13800138000','广州','2026-12-01','14:00',?)`).run(key,position,confirmed);
    noteAppointmentConfirmation(app.db, code, key);
    return key;
  };
  const claim = async () => (await call("claim?appointment=1")).json().command;
  const proof = (remark = "张三13800138000") => JSON.stringify({ account_id: account, conversation_id: cid, remark });
  const receipt = (cmd: {id:string;lease_token:string}, payload: object) => call("receipts", { command_id: cmd.id, lease_token: cmd.lease_token, ...payload });
  beforeEach(async () => {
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
  afterEach(async () => { await app.close(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it("waits for explicit confirmation even when the model already supplied a date and time", async () => {
    vi.stubEnv("AGENT_LLM_API_KEY", "local-test-placeholder");
    await configure({position_id:position});
    app.db.prepare("UPDATE service_positions SET data_json=? WHERE id=?")
      .run(JSON.stringify({interview_time_text:"每天14:00面试"}),position);
    let confirmed = false;
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({model:"deepseek-chat",choices:[{message:{content:JSON.stringify({
      messages:[{type:"text",content:"好的"}],capture:{name:"张三",phone:"13800138000"},
      interview:{date:"2026-12-01",time:"14:00",confirmed},handoff:false,done:false,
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

  it("validates and round-trips settings, rejects unknown fields and missing group", async () => {
    const listed = await app.inject({url:"/api/v1/agent/devices",headers:admin});
    expect(listed.json().items.find((x:{id:number})=>x.id===deviceId)).toMatchObject({appointment_dispatch_enabled:true,appointment_remark_template:"{姓名}{手机号}"});
    for (const template of ["{姓名}","{姓名}{手机号}{随便}","{姓名}{手机号}\n", "{姓名}{手机号}{"]) {
      expect((await configure({appointment_remark_template:template})).statusCode).toBe(422);
    }
    expect(validRemarkTemplate("{城市}-{姓名}-{手机号}")).toBe(true);
    expect((await configure({group_chat:""})).statusCode).toBe(422);
  });

  it("queues once, isolates old clients, and creates exactly one notice after verified readback", async () => {
    archive();
    app.db.prepare("INSERT INTO recipient_bindings VALUES (?,?,?,'verified','CR-old')").run(code,account,cid);
    expect(queueAppointmentDispatch(app.db,code,cid)).toBe(true);
    queueAppointmentDispatch(app.db,code,cid);
    expect(app.db.prepare("SELECT COUNT(*) n FROM appointment_dispatch").get()).toMatchObject({n:1});
    expect((await call("claim")).json().command).toBeNull();
    expect((await call("claim?only=appointment_remark")).json().command).toBeNull();
    const cmd = await claim(); expect(cmd.kind).toBe("appointment_remark");
    expect((await call("appointment-check",{command_id:cmd.id,lease_token:cmd.lease_token})).json().ok).toBe(true);
    expect((await receipt(cmd,{status:"succeeded",message_id:proof("wrong")})).statusCode).toBe(422);
    expect(app.db.prepare("SELECT COUNT(*) n FROM bridge_commands WHERE kind='appointment_notice'").get()).toMatchObject({n:0});
    const result = await receipt(cmd,{status:"succeeded",message_id:proof()}); expect(result.statusCode,result.body).toBe(200);
    expect((await receipt(cmd,{status:"succeeded",message_id:proof()})).statusCode).toBe(200);
    expect(app.db.prepare("SELECT * FROM recipient_bindings WHERE conversation_id=?").get(cid)).toMatchObject({status:"verified",remark:"张三13800138000"});
    expect(appointmentDispatchState(app.db,code,cid)).toMatchObject({status:"notice_pending",verified:true});
    expect((await call("claim")).json().command).toBeNull();
    const notice = await claim(); expect(notice).toMatchObject({kind:"appointment_notice",content:"张三13800138000",contact_id:"R:registration",appointment_account_id:account});
    expect((await receipt(notice,{status:"succeeded",message_id:"simulated:1",simulated:true})).statusCode).toBe(422);
    expect((await receipt(notice,{status:"succeeded",message_id:"R:wrong:1"})).statusCode).toBe(422);
    expect((await receipt(notice,{status:"succeeded",message_id:"R:registration:1"})).statusCode).toBe(200);
    expect(appointmentDispatchState(app.db,code,cid)?.status).toBe("sent");
    expect(app.db.prepare("SELECT COUNT(*) n FROM bridge_commands WHERE kind='appointment_notice'").get()).toMatchObject({n:1});
    const listed = await app.inject({url:"/api/v1/agent/archive/list",headers:admin});
    expect(listed.json().items.find((item:{session_key:string})=>item.session_key===cid)).toMatchObject({
      notify_status:"sent",group_chat:"报名群",appointment_dispatch:{verified:true,remark:"张三13800138000"},
    });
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
    if(change==="account") await call("heartbeat",{state:"online",account_id:"other"});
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
    const notice=await claim(); await receipt(notice,{status:"succeeded",message_id:"R:registration:123"});
    await configure({appointment_dispatch_enabled:false});
    expect(queueAppointmentDispatch(app.db,code,cid)).toBe(true);
    expect(app.db.prepare("SELECT COUNT(*) n FROM bridge_commands").get()).toMatchObject({n:2});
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
    queueDifyGroupNotification(app.db,code,key,{title:"岗位",factory:"工厂"});
    expect((await claim()).kind).toBe("appointment_remark");
    expect(app.db.prepare("SELECT COUNT(*) n FROM bridge_commands WHERE idempotency_key LIKE 'dify-group-notify:%'").get()).toMatchObject({n:0});
    await configure({appointment_dispatch_enabled:false});
    const another="dify:legacy"; archive(another);
    app.db.prepare("UPDATE agent_archive SET dify_device_code=?,dify_account_id=?,dify_external_session=? WHERE session_key=?").run(code,account,cid,another);
    queueDifyGroupNotification(app.db,code,another,{title:"岗位",factory:"工厂"});
    expect(app.db.prepare("SELECT COUNT(*) n FROM bridge_commands WHERE idempotency_key LIKE 'dify-group-notify:%'").get()).toMatchObject({n:1});
  });
});
