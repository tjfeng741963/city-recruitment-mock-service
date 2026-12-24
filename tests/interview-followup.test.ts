import { afterEach,beforeEach,describe,expect,it,vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { migrateDatabase } from "../src/db/migrate.js";
import { DeviceBridgeStore } from "../src/modules/messaging/device-bridge.js";
import { recordInboundMessage } from "../src/modules/messaging/inbound-store.js";
import { authorizeRecontactCommand,cancelInvalidRecontacts,conversationRecontactStatus,finishRecontactAnchor,manageRecontactJob,markDifyRecontactAnchor,markRecontactAnchor,noteInterviewInbound,pauseAutomaticRecontacts,pendingInterviewStage,queueDueRecontact,recontactJobs,reviewRecontactJob,setRecontactDevice } from "../src/modules/recontact/recontact.js";
import type { UserScope } from "../src/auth/user-scopes.js";
import { interviewRoundTimes,parseInterviewSchedule } from "../src/modules/recontact/interview-schedule.js";
import { defaultInterviewSchedule,interviewScheduleError,interviewSchedulePreview } from "../frontend-vue/src/components/recontact/recontact-view.js";

const HOUR=3600_000, code="followup-test", cid="S:self_candidate";
const schedule={rounds:[60,120,180].map((wait_minutes,i)=>({enabled:true,mode:"after" as const,wait_minutes,text:"固定话术"+(i+1)})),min_gap_minutes:60,expiry_minutes:1440};

describe("pending interview follow-up",()=>{
  let db:DatabaseSync,bridge:DeviceBridgeStore,now:number,t0:number,customer:number,conversation:number,turn:number;
  beforeEach(()=>{
    now=t0=Date.parse("2026-12-03T10:00:00+08:00"); turn=0;
    vi.spyOn(Date,"now").mockImplementation(()=>now);
    db=new DatabaseSync(":memory:"); migrateDatabase(db); bridge=new DeviceBridgeStore(db,()=>now);
    db.prepare("INSERT INTO service_positions(id,position_name,status,data_json) VALUES (9,'测试岗位','enabled','{}')").run();
    db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES (?,'enabled',?)").run(code,JSON.stringify({device_code:code,agent_position_id:9}));
    bridge.pair(code); bridge.heartbeat(code,"online","self"); customer=bridge.contact(code,cid,"测试联系人");
    bridge.claim(code,"",true); expect(setRecontactDevice(db,code,true,now)).toBe(true);
    conversation=Number(db.prepare("SELECT id FROM agent_conversations WHERE device_code=?").get(code)!.id);
    db.prepare("INSERT INTO recontact_rules(position_id,stage,enabled,wait_minutes,start_minute,end_minute,parts_json,schedule_json,enabled_at) VALUES (9,'interview_invite',1,5,540,1260,'[]',?,?)")
      .run(JSON.stringify(schedule),now);
  });
  afterEach(()=>{db.close();vi.restoreAllMocks();});
  function incoming(text="工作怎么样"){
    turn++;
    syncInbound(String(turn),text,now);
  }
  function syncInbound(messageId:string,text:string,sentAt:number){
    const eventId=bridge.inboundEvent(code,cid+":"+messageId,cid,text);
    expect(recordInboundMessage(db,{deviceCode:code,customerId:customer,content:text,eventId,
      sentAt:new Date(sentAt).toISOString(),wecomInboundId:messageId}).created).toBe(true);
    noteInterviewInbound(db,code,cid,text,eventId);
    cancelInvalidRecontacts(db,{device:code,customerId:customer},now);
  }
  function mark(provider:"agent"|"dify"="agent",question="工作怎么样"){
    const context={traceId:"trace-"+turn,deviceCode:code,sessionKey:cid,positionId:9,turnId:String(turn),question};
    return provider==="agent"?markRecontactAnchor(db,{...context,provider,stage:"interview_invite",binding:{accountId:"self",modeGeneration:""}})
      :markDifyRecontactAnchor(db,{...context,messages:[{type:"text",content:"你方便来面试吗？"}]});
  }
  function delivered(){finishRecontactAnchor(db,"trace-"+turn,code,cid,now);}
  function claim(delta=0,safe=true,defer=false){
    now+=delta;bridge.heartbeat(code,"online","self");
    return bridge.claim(code,"",true,false,defer,safe);
  }
  function sent(command:NonNullable<ReturnType<typeof claim>>){
    expect(authorizeRecontactCommand(db,code,command.id,command.lease_token,now)).toEqual({ok:true});
    bridge.receipt(code,command.id,command.lease_token,"succeeded",cid+":sent-"+turn+"-"+now);
  }
  function operator():UserScope {
    db.prepare("INSERT OR IGNORE INTO users(id,username,password_hash,role,tenant_id) VALUES (99,'operator','unused','recruiter',1)").run();
    return {userId:99,isAdmin:false,deviceCodes:[code],recruiterIds:[],recruiterDbIds:[],cityIds:[]};
  }
  it.each(["周一太久了", "明天不行吗？", "等不了那么久", "周一没空"])("stops the old invitation on a scheduling objection: %s",question=>{
    incoming();mark();delivered();
    incoming(question);
    expect(pendingInterviewStage(db,code,cid,9,question)).toBeUndefined();
    expect(mark("agent",question)).toBe(false);
    expect(claim(HOUR)).toBeNull();
  });
  it("rechecks the latest objection for a previously scheduled second round",()=>{
    incoming();mark();delivered();sent(claim(HOUR)!);
    db.prepare("UPDATE agent_messages SET content='周一太久了' WHERE direction='inbound'").run();
    expect(claim(HOUR)).toBeNull();
  });
  it("allows follow-up on an unrelated question about long working hours",()=>{
    incoming("加班太久了有补贴吗");expect(mark("agent","加班太久了有补贴吗")).toBe(true);
    delivered();expect(claim(HOUR)?.content).toBe("固定话术1");
  });
  it("retries only one proven recipient veto per step across reconciliation and restart",()=>{
    incoming();mark();delivered();
    const first=claim(HOUR)!;
    const blocked=(cmd:typeof first)=>bridge.receipt(code,cmd.id,cmd.lease_token,"failed","",false,"recontact-deferred:recipient_unverified");
    blocked(first);
    bridge=new DeviceBridgeStore(db,()=>now);
    expect(claim(30_000)).toBeNull();
    const retry=claim(90_000)!;
    expect(retry?.content).toBe(first.content);
    blocked(retry);
    expect(claim(120_000)).toBeNull();
    expect(db.prepare("SELECT status FROM recontact_jobs").get()!.status).toBe("failed");
    expect(db.prepare("SELECT count(*) n FROM bridge_commands WHERE kind='recontact'").get()!.n).toBe(2);
  });
  it("yields a definitely unsent part, retains wording/deadline and refunds only once",()=>{
    incoming();mark();delivered();const first=claim(HOUR)!;
    const due=db.prepare("SELECT due_at FROM recontact_steps WHERE seq=1").get()!.due_at;
    bridge.receipt(code,first.id,first.lease_token,"failed","",false,"recontact-deferred:normal_reply");
    bridge.receipt(code,first.id,first.lease_token,"failed","",false,"recontact-deferred:normal_reply");
    expect(db.prepare("SELECT attempts FROM recontact_interview_cycles").get()!.attempts).toBe(0);
    expect(db.prepare("SELECT status,due_at FROM recontact_steps WHERE seq=1").get()).toEqual({status:"pending",due_at:due});
    expect(claim()).toBeNull();
    const resumed=claim(30_000)!;expect(resumed.id).not.toBe(first.id);expect(resumed.content).toBe(first.content);sent(resumed);
    expect(db.prepare("SELECT attempts FROM recontact_interview_cycles").get()!.attempts).toBe(1);
  });
  it.each(["unknown","failed"] as const)("never requeues uncertain or ordinary failed receipt: %s",status=>{
    incoming();mark();delivered();const first=claim(HOUR)!;
    bridge.receipt(code,first.id,first.lease_token,status,"",false,status==="unknown"?"recontact-deferred:normal_reply":"foreground failed");
    expect(claim(HOUR)).toBeNull();
    expect(db.prepare("SELECT status FROM recontact_jobs").get()!.status).toBe(status);
    expect(db.prepare("SELECT attempts FROM recontact_interview_cycles").get()!.attempts).toBe(1);
  });
  it("cancels a yielded plan if its recipient replied before the receipt arrived",()=>{
    incoming();mark();delivered();const first=claim(HOUR)!;
    incoming("不参加面试");
    bridge.receipt(code,first.id,first.lease_token,"failed","",false,"recontact-deferred:normal_reply");
    expect(claim(HOUR)).toBeNull();
    expect(db.prepare("SELECT status FROM recontact_jobs").get()!.status).toBe("cancelled");
  });
  it("checks normal work between parts and does not hold the sender during the interval",()=>{
    incoming();mark();delivered();sent(claim(HOUR)!);
    bridge.enqueue({deviceCode:code,customerId:customer,content:"岗位咨询的人工回复",idempotencyKey:"between-parts"});
    const manual=claim(HOUR,true,true)!;expect(manual.kind).not.toBe("recontact");
    bridge.receipt(code,manual.id,manual.lease_token,"succeeded",cid+":manual");
    expect(claim(0,true,true)).toBeNull();expect(claim()!.content).toBe("固定话术2");
  });
  it("lets a scoped operator pause, edit and resume idle plans with an audit trail",()=>{
    incoming();mark();delivered();const scope=operator();
    const job=db.prepare("SELECT id FROM recontact_jobs").get()!;
    expect(manageRecontactJob(db,Number(job.id),scope,{action:"pause",revision:1})).toBe(true);
    expect(claim(HOUR)).toBeNull();expect(mark()).toBe(true);
    expect(db.prepare("SELECT COUNT(*) n FROM recontact_jobs").get()!.n).toBe(1);
    const steps=[2,3,4].map((hours,i)=>({seq:i+1,due_at:now+hours*HOUR,text:"运营修改"+(i+1)}));
    expect(manageRecontactJob(db,Number(job.id),scope,{action:"edit",revision:2,steps})).toBe(true);
    expect(manageRecontactJob(db,Number(job.id),scope,{action:"resume",revision:2})).toBe(false);
    expect(manageRecontactJob(db,Number(job.id),scope,{action:"resume",revision:3})).toBe(true);
    expect(claim()).toBeNull();const first=claim(2*HOUR)!;expect(first.content).toBe("运营修改1");sent(first);
    expect(db.prepare("SELECT action FROM recontact_task_changes ORDER BY id").all()).toEqual([{action:"pause"},{action:"edit"},{action:"resume"}]);
  });
  it("rejects an edit after claim and rolls back an invalid multi-round edit",()=>{
    incoming();mark();delivered();const scope=operator(),id=Number(db.prepare("SELECT id FROM recontact_jobs").get()!.id);
    const steps=[1,2,3].map((hours,i)=>({seq:i+1,due_at:now+hours*HOUR,text:"changed"}));
    expect(manageRecontactJob(db,id,{...scope,deviceCodes:[]},{action:"pause",revision:1})).toBe(false);
    expect(()=>manageRecontactJob(db,id,scope,{action:"edit",revision:1,steps:steps.map((s,i)=>i===2?{...s,text:""}:s)})).toThrow();
    expect(db.prepare("SELECT content FROM recontact_steps WHERE seq=1").get()!.content).toBe("固定话术1");
    expect(db.prepare("SELECT COUNT(*) n FROM recontact_task_changes").get()!.n).toBe(0);
    claim(HOUR);
    expect(manageRecontactJob(db,id,scope,{action:"edit",revision:1,steps})).toBe(false);
  });
  it("does not revive paused plans after new inbound or rule disable",()=>{
    incoming();mark();delivered();const scope=operator(),id=Number(db.prepare("SELECT id FROM recontact_jobs").get()!.id);
    expect(manageRecontactJob(db,id,scope,{action:"pause",revision:1})).toBe(true);
    incoming("我会去参加面试");
    expect(manageRecontactJob(db,id,scope,{action:"resume",revision:2})).toBe(false);
    expect(db.prepare("SELECT status FROM recontact_jobs").get()!.status).toBe("cancelled");
  });
  it.each([0,1])("only allowed old customers can follow a new delivered invitation: allowed=%s",allowed=>{
    db.prepare("INSERT INTO old_customer_baselines(tenant_id,account_id,received_at) VALUES (1,'self',?)").run(now);
    db.prepare("INSERT INTO old_customer_members(tenant_id,account_id,conversation_id,nickname,allowed) VALUES (1,'self',?,'测试联系人',?)").run(cid,allowed);
    incoming();mark();delivered();
    const command=claim(HOUR);
    if(allowed) {expect(command).not.toBeNull();sent(command!);}
    else expect(command).toBeNull();
  });
  it("never backfills old invitations when allowed customers are enabled later",()=>{
    incoming();mark();
    db.prepare("UPDATE recontact_rules SET enabled_at=?").run(now+1);
    delivered();expect(claim(HOUR)).toBeNull();
  });
  it("a paused local round blocks its own follow-up without stopping another client's queue",()=>{
    incoming();mark();delivered();
    now+=HOUR;
    db.prepare("INSERT INTO client_reply_queue(device_code,account_id,epoch,sequence,observed_at,received_at,total,executable,items_json) VALUES (?,?, 'run',1,?,?,1,0,?)")
      .run(code,"self",now,now,JSON.stringify([{conv_id:cid,state:"paused"}]));
    expect(claim()).toBeNull();
  });
  it.each(["agent","dify"] as const)("starts %s only after delivery, with absolute round deadlines",provider=>{
    if(provider==="dify") db.prepare("UPDATE agent_devices SET data_json=json_set(data_json,'$.reply_provider','dify','$.position_id',9)").run();
    incoming();expect(mark(provider)).toBe(true);expect(claim(2*HOUR)).toBeNull();
    delivered();
    const steps=db.prepare("SELECT due_at FROM recontact_steps ORDER BY seq").all();
    expect(steps.map(s=>s.due_at)).toEqual([now+HOUR,now+2*HOUR,now+3*HOUR]);
    const first=claim(HOUR)!;expect(first.content).toBe("固定话术1");sent(first);
    expect(claim(HOUR-1)).toBeNull();const second=claim(1)!;expect(second.content).toBe("固定话术2");sent(second);
    const third=claim(HOUR)!;expect(third.content).toBe("固定话术3");sent(third);expect(claim(HOUR)).toBeNull();
    expect(db.prepare("SELECT attempts FROM recontact_interview_cycles").get()!.attempts).toBe(3);
  });
  it("never backfills historical conversations, and requires the upgraded client",()=>{
    incoming();expect(claim(4*HOUR)).toBeNull();
    expect(db.prepare("SELECT COUNT(*) n FROM recontact_jobs").get()!.n).toBe(0);
    mark();delivered();expect(claim(HOUR,false)).toBeNull();
    expect(claim()!.content).toBe("固定话术1");
  });
  it("sends only the latest overdue round after restart, with no catch-up burst",()=>{
    incoming();mark();delivered();bridge=new DeviceBridgeStore(db,()=>now);
    const last=claim(4*HOUR)!;expect(last.content).toBe("固定话术3");sent(last);
    expect(claim()).toBeNull();
    expect(db.prepare("SELECT status FROM recontact_steps ORDER BY seq").all()).toEqual([{status:"cancelled"},{status:"cancelled"},{status:"sent"}]);
  });
  it("stops old plans on inbound, rearms only after a normal reply receipt, and keeps the cycle cap",()=>{
    incoming();mark();delivered();sent(claim(HOUR)!);
    incoming("再考虑一下");expect(pendingInterviewStage(db,code,cid,9,"再考虑一下")).toBe("interview_invite");
    expect(claim()).toBeNull();mark("agent","再考虑一下");expect(claim(HOUR)).toBeNull();
    delivered();
    expect(claim(HOUR)).toBeNull();
    const second=claim(HOUR)!;
    expect(second.content).toBe("固定话术2");
    sent(second);
    const third=claim(HOUR)!;
    expect(third.content).toBe("固定话术3");
    sent(third);
    expect(claim(HOUR)).toBeNull();
    incoming("时间还没确定");
    expect(pendingInterviewStage(db,code,cid,9,"时间还没确定")).toBeUndefined();
    expect(mark("agent","时间还没确定")).toBe(false);
    expect(db.prepare("SELECT COUNT(*) n FROM recontact_interview_cycles").get()!.n).toBe(1);
    expect(db.prepare("SELECT attempts FROM recontact_interview_cycles").get()!.attempts).toBe(3);
  });
  it("retains the new plan while a cancelled send is waiting on a late receipt",()=>{
    incoming();mark();delivered();
    const first=claim(HOUR)!;
    expect(claim(60_001)).toBeNull();
    incoming("再考虑一下");mark("agent","再考虑一下");delivered();
    expect(db.prepare("SELECT consumed FROM recontact_anchors WHERE trace_id='trace-2'").get()?.consumed).toBe(0);
    expect(conversationRecontactStatus(db,code,customer)).toMatchObject({status:"unplanned",reason:"等待上一条复聊结果核对"});
    expect(claim()).toBeNull();
    bridge.receipt(code,first.id,first.lease_token,"succeeded",cid+":late");
    expect(claim(HOUR)).toBeNull();
    expect(db.prepare("SELECT status,due_at FROM recontact_jobs ORDER BY id DESC LIMIT 1").get())
      .toEqual({status:"scheduled",due_at:now+HOUR});
    expect(claim(HOUR)?.content).toBe("固定话术2");
  });
  it.each(["unsent","sent"] as const)("rechecks the last reserved round once its result is %s",outcome=>{
    db.prepare("UPDATE recontact_rules SET schedule_json=?").run(JSON.stringify({...schedule,rounds:[schedule.rounds[0]]}));
    incoming();mark();delivered();
    const first=claim(HOUR)!;
    expect(first.kind).toBe("recontact");
    incoming("再考虑一下");
    expect(pendingInterviewStage(db,code,cid,9,"再考虑一下")).toBe("interview_invite");
    expect(mark("agent","再考虑一下")).toBe(true);
    delivered();
    expect(claim()).toBeNull();
    if (outcome==="sent") bridge.receipt(code,first.id,first.lease_token,"succeeded",cid+":late");
    else bridge.receipt(code,first.id,first.lease_token,"failed","",false,"recontact-deferred:normal_reply");
    const next=claim(HOUR);
    if (outcome==="unsent") expect(next?.content).toBe("固定话术1");
    else {
      expect(next).toBeNull();
      expect(db.prepare("SELECT COUNT(*) AS n FROM recontact_jobs").get()?.n).toBe(1);
    }
  });
  it("reports an expired deferred plan after the old receipt finally settles",()=>{
    incoming();mark();delivered();
    const first=claim(HOUR)!;
    expect(claim(60_001)).toBeNull();
    incoming("再考虑一下");mark("agent","再考虑一下");delivered();
    expect(conversationRecontactStatus(db,code,customer)?.reason).toBe("等待上一条复聊结果核对");
    now+=25*HOUR;
    bridge.receipt(code,first.id,first.lease_token,"succeeded",cid+":late");
    expect(claim()).toBeNull();
    expect(conversationRecontactStatus(db,code,customer)).toMatchObject({status:"expired",reason:"跟进已过期，不补发"});
  });
  it("shows the current round, original overdue time and missing original delivery",()=>{
    incoming();
    expect(conversationRecontactStatus(db,code,customer)?.reason).toContain("未记录到");
    mark();
    expect(conversationRecontactStatus(db,code,customer)?.reason).toBe("原回复尚未确认发出");
    delivered();
    expect(conversationRecontactStatus(db,code,customer)).toMatchObject({status:"scheduled",round:1,due_at:t0+HOUR});
    now+=HOUR+60_000;
    expect(recontactJobs(db,operator(),{deviceCode:code})[0]).toMatchObject({
      status:"scheduled",next_round:1,overdue_since:t0+HOUR,reason:"等待客户端就绪",
    });
  });
  it("cancels only the replying candidate's old plan and releases an unclaimed send",()=>{
    for (let i=0;i<10;i++) {
      const contactId=i===0 ? cid : `S:self_other${i}`;
      const customerId=i===0 ? customer : bridge.contact(code,contactId,`测试客户${i}`);
      const eventId=bridge.inboundEvent(code,contactId+":1",contactId,"想了解岗位");
      recordInboundMessage(db,{deviceCode:code,customerId,content:"想了解岗位",eventId,sentAt:new Date(now).toISOString(),wecomInboundId:"1"});
      const traceId=`ten-${i}`;
      expect(markRecontactAnchor(db,{traceId,deviceCode:code,sessionKey:contactId,positionId:9,turnId:"1",
        provider:"agent",stage:"interview_invite",binding:{accountId:"self",modeGeneration:""}})).toBe(true);
      finishRecontactAnchor(db,traceId,code,contactId,now);
    }
    now+=HOUR;
    bridge.heartbeat(code,"online","self");
    queueDueRecontact(db,code,now,true);
    expect(db.prepare("SELECT status FROM bridge_commands WHERE kind='recontact'").get()?.status).toBe("queued");
    turn=1;
    incoming("再考虑一下");
    expect(db.prepare("SELECT COUNT(*) n FROM recontact_jobs WHERE status='scheduled'").get()?.n).toBe(9);
    expect(db.prepare("SELECT attempts FROM recontact_interview_cycles WHERE contact_id=?").get(cid)?.attempts).toBe(0);
    mark("agent","再考虑一下");delivered();
    expect(db.prepare("SELECT COUNT(*) n FROM recontact_jobs WHERE status='scheduled'").get()?.n).toBe(10);
  });
  it.each(["我不去了","考虑了一下，这个岗位不考虑了","我再考虑了一下还是不去了","我会准时去面试","不要再联系我"])("stops immediately for %s, even when already claimed",text=>{
    incoming();mark();delivered();const command=claim(HOUR)!;
    incoming(text);
    expect(authorizeRecontactCommand(db,code,command.id,command.lease_token,now).ok).toBe(false);
    expect(mark("agent",text)).toBe(false);
    expect(db.prepare("SELECT state FROM recontact_interview_cycles").get()!.state).toBe("closed");
  });
  it("treats a short acceptance after an actually sent invitation as decided",()=>{
    incoming();mark();delivered();
    bridge.observeOutbound(code,cid+":invite",cid,"你方便来面试吗？","测试联系人",new Date(now).toISOString());
    incoming("好的");
    expect(claim(HOUR)).toBeNull();
    expect(db.prepare("SELECT state FROM recontact_interview_cycles").get()!.state).toBe("closed");
  });
  it("does not interfere with manual commands while normal replies have priority",()=>{
    incoming();mark();delivered();expect(claim(HOUR,true,true)).toBeNull();
    bridge.enqueue({deviceCode:code,customerId:customer,content:"人工消息",idempotencyKey:"manual"});
    const manual=claim(0,true,true)!;
    expect(manual.content).toBe("人工消息");
    expect(claim()).toBeNull();
    bridge.receipt(code,manual.id,manual.lease_token,"succeeded",cid+":manual");
    db.prepare("INSERT INTO device_pending_snapshot(device_code,conv_id,captured_at) VALUES (?,?,?)").run(code,"another",now);
    expect(claim()).toBeNull();
    db.prepare("DELETE FROM device_pending_snapshot").run();
    const command=claim()!;
    db.prepare("INSERT INTO device_pending_snapshot(device_code,conv_id,captured_at) VALUES (?,?,?)").run(code,"another",now);
    expect(authorizeRecontactCommand(db,code,command.id,command.lease_token,now)).toMatchObject({ok:false,reason:"优先处理正常回复"});
  });
  it("orders an already queued follow-up behind a newer manual message and yields if it is already leased",()=>{
    incoming();mark();delivered();now+=HOUR;bridge.heartbeat(code,"online","self");
    queueDueRecontact(db,code,now,true);
    expect(db.prepare("SELECT status FROM bridge_commands WHERE kind='recontact'").get()?.status).toBe("queued");
    now+=1;
    bridge.enqueue({deviceCode:code,customerId:customer,content:"第一条人工消息",idempotencyKey:"manual-reply:1"});
    const firstManual=claim()!;
    expect(firstManual.content).toBe("第一条人工消息");
    expect(claim()).toBeNull();
    bridge.receipt(code,firstManual.id,firstManual.lease_token,"succeeded",cid+":manual-1");

    const followup=claim()!;
    expect(followup.kind).toBe("recontact");
    bridge.enqueue({deviceCode:code,customerId:customer,content:"第二条人工消息",idempotencyKey:"manual-reply:2"});
    expect(claim()).toBeNull();
    expect(authorizeRecontactCommand(db,code,followup.id,followup.lease_token,now))
      .toEqual({ok:false,reason:"优先处理正常回复"});
    for (let i=0;i<2;i++) {
      bridge.receipt(code,followup.id,followup.lease_token,"failed","",false,"recontact-deferred:normal_reply");
    }
    expect(db.prepare("SELECT attempts FROM recontact_interview_cycles").get()?.attempts).toBe(0);
    const secondManual=claim()!;
    expect(secondManual.content).toBe("第二条人工消息");
    bridge.receipt(code,secondManual.id,secondManual.lease_token,"succeeded",cid+":manual-2");
    expect(claim(30_000)?.content).toBe("固定话术1");
  });
  it("does not cancel a newer cycle for a late rejection or a lower same-time message ID",()=>{
    turn=100;incoming();mark();delivered();
    syncInbound("102","我不参加面试",now-1_000);
    syncInbound("99","我不参加面试",now);
    turn=99;
    expect(mark("agent","我不参加面试")).toBe(false);
    expect(db.prepare("SELECT status FROM recontact_jobs").get()?.status).toBe("scheduled");
    expect(db.prepare("SELECT state FROM recontact_interview_cycles").get()?.state).toBe("pending");
    syncInbound("103","我再考虑一下",now);
    expect(db.prepare("SELECT status,reason FROM recontact_jobs").get())
      .toEqual({status:"cancelled",reason:"候选人已回复"});
    expect(db.prepare("SELECT state FROM recontact_interview_cycles").get()?.state).toBe("pending");
  });
  it("still stops on an explicit opt-out synced from earlier in the conversation",()=>{
    incoming();mark();delivered();
    syncInbound("2","请不要再联系我",now-1_000);
    expect(db.prepare("SELECT status,reason FROM recontact_jobs").get())
      .toEqual({status:"cancelled",reason:"候选人要求不再联系"});
  });
  it("keeps an expired lease pending review and reconciles success after the operator cancels",()=>{
    incoming();mark();delivered();const command=claim(HOUR)!;
    const id=Number(db.prepare("SELECT id FROM recontact_jobs").get()!.id);
    expect(claim(60_001)).toBeNull();
    expect(()=>reviewRecontactJob(db,id,operator(),"not_sent")).toThrow("尚未收到客户端本次执行回执");
    expect(db.prepare("SELECT status FROM recontact_jobs").get()?.status).toBe("unknown");
    expect(reviewRecontactJob(db,id,operator(),"cancel")).toBe(true);
    bridge.receipt(code,command.id,command.lease_token,"succeeded",cid+":late");
    expect(db.prepare("SELECT status FROM recontact_jobs").get()?.status).toBe("cancelled");
    expect(db.prepare("SELECT status FROM recontact_steps ORDER BY seq").all())
      .toEqual([{status:"sent"},{status:"cancelled"},{status:"cancelled"}]);
    expect(claim(2*HOUR)).toBeNull();
  });
  it("preserves the original deadline for an approved retry and keeps an exhausted plan in review",()=>{
    incoming();mark();delivered();const first=claim(HOUR)!;
    const id=Number(db.prepare("SELECT id FROM recontact_jobs").get()!.id);
    const due=db.prepare("SELECT due_at FROM recontact_steps WHERE seq=1").get()!.due_at;
    bridge.receipt(code,first.id,first.lease_token,"unknown");
    now+=1_000;
    expect(reviewRecontactJob(db,id,operator(),"not_sent")).toBe(true);
    expect(db.prepare("SELECT status,due_at FROM recontact_steps WHERE seq=1").get()).toEqual({status:"pending",due_at:due});
    const second=claim()!;
    bridge.receipt(code,second.id,second.lease_token,"unknown");
    expect(reviewRecontactJob(db,id,operator(),"not_sent")).toBe(true);
    const third=claim()!;
    bridge.receipt(code,third.id,third.lease_token,"unknown");
    expect(()=>reviewRecontactJob(db,id,operator(),"not_sent")).toThrow("已达到发送尝试上限");
    expect(db.prepare("SELECT status FROM recontact_jobs").get()?.status).toBe("unknown");
  });
  it("AI pause permanently cancels old automatic plans without revoking manual access",()=>{
    incoming();mark();delivered();const command=claim(HOUR)!;
    db.prepare("INSERT INTO agent_account_controls(device_code,tenant_id,paused,updated_at) VALUES (?,1,1,?)").run(code,now);
    pauseAutomaticRecontacts(db,code);
    db.prepare("UPDATE agent_account_controls SET paused=0").run();
    expect(authorizeRecontactCommand(db,code,command.id,command.lease_token,now).ok).toBe(false);
    expect(db.prepare("SELECT consumed FROM recontact_anchors").get()!.consumed).toBe(1);
    incoming("谢谢");expect(mark("agent","谢谢")).toBe(false);
    incoming("我考虑好了，现在可以面试");expect(mark("agent","我考虑好了，现在可以面试")).toBe(true);
  });
  it("snapshots fixed wording and deadlines; disabled rules veto before final send",()=>{
    incoming();mark();delivered();
    db.prepare("UPDATE recontact_rules SET schedule_json=?").run(JSON.stringify({...schedule,rounds:[{...schedule.rounds[0],text:"新版"}]}));
    const first=claim(HOUR)!;expect(first.content).toBe("固定话术1");
    db.prepare("UPDATE recontact_rules SET enabled=0").run();
    expect(authorizeRecontactCommand(db,code,first.id,first.lease_token,now).ok).toBe(false);
  });
  it("does not send stale plans beyond the expiry window",()=>{
    incoming();mark();delivered();expect(claim(48*HOUR)).toBeNull();
    expect(db.prepare("SELECT status,reason FROM recontact_jobs").get()).toMatchObject({status:"cancelled",reason:"跟进已过期，不补发"});
  });
  it("does not reset an overdue round's expiry by passing through another quiet window",()=>{
    incoming();mark();delivered();
    expect(claim(12*HOUR)).toBeNull(); // 22:00, next window is tomorrow 09:00.
    expect(claim(35*HOUR)).toBeNull(); // missed another day; original round is stale.
    expect(db.prepare("SELECT reason FROM recontact_jobs").get()!.reason).toBe("跟进已过期，不补发");
  });
  it.each(["我再考虑一下，但不去面试","我接受面试邀请"])("stops for an explicit decision mixed with tentative words: %s",text=>{
    incoming();mark();delivered();incoming(text);
    expect(db.prepare("SELECT state FROM recontact_interview_cycles").get()!.state).toBe("closed");
  });
  it("does not let broken follow-up data block manual command claims",()=>{
    incoming();mark();delivered();
    db.prepare("UPDATE recontact_jobs SET schedule_json='broken-json'").run();
    bridge.enqueue({deviceCode:code,customerId:customer,content:"人工消息",idempotencyKey:"manual-isolated"});
    expect(claim(HOUR)!.content).toBe("人工消息");
    expect(db.prepare("SELECT COUNT(*) n FROM bridge_commands WHERE kind='recontact'").get()!.n).toBe(0);
  });
  it("still cancels a broken plan when AI is paused and never revives it after resume",()=>{
    incoming();mark();delivered();
    db.prepare("UPDATE recontact_jobs SET schedule_json='broken-json'").run();
    db.prepare("INSERT INTO agent_account_controls(device_code,tenant_id,paused,updated_at) VALUES (?,1,1,?)").run(code,now);
    expect(()=>pauseAutomaticRecontacts(db,code)).not.toThrow();
    expect(db.prepare("SELECT status FROM recontact_jobs").get()!.status).toBe("cancelled");
    db.prepare("UPDATE agent_account_controls SET paused=0").run();
    expect(claim(HOUR)).toBeNull();
  });
  it("keeps the real send gap when short configured rounds become overdue",()=>{
    db.prepare("UPDATE recontact_rules SET schedule_json=?").run(JSON.stringify({...schedule,rounds:schedule.rounds.map((r,i)=>({...r,wait_minutes:i+1}))}));
    incoming();mark();delivered();sent(claim(60_000)!);
    expect(claim(60_000)).toBeNull();
    const latest=claim(59*60_000)!;expect(latest.content).toBe("固定话术3");sent(latest);
    expect(claim()).toBeNull();
  });
  it("keeps an uncertain send pending manual review and never replays it",()=>{
    incoming();mark();delivered();const first=claim(HOUR)!;
    bridge.receipt(code,first.id,first.lease_token,"unknown","");
    expect(claim(HOUR)).toBeNull();
    expect(db.prepare("SELECT status FROM recontact_jobs").get()!.status).toBe("unknown");
    expect(db.prepare("SELECT attempts FROM recontact_interview_cycles").get()!.attempts).toBe(1);
  });
  it("opens a new cycle after the limit only for renewed customer interest and a new invitation",()=>{
    db.prepare("UPDATE recontact_rules SET schedule_json=?").run(JSON.stringify({...schedule,rounds:[schedule.rounds[0]]}));
    incoming();mark();delivered();sent(claim(HOUR)!);
    incoming("谢谢");expect(mark("agent","谢谢")).toBe(false);
    incoming("现在可以安排面试吗？");expect(mark("agent","现在可以安排面试吗？")).toBe(true);
    delivered();expect(claim(HOUR)!.content).toBe("固定话术1");
    expect(db.prepare("SELECT state FROM recontact_interview_cycles ORDER BY rowid").all()).toEqual([{state:"closed"},{state:"pending"}]);
  });
  it("uses Beijing next-day time and collapses quiet-window collisions",()=>{
    const config=defaultInterviewSchedule();
    expect(interviewScheduleError(config)).toBe("");
    const parsed=parseInterviewSchedule(config), at=Date.parse("2026-12-03T20:00:00+08:00");
    expect(interviewRoundTimes(parsed,at,540,1260).map(r=>new Date(r.due_at).toISOString()))
      .toEqual(["2026-12-04T01:00:00.000Z","2026-12-04T01:00:00.000Z","2026-12-04T12:00:00.000Z"]);
    expect(()=>parseInterviewSchedule({...config,rounds:[config.rounds[1],config.rounds[0]]})).toThrow();
    expect(()=>parseInterviewSchedule({...config,rounds:[{...config.rounds[0],text:"【图片:x】"}]})).toThrow();
    expect(interviewScheduleError({...config,min_gap_minutes:0})).not.toBe("");
    expect(defaultInterviewSchedule()).not.toBe(config);
    expect(interviewSchedulePreview(config,"2026-12-03 20:00",540,1260))
      .toEqual(["第 1 轮：2026-12-04 09:00","第 2 轮：2026-12-04 09:00","第 3 轮：2026-12-04 20:00"]);
  });
});
