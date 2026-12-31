import {beforeEach,afterEach,describe,it,expect} from "vitest";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import {migrateDatabase} from "../src/db/migrate.js";
import {DeviceBridgeStore} from "../src/modules/messaging/device-bridge.js";
import {readReplyQueue,receptionSummary,requestReplyControl,syncReplyQueue} from "../src/modules/agent/client-reply-queue.js";
import {mainReplyBusy} from "../src/modules/recontact/recontact.js";

describe("client reply queue control protocol",()=>{
  let db:DatabaseSync;
  const now=Date.parse("2026-12-05T10:00:00Z"),device="queue",account="owner",epoch="run-1";
  const item=(state="pending",conv_id="S:owner_peer")=>({conv_id,message_id:"10",version:"v1",state,order:1,
    nickname:"客户",preview:"你好",queued_at:Math.floor(now/1000),count:2,error:"",reply_preview:"",priority:0});
  const snapshot=(sequence=1,items=[item()],extra={})=>({account_id:account,epoch,sequence,observed_at:now,items,
    total:items.length,executable:items.filter(i=>["pending","generating","sending","failed"].includes(i.state)).length,...extra});
  const control=(action="pause",extra={})=>requestReplyControl(db,device,1,{
    account_id:account,epoch,conv_id:"S:owner_peer",version:"v1",action,...extra},now);
  beforeEach(()=>{
    db=new DatabaseSync(":memory:");migrateDatabase(db);
    db.prepare("INSERT INTO agent_devices(device_name,data_json) VALUES ('queue',?)").run(JSON.stringify({device_code:device}));
    const bridge=new DeviceBridgeStore(db);bridge.pair(device);bridge.heartbeat(device,"online",account);
  });
  afterEach(()=>db.close());
  it("counts only confirmed direct receipts from the same device and account",()=>{
    const message = db.prepare(`INSERT INTO agent_messages
      (device_code,customer_id,direction,status,source_event_id,created_at)
      VALUES (?,1,'outbound',?,?,?)`);
    const receipt = db.prepare(`INSERT INTO bridge_outbound
      (device_code,event_id,contact_id,content_hash,source_event_id) VALUES (?,?,?,'hash',?)`);
    const add = (id:string, contact:string, source=device, status="sent") => {
      const time = new Date(now+Number(id)*1000).toISOString();
      message.run(device,status,id,time);
      receipt.run(source,id,contact,id);
      return time;
    };
    const last = () => receptionSummary(db,device,account,now,null).last_outbound_at;
    add("1","S:owner_peer","other-device");
    add("2","S:other_peer");
    add("3","S:owner_owner");
    add("4","G:owner_group");
    add("5","S:owner_peer",device,"failed");
    expect(last()).toBeNull();
    const latest = add("7","S:peer_owner");
    add("6","S:owner_peer");
    expect(last()).toBe(latest);
  });
  it("separates contact scans and live requests, retaining unknowns for review",()=>{
    const contact = {...item(),message_id:"contact-added:S:owner_peer"};
    const report = (time=now) => receptionSummary(db,device,account,time,null);
    expect(report().queue).toBeNull();
    syncReplyQueue(db,device,snapshot(1,[contact]),now);
    expect(mainReplyBusy(db,device,now)).toBe(false);
    syncReplyQueue(db,device,snapshot(2,[contact,item("pending","S:owner_live"),item("unknown","S:owner_unknown")]),now);
    expect(mainReplyBusy(db,device,now)).toBe(true);
    expect(report(now+5000).queue).toEqual({contacts:1,customers:1,review:1,wait_seconds:5});
    expect(report(now+61000)).toMatchObject({queue:null,queue_issue:"stale"});
    syncReplyQueue(db,device,snapshot(3,[contact],{total:501}),now);
    expect(mainReplyBusy(db,device,now)).toBe(true);
    expect(report()).toMatchObject({queue:null,queue_issue:"truncated"});
  });
  it("distinguishes unsupported from a freshly observed empty queue",()=>{
    expect(readReplyQueue(db,device,now)).toMatchObject({supported:false,stale:true});
    syncReplyQueue(db,device,snapshot(1,[]),now);
    expect(readReplyQueue(db,device,now)).toMatchObject({supported:true,stale:false,total:0,items:[],captured_at:now});
  });
  it("requires a client receipt before reporting an operation applied",()=>{
    syncReplyQueue(db,device,snapshot(),now);
    const request=control();
    expect(readReplyQueue(db,device,now).controls[0].status).toBe("pending");
    expect(syncReplyQueue(db,device,snapshot(2),now).controls[0].id).toBe(request.id);
    syncReplyQueue(db,device,snapshot(3,[item("paused")],{receipts:[{id:request.id,status:"applied",reason:"客户端已应用"}]}),now);
    expect(readReplyQueue(db,device,now).controls[0].status).toBe("applied");
  });
  it("rejects stale data, mismatched account/version, and conflicting operations",()=>{
    syncReplyQueue(db,device,snapshot(),now);
    expect(()=>control("pause",{account_id:"someone"})).toThrow();
    expect(()=>control("pause",{version:"old"})).toThrow();
    expect(()=>requestReplyControl(db,device,1,{account_id:account,epoch},now+91_000)).toThrow();
    control();expect(()=>control("skip")).toThrow("等待客户端确认");
  });
  it.each(["sending","unknown","held","paused"])("cannot operate on %s as pending",state=>{
    syncReplyQueue(db,device,snapshot(1,[item(state)]),now);
    expect(()=>control("skip")).toThrow();
    if(state==="paused") expect(control("resume").status).toBe("pending");
    else expect(()=>control("resume")).toThrow();
  });
  it("only resumes an operator pause and rejects unsupported actions",()=>{
    syncReplyQueue(db,device,snapshot(),now);
    expect(()=>control("resume")).toThrow();
    expect(()=>control("retry")).toThrow();
  });
  it("retires old runtime epochs and rejects out of order snapshots",()=>{
    syncReplyQueue(db,device,snapshot(3),now);const request=control();
    expect(()=>syncReplyQueue(db,device,snapshot(2),now)).toThrow();
    syncReplyQueue(db,device,snapshot(1,[],{epoch:"run-2"}),now);
    expect(readReplyQueue(db,device,now).controls.find(c=>c.id===request.id)?.status).toBe("expired");
    expect(()=>syncReplyQueue(db,device,snapshot(4),now)).toThrow();
  });
  it("cannot acknowledge another account's or runtime's controls",()=>{
    syncReplyQueue(db,device,snapshot(),now);const request=control();
    expect(()=>syncReplyQueue(db,device,snapshot(2,[],{account_id:"other",receipts:[{id:request.id,status:"applied"}]}),now)).toThrow();
    expect(readReplyQueue(db,device,now).controls[0].status).toBe("pending");
  });
  it("does not present a live heartbeat with a stalled observation as current",()=>{
    syncReplyQueue(db,device,snapshot(1,[],{observed_at:now-100_000}),now);
    expect(readReplyQueue(db,device,now).stale).toBe(true);
  });
  it("reports a visible truncation and preserves client execution order",()=>{
    syncReplyQueue(db,device,snapshot(1,[item("pending","S:owner_b"),item("pending","S:owner_a")],{total:501,executable:500}),now);
    const view=readReplyQueue(db,device,now);
    expect(view.truncated).toBe(true);expect(view.items.map(i=>i.conv_id)).toEqual(["S:owner_b","S:owner_a"]);
  });
  it("paused clients do not block other clients' follow-ups",()=>{
    syncReplyQueue(db,device,snapshot(1,[item("paused")]),now);expect(mainReplyBusy(db,device,now)).toBe(false);
    syncReplyQueue(db,device,snapshot(2,[item("generating")]),now);expect(mainReplyBusy(db,device,now)).toBe(true);
  });
  it("rejects malformed and duplicate targets without replacing the prior snapshot",()=>{
    syncReplyQueue(db,device,snapshot(),now);
    expect(()=>syncReplyQueue(db,device,snapshot(2,[item(),item()]),now)).toThrow();
    expect(()=>syncReplyQueue(db,device,snapshot(2,[{...item(),message_id:""}]),now)).toThrow();
    expect(()=>syncReplyQueue(db,device,snapshot(2,[{...item(),state:"bogus"}]),now)).toThrow();
    expect(readReplyQueue(db,device,now).items[0].conv_id).toBe("S:owner_peer");
  });
  it("skips targets the operator can never act on instead of failing the whole snapshot",()=>{
    // 群聊、自己的会话（S:<自己>_<自己>）不是可操作的单聊。旧实现把它们当成
    // 非法项直接抛错，一条脏数据就让队列同步恒 409：网页队列永远为空，
    // 暂停/恢复/置顶全部失效。跳过它们，其余项照常同步。
    syncReplyQueue(db,device,snapshot(1,[item("pending","S:owner_peer"),item("pending","S:owner_owner")],{total:2}),now);
    const view=readReplyQueue(db,device,now);
    expect(view.items.map(i=>i.conv_id)).toEqual(["S:owner_peer"]);
    expect(view.total).toBe(1);
    expect(view.truncated).toBe(false);
    syncReplyQueue(db,device,snapshot(2,[item("pending","S:owner_owner")],{total:1}),now);
    expect(readReplyQueue(db,device,now)).toMatchObject({total:0,items:[]});
  });
  it("requires updated client capability, explicit review, and audited server actor",()=>{
    syncReplyQueue(db,device,snapshot(1,[item("held")]),now);
    expect(()=>control("review_opening",{verified_unsent:true,review_note:"已核对无出站"})).toThrow();
    syncReplyQueue(db,device,snapshot(2,[{...item("held"),can_review_opening:true}]),now);
    expect(()=>control("review_opening")).toThrow("请核对");
    expect(()=>control("review_opening",{verified_unsent:true,review_note:"短"})).toThrow();
    const request=control("review_opening",{verified_unsent:true,review_note:"已核对无出站",operator_id:999});
    const dispatched=syncReplyQueue(db,device,snapshot(3,[{...item("held"),can_review_opening:true}]),now).controls[0];
    expect(dispatched).toMatchObject({id:request.id,operator_id:1,verified_unsent:true,review_note:"已核对无出站"});
    syncReplyQueue(db,device,snapshot(4,[],{receipts:[{id:request.id,status:"applied",reason:"已登记"}]}),now);
    expect(readReplyQueue(db,device,now).controls[0]).toMatchObject({status:"applied",review_note:"已核对无出站",operator_id:1});
  });
  it.each(["unknown","sending","pending"])("never trusts review capability on %s",state=>{
    syncReplyQueue(db,device,snapshot(1,[{...item(state),can_review_opening:true}]),now);
    expect(()=>control("review_opening",{verified_unsent:true,review_note:"已核对无出站"})).toThrow();
  });
  it("preserves existing control history, pending operations and uniqueness during upgrade",()=>{
    const legacy=new DatabaseSync(":memory:");
    try {
      legacy.exec(readFileSync("src/db/migrations/084_client_reply_queue.sql","utf8"));
      legacy.prepare(`INSERT INTO client_reply_controls(id,device_code,account_id,epoch,conv_id,version,action,operator_id,created_at)
        VALUES ('old','device','owner','epoch','S:owner_peer','v','pause',1,123)`).run();
      legacy.exec(readFileSync("src/db/migrations/086_opening_review_controls.sql","utf8"));
      expect(legacy.prepare("SELECT action,status,created_at,review_note FROM client_reply_controls WHERE id='old'").get())
        .toMatchObject({action:"pause",status:"pending",created_at:123,review_note:""});
      expect(()=>legacy.prepare(`INSERT INTO client_reply_controls(id,device_code,account_id,epoch,conv_id,version,action,operator_id,created_at)
        VALUES ('duplicate','device','owner','epoch','S:owner_peer','v','review_opening',1,124)`).run()).toThrow();
    } finally {legacy.close();}
  });
});
