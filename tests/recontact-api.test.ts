import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";
import { noteRecontactCapability, parseRecontactParts, queueRecontactBatch, recontactTarget } from "../src/modules/recontact/recontact.js";
import { DeviceBridgeStore } from "../src/modules/messaging/device-bridge.js";

const base = "/api/v1/recontact";
const device = "recontact-test-device";
const part = { kind: "text", value: "还想了解这个岗位吗？", delay_ms: 0 };
const rule = { enabled: true, wait_minutes: 30, start_minute: 540, end_minute: 1260, parts: [part] };

describe("recontact management API", () => {
  let app: FastifyInstance;
  let admin: Record<string, string>;

  function setDevice(headers: Record<string, string>, enabled: boolean) {
    return app.inject({ method: "PUT", url: `${base}/devices/${device}`, headers, payload: { enabled } });
  }

  async function login(username: string) {
    const response = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username, password: "local-demo-only" } });
    expect(response.statusCode).toBe(200);
    return { authorization: `Bearer ${response.json().access_token}` };
  }

  beforeEach(async () => {
    vi.stubEnv("REA_DATABASE_PATH", ":memory:");
    vi.stubEnv("REA_SEED_FIXTURES", "1");
    app = buildServer();
    admin = await login("local-admin");
    const data = { device_code: device, position_id: 101, agent_position_id: 101, reply_provider: "agent" };
    app.db.prepare("INSERT INTO service_positions(id,position_name,city_id,data_json) VALUES (101,'复聊测试岗位',3,?)")
      .run(JSON.stringify({ work_address: "园区一号门", work_coordinates: "23.17,113.32" }));
    app.db.prepare("INSERT INTO agent_devices(device_name,data_json) VALUES ('复聊测试设备',?)").run(JSON.stringify(data));
    app.db.prepare("INSERT INTO bridge_devices(device_code,token_hash,account_id,state,heartbeat_at) VALUES (?,'hash','100','online',?)")
      .run(device, Date.now());
    app.db.prepare(`INSERT INTO windows_runtime_health(device_code,observed_at,wecom_available,reply_ready,reason,sync_state,backlog)
      VALUES (?,?,1,1,'ready','current',0)`).run(device, Date.now());
    for (const id of [101, 102]) {
      app.db.prepare(`INSERT INTO agent_conversations(id,device_code,customer_id,nickname,external_conversation_id,last_msg_at)
        VALUES (?,?,?,?,?,datetime('now','-4 days'))`).run(id, device, id, `候选人 ${id}`, `S:100_${id}`);
      app.db.prepare("INSERT INTO bridge_contacts(device_code,contact_id,customer_id) VALUES (?,?,?)").run(device, `S:100_${id}`, id);
      app.db.prepare(`INSERT INTO agent_messages(device_code,customer_id,direction,content,created_at)
        VALUES (?,?,'inbound','了解了',datetime('now','-4 days'))`).run(device, id);
    }
    noteRecontactCapability(app.db,device,"100",Date.now());
  });

  afterEach(async () => { await app?.close(); vi.unstubAllEnvs(); });

  it('round-trips a day-before reminder with validated time and template fields', async () => {
    const url=base+'/interview-reminders/101';
    const initial=await app.inject({method:'GET',url,headers:admin});
    expect(initial.statusCode).toBe(200);
    expect(initial.json().item).toMatchObject({enabled:false,send_minute:1080});
    const payload={enabled:true,send_minute:1110,template:'{姓名}，明天{面试时间}记得参加面试。'};
    const saved=await app.inject({method:'PUT',url,headers:admin,payload});
    expect(saved.statusCode,saved.body).toBe(200);
    expect((await app.inject({method:'GET',url,headers:admin})).json().item).toEqual(payload);
    for(const invalid of [{...payload,send_minute:1400},{...payload,template:'日期{不支持}'},{...payload,enabled:'yes'}]) {
      expect((await app.inject({method:'PUT',url,headers:admin,payload:invalid})).statusCode).toBe(422);
    }
  });

  it("round-trips rules and their ordered parts using the configured position", async () => {
    const options = await app.inject({ method: "GET", url: `${base}/options`, headers: admin });
    expect(options.statusCode).toBe(200);
    expect(options.json().locations).toEqual(expect.arrayContaining([
      { position_id: 101, name: "岗位工作地点", key: "@work_address", address: "园区一号门", mappable: true },
    ]));
    const ordered = [{ kind: "location", value: "@work_address", delay_ms: 0 }, { ...part, delay_ms: 4500 }];
    const url = `${base}/rules/101/work_location`;
    const payload = { ...rule, parts: ordered };
    const saved = await app.inject({ method: "PUT", url, headers: admin, payload });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().item).toMatchObject({ ...payload, position_id: 101, stage: "work_location" });
    const loaded = await app.inject({ method: "GET", url: `${base}/rules?position_id=101`, headers: admin });
    expect(loaded.json().items).toEqual([expect.objectContaining({ ...payload, stage: "work_location" })]);
    expect((await app.inject({ method: "PUT", url, headers: admin, payload: { ...payload, start_minute: 539 } })).statusCode).toBe(422);
    expect((await app.inject({ method: "PUT", url, headers: admin, payload: { ...payload, parts: [{ kind: "video", value: "missing.mp4", delay_ms: 0 }] } })).statusCode).toBe(422);
    const second_round = { wait_minutes: 15, parts: [{ ...part, value: "第二轮" }] };
    const two = await app.inject({ method: "PUT", url, headers: admin, payload: { ...payload, second_round } });
    expect(two.json().item.second_round).toEqual(second_round);
    expect((await app.inject({ method: "PUT", url, headers: admin, payload })).json().item.second_round).toEqual(second_round);
    expect((await app.inject({ method: "PUT", url, headers: admin, payload: { ...payload, second_round: { ...second_round, wait_minutes: 0 } } })).statusCode).toBe(422);
    expect((await app.inject({ method: "PUT", url, headers: admin, payload: { ...payload, second_round: null } })).json().item.second_round).toBeNull();
  });

  it("requires an accessible position and a recruiting user", async () => {
    const recruiter = await login("local-recruiter");
    const customer = await login("local-customer");
    expect((await app.inject({ method: "GET", url: `${base}/options`, headers: customer })).statusCode).toBe(403);
    expect((await app.inject({ method: "PUT", url: `${base}/rules/101/work_location`, headers: recruiter, payload: rule })).statusCode).toBe(403);
    app.db.prepare(`INSERT OR IGNORE INTO user_scope_assignments(user_id,scope_type,scope_id)
      SELECT id,'device',? FROM users WHERE username='local-recruiter'`).run(device);
    expect((await app.inject({ method: "GET", url: `${base}/rules?position_id=101`, headers: recruiter })).statusCode).toBe(200);
    expect((await app.inject({ method: "PUT", url: `${base}/rules/101/work_location`, headers: recruiter, payload: rule })).statusCode).toBe(403);
    const list = await app.inject({ method: "GET", url: `${base}/candidates?position_id=101&days=3`, headers: recruiter });
    expect(list.statusCode).toBe(200);
    expect(list.json().items).toEqual(expect.arrayContaining([expect.objectContaining({ id: 101, nickname: "候选人 101" })]));
    expect(list.json().items[0]).not.toHaveProperty("contact_id");
    expect(list.json().items[0]).not.toHaveProperty("account_id");
  });

  it("edits pending task wording/time with scoped access and rejects stale or sending edits",async()=>{
    const recruiter=await login("local-recruiter");
    const at=Date.now(),due=new Date(at);due.setUTCHours(2,0,0,0);if(due.getTime()<=at) due.setUTCDate(due.getUTCDate()+1);
    app.db.prepare(`INSERT INTO recontact_jobs(id,tenant_id,position_id,conversation_id,customer_id,device_code,account_id,contact_id,provider,mode_generation,source,origin_key,baseline_inbound_id,due_at,created_at,schedule_json)
      VALUES (99,1,101,101,101,?,'100','S:100_101','agent','','auto','task-edit',?,?,?,?)`)
      .run(device,app.db.prepare("SELECT MAX(id) n FROM agent_messages WHERE customer_id=101").get()!.n,due.getTime(),at,
        JSON.stringify({rounds:[{enabled:true,mode:"after",wait_minutes:60,text:"old"}],min_gap_minutes:60,expiry_minutes:1440}));
    app.db.prepare("INSERT INTO recontact_steps(job_id,seq,kind,content,value,payload,delay_ms,due_at) VALUES (99,1,'text','old','old','old',0,?)").run(due.getTime());
    const url=base+"/jobs/99";
    const pause=(headers:Record<string,string>,revision=1)=>app.inject({method:"PATCH",url,headers,payload:{action:"pause",revision}});
    expect((await pause(recruiter)).statusCode).toBe(409);
    app.db.prepare("INSERT INTO user_scope_assignments(user_id,scope_type,scope_id) SELECT id,'device',? FROM users WHERE username='local-recruiter'").run(device);
    expect((await pause(recruiter)).statusCode).toBe(200);
    expect((await pause(recruiter)).statusCode).toBe(409);
    expect((await app.inject({method:"PATCH",url,headers:recruiter,payload:{action:"edit",revision:2,steps:[]}})).statusCode).toBe(422);
    const list=await app.inject({method:"GET",url:base+"/jobs",headers:recruiter});
    expect(list.json().items[0]).toMatchObject({status:"paused",revision:2,editable:true,steps:[{seq:1}]});
    app.db.prepare("UPDATE recontact_jobs SET status='sending' WHERE id=99").run();
    expect((await pause(admin,2)).statusCode).toBe(409);
  });

  it("stores opt-in interview schedules, rejects invalid timings, and preserves legacy rules",async()=>{
    const schedule={rounds:[
      {enabled:true,mode:"after",wait_minutes:360,text:"六小时话术"},
      {enabled:true,mode:"after",wait_minutes:720,text:"十二小时话术"},
      {enabled:true,mode:"next_day",wait_minutes:1440,text:"次日话术"},
    ],min_gap_minutes:60,expiry_minutes:1440};
    const url=base+"/rules/101/interview_invite";
    const save=(extra={})=>app.inject({method:"PUT",url,headers:admin,payload:{...rule,enabled:false,parts:[],schedule,...extra}});
    const response=await save();
    expect(response.statusCode).toBe(200);
    expect(response.json().item).toMatchObject({enabled:false,schedule,parts:[],second_round:null});
    expect(app.db.prepare("SELECT COUNT(*) n FROM recontact_jobs").get()!.n).toBe(0);
    expect((await save({enabled:true})).statusCode).toBe(200);
    expect((await save({schedule:{...schedule,rounds:[schedule.rounds[1],schedule.rounds[0]]}})).statusCode).toBe(422);
    expect((await save({schedule:{...schedule,min_gap_minutes:0}})).statusCode).toBe(422);
    expect((await app.inject({method:"PUT",url:base+"/rules/101/work_location",headers:admin,payload:{...rule,schedule}})).statusCode).toBe(422);
    const old=await save({schedule:null,parts:[part]});
    expect(old.json().item).toMatchObject({schedule:null,parts:[part]});
    expect((await app.inject({method:"GET",url:base+"/options",headers:admin})).json().devices[0].interview_followup_ready).toBe(false);
  });

  it("preserves the previewed batch, skips new inbound, and confirms only once", async () => {
    expect((await setDevice(admin, true)).statusCode).toBe(200);
    const template = await app.inject({ method: "POST", url: `${base}/templates`, headers: admin,
      payload: { name: "岗位问候", position_id: 101, parts: [part] } });
    expect(template.statusCode).toBe(200);
    const templates = await app.inject({ method: "GET", url: `${base}/templates`, headers: admin });
    expect(templates.json().items).toEqual([template.json().item]);
    const preview = await app.inject({ method: "POST", url: `${base}/batches/preview`, headers: admin,
      payload: { conversation_ids: [101, 102], template_ids: { 101: template.json().item.id }, days: 3 } });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({ token: expect.any(String), items: [
      { id: 101, parts: [part], reason: "" }, { id: 102, parts: [part], reason: "" },
    ] });
    expect((app.db.prepare("SELECT count(*) AS n FROM recontact_jobs").get() as { n: number }).n).toBe(0);
    app.db.prepare("INSERT INTO agent_messages(device_code,customer_id,direction,content) VALUES (?,101,'inbound','我再想想')").run(device);
    const payload = { token: preview.json().token };
    const sent = await app.inject({ method: "POST", url: `${base}/batches`, headers: admin, payload });
    expect(sent.statusCode).toBe(200);
    expect(sent.json()).toMatchObject({ created: 1, skipped: [{ id: 101, reason: "候选人已回复" }] });
    const repeated = await app.inject({ method: "POST", url: `${base}/batches`, headers: admin, payload });
    expect(repeated.json()).toEqual(sent.json());
    const jobs = await app.inject({ method: "GET", url: `${base}/jobs?position_id=101`, headers: admin });
    expect(jobs.json().items).toEqual([expect.objectContaining({ conversation_id: 102, source: "batch" })]);
    const searched = await app.inject({ method: "GET", url: `${base}/jobs?q=101`, headers: admin });
    expect(searched.json().items).toEqual([]);
  });

  it("reports a timed-out send as awaiting a receipt when the operator tries to requeue it", async () => {
    const clock = vi.spyOn(Date,"now").mockReturnValue(Date.parse("2026-12-13T12:00:00+08:00"));
    try {
      const bridge = new DeviceBridgeStore(app.db);
      bridge.heartbeat(device,"online","100");
      noteRecontactCapability(app.db,device,"100",Date.now());
      app.db.prepare("UPDATE windows_runtime_health SET observed_at=? WHERE device_code=?").run(Date.now(),device);
      expect((await setDevice(admin,true)).statusCode).toBe(200);
      const target = recontactTarget(app.db,101,0,Date.now(),"batch")!;
      const id = queueRecontactBatch(app.db,target,parseRecontactParts(app.db,101,[part]),"review-timeout",target.baseline_inbound_id);
      expect(bridge.claim(device,"",true)?.kind).toBe("recontact");
      clock.mockReturnValue(Date.now()+60_001);
      bridge.heartbeat(device,"online","100");
      expect(bridge.claim(device,"",true)).toBeNull();
      const response = await app.inject({method:"POST",url:`${base}/jobs/${id}/review`,headers:admin,payload:{resolution:"not_sent"}});
      expect(response.statusCode).toBe(409);
      expect(response.json().detail).toBe("尚未收到客户端本次执行回执，暂不能重新排队");
      expect(app.db.prepare("SELECT status FROM recontact_jobs WHERE id=?").get(id!)?.status).toBe("unknown");
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps preview tokens user-bound and checks changes to the displayed location", async () => {
    expect((await setDevice(admin, true)).statusCode).toBe(200);
    const template = await app.inject({ method: "POST", url: `${base}/templates`, headers: admin, payload: {
      name: "地点问候", position_id: 101, parts: [{ kind: "location", value: "@work_address", delay_ms: 0 }],
    } });
    expect(template.statusCode).toBe(200);
    const preview = await app.inject({ method: "POST", url: `${base}/batches/preview`, headers: admin,
      payload: { conversation_ids: [101], template_id: template.json().item.id } });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().items[0].parts[0].value).toContain("园区一号门");
    const payload = { token: preview.json().token };
    const recruiter = await login("local-recruiter");
    expect((await app.inject({ method: "POST", url: `${base}/batches`, headers: recruiter, payload })).statusCode).toBe(404);
    app.db.prepare("UPDATE service_positions SET data_json=json_set(data_json,'$.work_address','园区二号门') WHERE id=101").run();
    const result = await app.inject({ method: "POST", url: `${base}/batches`, headers: admin, payload });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({ created: 0, skipped: [{ id: 101, reason: "模板引用的素材或地点已变化" }] });
  });

  it("lets operators select tentative refusals but excludes an earlier do-not-contact request", async () => {
    expect((await setDevice(admin, true)).statusCode).toBe(200);
    const insert = app.db.prepare("INSERT INTO agent_messages(device_code,customer_id,direction,content,created_at) VALUES (?,?,'inbound',?,datetime('now','-4 days'))");
    insert.run(device, 101, "暂时不考虑");
    app.db.prepare(`INSERT INTO agent_conversations(device_code,customer_id,nickname,external_conversation_id,account_id)
      VALUES ('previous-device',202,'候选人 102','S:102_100','100')`).run();
    insert.run("previous-device", 202, "谢谢，请不要再联系我。");
    insert.run(device, 102, "了解了");
    expect(recontactTarget(app.db, 101)?.reason).toBe("候选人意愿较低，仅可人工选择复聊");
    const list = await app.inject({ url: `${base}/candidates?days=3`, headers: admin });
    expect(list.json().items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 101, intent: "low", intent_evidence: "暂时不考虑", reason: "" }),
      expect.objectContaining({ id: 102, intent: "do_not_contact", reason: "候选人要求不再联系" }),
    ]));
    const lowOnly = await app.inject({ url: `${base}/candidates?days=3&intent=low`, headers: admin });
    expect(lowOnly.json().items.map((item: {id: number}) => item.id)).toEqual([101]);
    const template = await app.inject({ method: "POST", url: `${base}/templates`, headers: admin,
      payload: { name: "人工问候", position_id: 101, parts: [part] } });
    const preview = await app.inject({ method: "POST", url: `${base}/batches/preview`, headers: admin,
      payload: { conversation_ids: [101, 102], template_id: template.json().item.id } });
    expect(preview.json().items).toMatchObject([{ id: 101, reason: "" }, { id: 102, reason: "候选人要求不再联系" }]);
    const sent = await app.inject({ method: "POST", url: `${base}/batches`, headers: admin, payload: { token: preview.json().token } });
    expect(sent.json()).toEqual({ created: 1, skipped: [{ id: 102, reason: "候选人要求不再联系" }] });
    insert.run(device, 101, "请别再联系我。");
    expect(recontactTarget(app.db, 101, 0, Date.now(), "batch")?.reason).toBe("候选人要求不再联系");
  });

  it("opens only the current available WeCom account and allows its recruiter to pause it", async () => {
    const recruiter = await login("local-recruiter");
    expect((await setDevice(recruiter, true)).statusCode).toBe(403);
    const original = await app.inject({ method: "GET", url: `${base}/options`, headers: admin });
    expect(original.json()).toMatchObject({ can_edit_rules: true, devices: expect.arrayContaining([
      expect.objectContaining({ code: device, recontact_enabled: false, recontact_account_ready: true }),
    ]) });
    const enabled = await setDevice(admin, true);
    expect(enabled.statusCode).toBe(200);
    expect(enabled.json()).toEqual({ enabled: true });
    app.db.prepare("UPDATE bridge_devices SET account_id='999' WHERE device_code=?").run(device);
    expect((await setDevice(admin, true)).statusCode).toBe(409);
    const switched = await app.inject({ method: "GET", url: `${base}/options`, headers: admin });
    expect(switched.json().devices).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: device, recontact_enabled: false, recontact_account_ready: false }),
    ]));
    app.db.prepare(`INSERT OR IGNORE INTO user_scope_assignments(user_id,scope_type,scope_id)
      SELECT id,'device',? FROM users WHERE username='local-recruiter'`).run(device);
    app.db.prepare("UPDATE bridge_devices SET state='offline' WHERE device_code=?").run(device);
    const paused = await setDevice(recruiter, false);
    expect(paused.statusCode).toBe(200);
    expect(paused.json()).toEqual({ enabled: false });
    const scoped = await app.inject({ method: "GET", url: `${base}/options`, headers: recruiter });
    expect(scoped.json()).toMatchObject({ can_edit_rules: false, devices: expect.arrayContaining([
      expect.objectContaining({ code: device, recontact_enabled: false }),
    ]) });
  });
});
