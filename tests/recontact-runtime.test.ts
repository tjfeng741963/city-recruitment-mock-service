import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { migrateDatabase } from "../src/db/migrate.js";
import { DeviceBridgeStore } from "../src/modules/messaging/device-bridge.js";
import { openingRecontactConfig } from "../src/modules/recontact/opening-recontact.js";
import { recordInboundMessage } from "../src/modules/messaging/inbound-store.js";
import { parseRecontactParts, queueRecontactBatch, recontactTarget, authorizeRecontactCommand, cancelInvalidRecontacts,
  finishRecontactAnchor, markDifyRecontactAnchor, markRecontactAnchor, noteOpeningRecontact, queueDueRecontact, recontactFlowStage, setRecontactDevice, stopPendingSecondRounds } from "../src/modules/recontact/recontact.js";

describe("recontact device delivery", () => {
  let db: DatabaseSync;
  let bridge: DeviceBridgeStore;
  let conversationId: number;
  let customerId: number;
  let now: number;
  const code = "recontact-device";
  const cid = "S:account_candidate";

  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    migrateDatabase(db);
    now = Date.parse("2026-11-27T12:00:00+08:00");
    bridge = new DeviceBridgeStore(db, () => now);
    db.prepare("INSERT INTO service_positions(id,position_name,status,data_json) VALUES (9,'测试安检','enabled','{}')").run();
    db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES (?,'enabled',?)").run(code, JSON.stringify({ device_code: code, agent_position_id: 9 }));
    bridge.pair(code);
    bridge.heartbeat(code, "online", "account");
    customerId = bridge.contact(code, cid, "测试联系人");
    expect(bridge.claim(code,"",true)).toBeNull();
    expect(setRecontactDevice(db,code,true,now)).toBe(true);
    db.prepare("UPDATE recontact_devices SET enabled_at=? WHERE device_code=?").run(now-86400_000,code);
    conversationId = (db.prepare("SELECT id FROM agent_conversations WHERE device_code=? AND customer_id=?").get(code, customerId) as {id:number}).id;
    db.prepare("INSERT INTO agent_messages(device_code,customer_id,direction,content,status,created_at) VALUES (?,?,'inbound','在哪里上班','received',?)").run(code, customerId, new Date(now-86400_000*4).toISOString());
  });

  afterEach(() => db.close());

  function heldRegistration(name = "", phone = "", missing = "姓名和手机号") {
    const prompt = `麻烦发一下你的${missing}，我帮你登记面试。`;
    const eventId = bridge.inboundEvent(code, cid + ":41", cid, "好的");
    const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
    recordInboundMessage(db, { deviceCode: code, customerId, content: "好的", sentAt: at(10), eventId, wecomInboundId: "41" });
    db.prepare(`INSERT INTO agent_archive(session_key,position_id,name,phone,interview_date,interview_time,interview_confirmed)
      VALUES (?,9,?,?,'2026-11-30','12:00',1)`).run(cid, name, phone);
    db.prepare(`INSERT INTO agent_execution_trace(trace_id,session_key,device_code,position_id,request_text,status,
      reply_json,created_at,delivery_status,delivery_detail,delivery_at)
      VALUES ('trace',?,?,9,'好的','succeeded',?,?,'failed','发送前无法核对企微当前会话，已保留待回复记录',?)`)
      .run(cid, code, JSON.stringify({ messages: [{ type: "text", content: prompt }],
        interview: { confirmed: true, date: "2026-11-30", time: "12:00" } }), at(9), at(8));
    db.prepare(`INSERT INTO client_reply_queue(device_code,account_id,epoch,sequence,observed_at,received_at,total,executable,items_json)
      VALUES (?,'account','test',1,?,?,1,0,?)`).run(code, now, now, JSON.stringify([{
        conv_id: cid, state: "held", message_id: "41", preview: "好的", reply_preview: prompt,
        error: "企微搜索未进入原私聊，等待新的来信或会话信息",
      }]));
    db.prepare(`INSERT INTO windows_runtime_health VALUES (?,?,1,1,'','current',0)`).run(code, now);
    return { prompt, eventId };
  }

  function claimRegistration() {
    return bridge.claim(code, "", true, true, false, true, true);
  }

  it("allows normal desktop verification latency when recovering a registration", () => {
    heldRegistration();
    const command = claimRegistration()!;
    expect(command.lease_until).toBe(now + 60_000);
    now += 40_308;
    bridge.receipt(code, command.id, command.lease_token, "succeeded", cid + ":42");
    expect(claimRegistration()).toBeNull();
  });

  it.each(["failed", "unknown", "changed", "answered", "unrelated"])(
    "rechecks the conversation before one retry after a pre-send veto past expiry: %s", scenario => {
      const { prompt } = heldRegistration();
      const command = claimRegistration()!;
      db.prepare("UPDATE bridge_commands SET lease_until=created_at+30000 WHERE id=?").run(command.id);
      now += 32_083;
      const reason = scenario === "unrelated" ? "客户端异常" : "发送前无法核对企微当前会话，已保留待回复记录";
      bridge.receipt(code, command.id, command.lease_token, scenario === "unknown" ? "unknown" : "failed", "", false, reason);
      function refresh() {
        bridge.heartbeat(code, "online", "account");
        db.prepare("UPDATE client_reply_queue SET observed_at=?,received_at=?").run(now, now);
        db.prepare("UPDATE windows_runtime_health SET observed_at=?").run(now);
      }
      refresh();
      expect(claimRegistration()).toBeNull();
      now += 120_001;
      refresh();
      if (scenario === "changed") db.exec("UPDATE agent_archive SET name='小陈'");
      if (scenario === "answered") bridge.observeOutbound(code, cid + ":42", cid, prompt, "测试联系人", new Date(now).toISOString());
      bridge = new DeviceBridgeStore(db, () => now);
      const retry = claimRegistration();
      if (scenario !== "failed") {
        expect(retry).toBeNull();
        return;
      }
      expect(retry).toMatchObject({ contact_id: cid, content: prompt, lease_until: now + 60_000 });
      expect(retry!.id).not.toBe(command.id);
      now += 61_000;
      bridge.receipt(code, retry!.id, retry!.lease_token, "failed", "", false, reason);
      now += 120_001;
      refresh();
      expect(claimRegistration()).toBeNull();
      expect(db.prepare("SELECT count(*) AS n FROM bridge_commands WHERE status='failed'").get()).toEqual({ n: 2 });
    });

  it.each([["", "", "姓名和手机号"], ["小陈", "", "手机号"], ["", "13800000000", "姓名"]])(
    "recovers only the missing registration fields once after consent %s %s", (name, phone, missing) => {
      const { prompt } = heldRegistration(name, phone, missing);
      expect(recontactTarget(db, conversationId, 0, now, "batch")?.reason).toBeTruthy();
      expect(bridge.claim(code, "", true)).toBeNull();
      const command = claimRegistration();
      expect(command).toMatchObject({ kind: "manual_attachment", contact_id: cid, content: prompt,
        attachment: { kind: "text", account_id: "account" } });
      expect(() => bridge.receipt(code, command!.id, command!.lease_token, "succeeded", "S:account_other:42")).toThrow();
      bridge.receipt(code, command!.id, command!.lease_token, "succeeded", cid + ":42");
      bridge = new DeviceBridgeStore(db, () => now);
      expect(claimRegistration()).toBeNull();
      bridge.observeOutbound(code, cid + ":42", cid, prompt, "测试联系人");
      expect(claimRegistration()).toBeNull();
      expect(db.prepare("SELECT content FROM agent_messages WHERE direction='outbound'").all()).toEqual([{ content: prompt }]);
    });

  it.each([
    "UPDATE agent_archive SET interview_confirmed=0",
    "UPDATE agent_archive SET name='陈某',phone='13800000000'",
    "UPDATE agent_archive SET interview_time='13:00'",
    "UPDATE agent_execution_trace SET delivery_status='unknown'",
    "UPDATE agent_execution_trace SET delivery_message_id='posted'",
    "UPDATE agent_execution_trace SET reply_json=json_set(reply_json,'$.handoff',1)",
    "UPDATE agent_execution_trace SET reply_json='{'",
    "UPDATE client_reply_queue SET observed_at=0",
    "UPDATE client_reply_queue SET items_json=json_set(items_json,'$[0].state','unknown')",
    "UPDATE client_reply_queue SET items_json=json_set(items_json,'$[0].reply_preview','内容已变化')",
    "UPDATE agent_messages SET source_event_id='bridge-inbound:other' WHERE content='好的'",
    "UPDATE client_reply_queue SET items_json=json_set(items_json,'$[0].message_id','40')",
    "UPDATE client_reply_queue SET items_json=json_set(items_json,'$[0].error','人工暂停')",
    "UPDATE windows_runtime_health SET backlog=1",
    "UPDATE agent_conversations SET takeover=1",
    "UPDATE agent_messages SET created_at=datetime(created_at,'-2 days') WHERE content='好的'",
  ])("does not resume a held registration when evidence is invalid: %s", sql => {
    heldRegistration();
    db.exec(sql);
    expect(claimRegistration()).toBeNull();
  });

  it.each(["inbound", "outbound"])("stops registration recovery on subsequent %s while waiting for an idle client", direction => {
    heldRegistration();
    expect(bridge.claim(code, "", true, true, true, true, true)).toBeNull();
    db.prepare(`INSERT INTO agent_messages(device_code,customer_id,direction,content,status,created_at)
      VALUES (?,?,?,'新消息',?,?)`).run(code, customerId, direction, direction === "inbound" ? "received" : "sent", new Date(now).toISOString());
    expect(claimRegistration()).toBeNull();
  });

  it("keeps a registration failure isolated after the recovery also fails recipient verification", () => {
    heldRegistration();
    const command = claimRegistration()!;
    bridge.receipt(code, command.id, command.lease_token, "failed", "", false, "无法核对原会话");
    bridge = new DeviceBridgeStore(db, () => now);
    expect(claimRegistration()).toBeNull();
    expect(db.prepare("SELECT status FROM bridge_commands").all()).toEqual([{ status: "failed" }]);
  });

  function queue() {
    const target = recontactTarget(db, conversationId, 0, now)!;
    const parts = parseRecontactParts(db, 9, [
      { kind:"text", value:"测试一", delay_ms:0 },
      { kind:"text", value:"测试二", delay_ms:10000 },
    ]);
    return queueRecontactBatch(db,target,parts,"test-batch",target.baseline_inbound_id,now);
  }

  function openingRound(openingText = "松下岗位招聘介绍") {
    db.prepare(`INSERT INTO position_opening(position_id,seq,kind,content,status) VALUES
      (9,1,'text',?,'enabled'),(9,2,'location',?,'enabled')`).run(openingText,
        JSON.stringify({lng:113.3,lat:23.1,name:"正门",address:"园区正门"}));
    const {version} = openingRecontactConfig(db,9);
    db.prepare(`INSERT INTO recontact_opening_rules
      (position_id,device_code,account_id,opening_version,enabled_at,wait_minutes,message)
      VALUES (9,?,'account',?,?,30,'还有想了解的吗？')`).run(code,version,now-5000);
    const event = bridge.inboundEvent(code,cid+":41",cid,"想了解岗位");
    recordInboundMessage(db,{deviceCode:code,customerId,content:"想了解岗位",sentAt:new Date(now-3000).toISOString(),eventId:event,wecomInboundId:"41"});
    const started_at = now-2000;
    const delivered_at = now-1000;
    return { delivered_at, report: (delivered: number | null, generation="", contact=cid) =>
      noteOpeningRecontact(db,code,9,"account",generation,version,[{
        session_key:contact,inbound_id:"41",card_seq:2,started_at,delivered_at:delivered,card_id:delivered===null ? "" : "43",
      }],now) };
  }

  it.each(["retry", "reply", "unknown"] as const)("rechecks a failed opening recipient before retry: %s", scenario => {
    const {report, delivered_at} = openingRound();
    report(delivered_at);
    queueDueRecontact(db, code, now);
    now = delivered_at + 30 * 60_000;
    bridge.heartbeat(code, "online", "account");
    const first = bridge.claim(code, "", true)!;
    bridge.receipt(code, first.id, first.lease_token, scenario === "unknown" ? "unknown" : "failed", "", false,
      "recontact-deferred:recipient_unverified");
    if (scenario === "reply") {
      const event = bridge.inboundEvent(code, cid + ":44", cid, "可以过去吗");
      recordInboundMessage(db, {deviceCode:code, customerId, content:"可以过去吗", eventId:event,
        sentAt:new Date(now).toISOString(), wecomInboundId:"44"});
    }
    now += 120_000;
    bridge.heartbeat(code, "online", "account");
    const second = bridge.claim(code, "", true);
    if (scenario === "retry") {
      expect(second).toMatchObject({contact_id:cid, content:first.content});
      expect(second!.id).not.toBe(first.id);
    } else expect(second).toBeNull();
  });

  it("开场复聊发送时按日历推荐最近一场，跳过已过时间并复核临时场次", () => {
    now = Date.parse("2026-12-26T11:40:00+08:00");
    vi.useFakeTimers({ toFake:["Date"] });
    try {
      vi.setSystemTime(now);
      const {report,delivered_at} = openingRound();
      db.prepare("UPDATE service_positions SET data_json=? WHERE id=9").run(JSON.stringify({
        interview_days:["周一"], interview_time:"周一 中午12点-12点半",
        interview_points:[{ name:"正门", address:"园区正门", lng:113.3, lat:23.1 }],
        interview_extra_slots:["2026-12-26","2026-12-27"].map(date => ({date,start:"12:00",end:"12:30",point:"正门"})),
      }));
      db.exec("UPDATE recontact_opening_rules SET message='找到工作了吗？你{最近面试时间}有没有时间过来厂里面找我面试、看车间？'");
      report(delivered_at);
      queueDueRecontact(db, code, now);
      now += 30 * 60_000;
      vi.setSystemTime(now);
      bridge.heartbeat(code,"online","account");
      const command = bridge.claim(code,"",true)!;
      expect(command.content).toBe("找到工作了吗？你12月27号中午12点有没有时间过来厂里面找我面试、看车间？");
      expect(authorizeRecontactCommand(db,code,command.id,command.lease_token,now).ok).toBe(true);
      db.exec("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_extra_slots',json('[]')) WHERE id=9");
      expect(authorizeRecontactCommand(db,code,command.id,command.lease_token,now).ok).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it.each(["next date", "no available slot", "slot removed after claim", "candidate replied after claim"])(
    "uses the live calendar for the work-location follow-up: %s", scenario => {
      now = Date.parse("2026-12-26T11:45:00+08:00");
      vi.useFakeTimers({ toFake:["Date"] });
      try {
        vi.setSystemTime(now);
        bridge.heartbeat(code,"online","account");
        const dates = scenario === "no available slot" ? ["2026-12-26"] : ["2026-12-26","2026-12-27"];
        db.prepare("UPDATE service_positions SET data_json=? WHERE id=9").run(JSON.stringify({
          interview_points:[{name:"正门",address:"园区正门",lng:113.3,lat:23.1}],
          interview_extra_slots:dates.map(date=>({date,start:"12:00",end:"12:30",point:"正门"})),
        }));
        const template = "你{最近面试时间}方便到厂里找我看环境、办入职吗？";
        db.prepare(`INSERT INTO recontact_rules(position_id,stage,enabled,wait_minutes,start_minute,end_minute,parts_json)
          VALUES (9,'work_location',1,30,540,1260,?)`).run(JSON.stringify([
          {kind:"text",value:template,delay_ms:0}, {kind:"text",value:"其他岗位说明。",delay_ms:0},
        ]));
        const eventId = bridge.inboundEvent(code,cid+":51",cid,"在哪里上班");
        recordInboundMessage(db,{deviceCode:code,customerId,content:"在哪里上班",sentAt:new Date(now-1000).toISOString(),eventId});
        expect(markRecontactAnchor(db,{traceId:"work",deviceCode:code,sessionKey:cid,positionId:9,
          provider:"agent",turnId:"51",stage:"work_location",binding:{accountId:"account",modeGeneration:""}})).toBe(true);
        finishRecontactAnchor(db,"work",code,cid,now);
        expect(bridge.claim(code,"",true)).toBeNull();

        now += 30*60_000;
        vi.setSystemTime(now);
        bridge.heartbeat(code,"online","account");
        const command = bridge.claim(code,"",true)!;
        const time = scenario === "no available slot" ? "近期" : "12月27号中午12点";
        expect(command.content).toBe(template.replace("{最近面试时间}",time));
        const authorize = () => authorizeRecontactCommand(db,code,command.id,command.lease_token,now);
        expect(authorize()).toEqual({ok:true});
        if (scenario === "slot removed after claim") {
          db.exec("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_extra_slots',json('[]')) WHERE id=9");
          expect(authorize()).toEqual({ok:false,reason:"最近可预约的面试场次已变化"});
        } else if (scenario === "candidate replied after claim") {
          const reply = bridge.inboundEvent(code,cid+":52",cid,"我已经找到工作了");
          recordInboundMessage(db,{deviceCode:code,customerId,content:"我已经找到工作了",sentAt:new Date(now).toISOString(),eventId:reply});
          expect(authorize()).toEqual({ok:false,reason:"候选人已回复"});
        } else {
          bridge.receipt(code,command.id,command.lease_token,"succeeded",cid+":53");
          expect(db.prepare("SELECT content,value FROM recontact_steps WHERE seq=1").get()).toEqual({content:command.content,value:template});
          expect(bridge.claim(code,"",true)?.content).toBe("其他岗位说明。");
        }
      } finally { vi.useRealTimers(); }
    });

  it("keeps the original opening receipt and stops after 2/5/15 minute rechecks across restarts", () => {
    const {report,delivered_at} = openingRound();
    report(delivered_at);
    now = delivered_at + 30 * 60_000;
    for (const [attempt, minutes] of [2,5,15,0].entries()) {
      bridge = new DeviceBridgeStore(db, () => now);
      bridge.heartbeat(code,"online","account");
      const command = bridge.claim(code,"",true)!;
      expect(command).toMatchObject({contact_id:cid,recontact_opening_at:delivered_at,recontact_attempt:attempt});
      bridge.receipt(code,command.id,command.lease_token,"failed","",false,"recontact-deferred:recipient_unverified");
      report(delivered_at);
      now += (minutes || 20)*60_000 - 1;
      bridge.heartbeat(code,"online","account");
      expect(bridge.claim(code,"",true)).toBeNull();
      now++;
    }
    expect(db.prepare("SELECT status,recipient_retries FROM recontact_steps").all())
      .toEqual([{status:"failed",recipient_retries:3}]);
    expect(db.prepare("SELECT count(*) n FROM bridge_commands").get()?.n).toBe(4);
  });

  it("repairs a missing opening task from a repeated receipt exactly once, respecting cancellation", () => {
    const {report,delivered_at} = openingRound();
    report(delivered_at);
    db.exec("UPDATE recontact_anchors SET consumed=1");
    report(delivered_at);
    queueDueRecontact(db,code,now);
    expect(db.prepare("SELECT status FROM recontact_jobs").all()).toEqual([{status:"scheduled"}]);
    db.exec("UPDATE recontact_jobs SET status='cancelled'");
    report(delivered_at);
    queueDueRecontact(db,code,now);
    expect(db.prepare("SELECT status FROM recontact_jobs").all()).toEqual([{status:"cancelled"}]);
    expect(db.prepare("SELECT consumed FROM recontact_anchors").get()?.consumed).toBe(1);
  });

  it("stops a recheck when an operator answered after the card without taking over", () => {
    const {report,delivered_at} = openingRound();
    report(delivered_at);
    now = delivered_at + 30 * 60_000;
    bridge.heartbeat(code,"online","account");
    const cmd = bridge.claim(code,"",true)!;
    bridge.receipt(code,cmd.id,cmd.lease_token,"failed","",false,"recontact-deferred:recipient_unverified");
    db.prepare("INSERT INTO agent_messages(device_code,customer_id,direction,content,status,created_at) VALUES (?,?,'outbound','已经联系','sent',?)")
      .run(code,customerId,new Date(now).toISOString());
    now += 120_000;
    bridge.heartbeat(code,"online","account");
    expect(bridge.claim(code,"",true)).toBeNull();
    expect(db.prepare("SELECT status FROM recontact_jobs").get()?.status).toBe("cancelled");
  });

  it("holds unconfirmed cards, then schedules one text follow-up from the confirmed card time", () => {
    const {report,delivered_at} = openingRound();
    report(null);
    queueDueRecontact(db,code,now);
    expect(db.prepare("SELECT stage,delivered_at FROM recontact_anchors").all())
      .toEqual([{stage:"recruitment_opening",delivered_at:null}]);
    expect(db.prepare("SELECT id FROM recontact_jobs").all()).toEqual([]);
    report(delivered_at,"old-generation");
    report(delivered_at,"","S:another_account");
    expect(db.prepare("SELECT delivered_at FROM recontact_anchors").get()?.delivered_at).toBeNull();
    report(delivered_at);
    report(null);
    report(delivered_at);
    queueDueRecontact(db,code,now);
    queueDueRecontact(db,code,now);
    const due = delivered_at+30*60_000;
    expect(db.prepare("SELECT stage,due_at FROM recontact_jobs").all()).toEqual([{stage:"recruitment_opening",due_at:due}]);
    expect(db.prepare("SELECT kind,content FROM recontact_steps").all()).toEqual([{kind:"text",content:"还有想了解的吗？"}]);
    now = due-1;
    bridge.heartbeat(code,"online","account");
    expect(bridge.claim(code,"",true)).toBeNull();
    now++;
    expect(bridge.claim(code,"",true)?.content).toBe("还有想了解的吗？");
  });

  it.each(["before scheduling","after scheduling","after queueing a command","after claim"])("drops the old opening when the candidate replies %s", timing => {
    const {report,delivered_at} = openingRound();
    report(delivered_at);
    if (timing!=="before scheduling") queueDueRecontact(db,code,now);
    let command;
    if (timing==="after queueing a command" || timing==="after claim") {
      now = delivered_at+30*60_000;
      bridge.heartbeat(code,"online","account");
      queueDueRecontact(db,code,now);
      expect(db.prepare("SELECT status FROM bridge_commands").get()?.status).toBe("queued");
      if (timing==="after claim") {
        command = bridge.claim(code,"",true);
        expect(command?.status).toBe("claimed");
      }
    }
    now += 1000;
    const event = bridge.inboundEvent(code,cid+":44",cid,"具体几点上班？");
    recordInboundMessage(db,{deviceCode:code,customerId,content:"具体几点上班？",sentAt:new Date(now).toISOString(),eventId:event});
    cancelInvalidRecontacts(db,{device:code,customerId},now);
    bridge.heartbeat(code,"online","account");
    expect(bridge.claim(code,"",true)).toBeNull();
    if (command) {
      expect(authorizeRecontactCommand(db,code,command.id,command.lease_token,now))
        .toEqual({ok:false,reason:"候选人已回复"});
    } else {
      expect(db.prepare("SELECT id FROM recontact_jobs WHERE status IN ('scheduled','sending')").all()).toEqual([]);
    }
  });

  it("lets the interview rule own an opening with an explicit interview invitation", () => {
    db.prepare(`INSERT INTO recontact_rules(position_id,stage,enabled,wait_minutes,start_minute,end_minute,parts_json)
      VALUES (9,'interview_invite',1,30,540,1260,?)`)
      .run(JSON.stringify([{kind:"text",value:"明天方便来面试吗？",delay_ms:0}]));
    const {report,delivered_at} = openingRound("你好，明天方便来面试吗？");
    report(null);
    vi.spyOn(Date,"now").mockImplementation(()=>now);
    try {
      report(delivered_at);
      queueDueRecontact(db,code,now);
      queueDueRecontact(db,code,now);
      expect(db.prepare("SELECT stage FROM recontact_jobs").all()).toEqual([{stage:"interview_invite"}]);
    } finally { vi.restoreAllMocks(); }
  });

  it("cancels the opening follow-up when the configured native card changes", () => {
    const {report,delivered_at} = openingRound();
    report(delivered_at);
    queueDueRecontact(db,code,now);
    db.prepare("UPDATE position_opening SET delay_ms=999 WHERE position_id=9 AND seq=2").run();
    now = delivered_at+30*60_000;
    bridge.heartbeat(code,"online","account");
    expect(bridge.claim(code,"",true)).toBeNull();
    expect(db.prepare("SELECT status FROM recontact_jobs").get()?.status).toBe("cancelled");
  });

  it("uses an account-bound inbound for whitespace-only nicknames and rejects an unverified source", () => {
    db.prepare("UPDATE agent_conversations SET nickname=? WHERE id=?").run("   ", conversationId);
    expect(recontactTarget(db, conversationId, 0, now)?.reason).toBeTruthy();
    const source = bridge.inboundEvent(code, cid + ":55", cid, "在哪里上班");
    db.prepare("UPDATE agent_messages SET source_event_id=? WHERE device_code=? AND customer_id=?")
      .run(source, code, customerId);
    expect(recontactTarget(db, conversationId, 0, now)?.reason).toBe("");
    expect(queue()).toBeGreaterThan(0);
    const command = bridge.claim(code, "", true);
    expect(command).toMatchObject({contact_id:cid, recontact_account_id:"account", recontact_inbound_source:source});
  });

  it("only claims on compatible clients and waits from the previous positive receipt", () => {
    expect(queue()).toBeGreaterThan(0);
    expect(bridge.claim(code)).toBeNull();
    const first = bridge.claim(code,"",true)!;
    expect(first).toMatchObject({ kind:"recontact", recontact_kind:"text", content:"测试一", recontact_account_id:"account" });
    expect(authorizeRecontactCommand(db,code,first.id,first.lease_token,now)).toEqual({ok:true});
    expect(bridge.claim(code,"",true)).toBeNull();
    bridge.receipt(code,first.id,first.lease_token,"succeeded",`${cid}:1`);
    now += 9999;
    expect(bridge.claim(code,"",true)).toBeNull();
    now += 1;
    expect(bridge.claim(code,"",true)?.content).toBe("测试二");
  });

  it("dispatches past 25 conversations waiting for their own replies and revisits them without moving their due dates", () => {
    const parts = parseRecontactParts(db,9,[{kind:"text",value:"跟进",delay_ms:0}]);
    const queueItems = [];
    for (let i=0;i<25;i++) {
      const contact = `S:account_waiting${i}`;
      const customer = bridge.contact(code,contact,`等待${i}`);
      const conversation = Number(db.prepare("SELECT id FROM agent_conversations WHERE device_code=? AND customer_id=?").get(code,customer)!.id);
      const eventId = bridge.inboundEvent(code,contact+":1",contact,"想了解岗位");
      recordInboundMessage(db,{deviceCode:code,customerId:customer,content:"想了解岗位",sentAt:new Date(now-1_000).toISOString(),eventId});
      const target = recontactTarget(db,conversation,0,now)!;
      expect(queueRecontactBatch(db,target,parts,`waiting-${i}`,target.baseline_inbound_id,now)).toBeGreaterThan(0);
      queueItems.push({conv_id:contact,state:"waiting"});
    }
    const ready = recontactTarget(db,conversationId,0,now)!;
    expect(queueRecontactBatch(db,ready,parts,"ready",ready.baseline_inbound_id,now)).toBeGreaterThan(0);
    db.prepare(`INSERT INTO client_reply_queue(device_code,account_id,epoch,sequence,observed_at,received_at,total,executable,items_json)
      VALUES (?,'account','test',1,?,?,25,0,?)`).run(code,now,now,JSON.stringify(queueItems));
    expect(bridge.claim(code,"",true)).toBeNull();
    const waiting = db.prepare("SELECT DISTINCT due_at,next_check_at FROM recontact_jobs WHERE status='scheduled' AND customer_id<>?")
      .all(customerId);
    expect(waiting).toEqual([{due_at:now,next_check_at:now+30_000}]);
    const command = bridge.claim(code,"",true)!;
    expect(command.contact_id).toBe(cid);
    bridge.receipt(code,command.id,command.lease_token,"succeeded",cid+":ready");
    now+=30_000;
    db.prepare("DELETE FROM client_reply_queue").run();
    expect(bridge.claim(code,"",true)?.contact_id).toBe("S:account_waiting0");
  });

  it("expires a stale automatic command queued before disconnection and still offers the operator's batch", () => {
    const clock = vi.spyOn(Date,"now").mockImplementation(()=>now);
    try {
      db.prepare(`INSERT INTO recontact_rules(position_id,stage,enabled,wait_minutes,start_minute,end_minute,parts_json)
        VALUES (9,'work_location',1,1,540,1260,?)`).run(JSON.stringify([{kind:"text",value:"自动复聊",delay_ms:0}]));
      const eventId = bridge.inboundEvent(code,cid+":44",cid,"在哪里上班");
      recordInboundMessage(db,{deviceCode:code,customerId,content:"在哪里上班",sentAt:new Date(now).toISOString(),eventId});
      expect(markRecontactAnchor(db,{traceId:"stale-command",deviceCode:code,sessionKey:cid,positionId:9,
        provider:"agent",turnId:"44",stage:"work_location",binding:{accountId:"account",modeGeneration:""}})).toBe(true);
      finishRecontactAnchor(db,"stale-command",code,cid,now);
      now+=60_000;
      queueDueRecontact(db,code,now,true);
      expect(db.prepare("SELECT status FROM bridge_commands").get()?.status).toBe("queued");
      const other = bridge.contact(code,"S:account_other","人工复聊联系人");
      const conversation = Number(db.prepare("SELECT id FROM agent_conversations WHERE device_code=? AND customer_id=?").get(code,other)!.id);
      const otherEvent = bridge.inboundEvent(code,"S:account_other:1","S:account_other","想了解岗位");
      recordInboundMessage(db,{deviceCode:code,customerId:other,content:"想了解岗位",sentAt:new Date(now).toISOString(),eventId:otherEvent});
      const target = recontactTarget(db,conversation,0,now)!;
      expect(queueRecontactBatch(db,target,parseRecontactParts(db,9,[{kind:"text",value:"运营选发",delay_ms:0}]),
        "older-batch",target.baseline_inbound_id,now)).toBeGreaterThan(0);
      now+=7*86_400_000;bridge.heartbeat(code,"online","account");
      expect(bridge.claim(code,"",true)?.content).toBe("运营选发");
      expect(db.prepare("SELECT status,reason FROM recontact_jobs WHERE source='auto'").get())
        .toEqual({status:"cancelled",reason:"跟进已过期，不补发"});
    } finally {
      clock.mockRestore();
    }
  });

  it("rejects new inbound after the claim and never offers the second step", () => {
    queue();
    const first = bridge.claim(code,"",true)!;
    db.prepare("INSERT INTO agent_messages(device_code,customer_id,direction,content,status,created_at) VALUES (?,?,'inbound','我来了','received',?)").run(code, customerId, new Date(now).toISOString());
    expect(authorizeRecontactCommand(db,code,first.id,first.lease_token,now)).toMatchObject({ok:false});
    expect(bridge.claim(code,"",true)).toBeNull();
  });

  it("does not revive a leased message when the same account is paused and enabled again", () => {
    const id=queue();
    const first=bridge.claim(code,"",true)!;
    expect(authorizeRecontactCommand(db,code,first.id,first.lease_token,now)).toEqual({ok:true});
    expect(setRecontactDevice(db,code,false,now)).toBe(true);
    expect(setRecontactDevice(db,code,true,now)).toBe(true);
    expect(authorizeRecontactCommand(db,code,first.id,first.lease_token,now)).toMatchObject({ok:false});
    bridge.receipt(code,first.id,first.lease_token,"succeeded",`${cid}:already-sent`);
    expect(db.prepare("SELECT status FROM recontact_jobs WHERE id=?").get(id!)).toMatchObject({status:"cancelled"});
    expect(db.prepare("SELECT status FROM recontact_steps WHERE job_id=? ORDER BY seq").all(id!))
      .toEqual([{status:"sent"},{status:"cancelled"}]);
  });

  it("keeps the new login paused even if it changes back before a send is authorized", () => {
    queue();
    const first=bridge.claim(code,"",true)!;
    bridge.heartbeat(code,"online","replacement");
    bridge.heartbeat(code,"online","account");
    expect(authorizeRecontactCommand(db,code,first.id,first.lease_token,now)).toMatchObject({ok:false});
  });

  it.each(["agent","dify"] as const)("uses the confirmed %s answer and the exact inbound id even when sync runs late", (provider) => {
    now=Date.now();
    bridge.heartbeat(code,"online","account");
    db.prepare("UPDATE service_positions SET data_json=? WHERE id=9").run(JSON.stringify({work_address:"广州某站"}));
    if (provider==="dify") db.prepare("UPDATE agent_devices SET data_json=json_set(data_json,'$.position_id',9,'$.reply_provider','dify')").run();
    db.prepare("INSERT INTO recontact_rules(position_id,stage,enabled,wait_minutes,start_minute,end_minute,parts_json) VALUES (9,'work_location',1,30,540,1260,?)")
      .run(JSON.stringify([{kind:"text",value:"你方便来面试吗？",delay_ms:0}]));
    const eventId=bridge.inboundEvent(code,`${cid}:456`,cid,"在哪里上班");
    const mark = (traceId: string, turnId: string) => {
      const context = { traceId, deviceCode: code, sessionKey: cid, positionId: 9, turnId };
      if (provider === "agent") return markRecontactAnchor(db, { ...context, provider, stage: "work_location",
        binding: { accountId: "account", modeGeneration: "" } });
      return markDifyRecontactAnchor(db, { ...context, question: "在哪里上班", messages: [{ type: "text", content: "工作地点在广州某站。" }] });
    };
    if (provider === "agent") {
      const input = { traceId: "wrong-binding", deviceCode: code, sessionKey: cid, positionId: 9, turnId: "456",
        provider, stage: "work_location" as const };
      expect(markRecontactAnchor(db, { ...input, binding: { accountId: "other-account", modeGeneration: "" } })).toBe(false);
      expect(markRecontactAnchor(db, { ...input, binding: { accountId: "account", modeGeneration: "old" } })).toBe(false);
    }
    expect(mark("draft","456")).toBe(true);
    expect(bridge.claim(code,"",true)).toBeNull();
    finishRecontactAnchor(db,"draft",code,cid,now);
    expect(db.prepare("SELECT COUNT(*) AS n FROM recontact_jobs").get()?.n).toBe(0);
    db.prepare("INSERT INTO agent_messages(device_code,customer_id,direction,content,status,created_at,source_event_id) VALUES (?,?,'inbound','在哪里上班','received',?,?)")
      .run(code,customerId,new Date(now).toISOString(),eventId);
    expect(bridge.claim(code,"",true)).toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS n FROM recontact_jobs").get()?.n).toBe(1);
    expect(mark("repeat","456")).toBe(true);
    finishRecontactAnchor(db,"repeat",code,cid,now);
    expect(db.prepare("SELECT COUNT(*) AS n FROM recontact_jobs").get()?.n).toBe(1);
  });

  it("reconciles a media receipt and late outbound sync without creating a second bubble", () => {
    const hash="a".repeat(64);
    db.prepare("INSERT INTO media_assets(name,kind,storage_path,sha256) VALUES ('图.jpg','image',?,?)").run("media/"+hash+".jpg",hash);
    const target=recontactTarget(db,conversationId,0,now)!;
    queueRecontactBatch(db,target,parseRecontactParts(db,9,[{kind:"image",value:"图.jpg",delay_ms:0}]),"media",target.baseline_inbound_id,now);
    const first=bridge.claim(code,"",true)!;
    expect(first).toMatchObject({recontact_kind:"image"});
    bridge.receipt(code,first.id,first.lease_token,"succeeded",`${cid}:2`);
    bridge.observeOutbound(code,`${cid}:2`,cid,"[媒体]","测试联系人",new Date(now).toISOString());
    expect(db.prepare("SELECT COUNT(*) AS n FROM agent_messages WHERE direction='outbound'").get()?.n).toBe(1);
  });

  it("schedules a follow-up from late inbound sync even while another conversation has work", () => {
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      db.prepare(`INSERT INTO recontact_rules(position_id,stage,enabled,wait_minutes,start_minute,end_minute,parts_json)
        VALUES (9,'work_location',1,1,540,1260,?)`)
        .run(JSON.stringify([{kind:"text",value:"还想了解上班地点吗？",delay_ms:0}]));
      const eventId = bridge.inboundEvent(code, `${cid}:456`, cid, "在哪里上班");
      expect(markRecontactAnchor(db, { traceId: "late-inbound", deviceCode: code, sessionKey: cid, positionId: 9, turnId: "456",
        provider: "agent", stage: "work_location", binding: { accountId: "account", modeGeneration: "" } })).toBe(true);
      finishRecontactAnchor(db, "late-inbound", code, cid, now);
      expect(db.prepare("SELECT COUNT(*) AS n FROM recontact_jobs").get()?.n).toBe(0);
      db.prepare(`INSERT INTO agent_messages(device_code,customer_id,direction,content,status,created_at,source_event_id)
        VALUES (?,?,'inbound','在哪里上班','received',?,?)`).run(code, customerId, new Date(now).toISOString(), eventId);
      db.prepare(`INSERT INTO client_reply_queue(device_code,account_id,epoch,sequence,observed_at,received_at,total,executable,items_json)
        VALUES (?,'account','test',1,?,?,1,1,?)`).run(code, now, now, JSON.stringify([{ conv_id: "S:account_other", state: "pending" }]));
      expect(bridge.claim(code, "", true)).toBeNull();
      expect(db.prepare("SELECT status,due_at FROM recontact_jobs").get()).toMatchObject({ status: "scheduled", due_at: now + 60_000 });
      expect(db.prepare("SELECT COUNT(*) n FROM bridge_commands WHERE kind='recontact'").get()?.n).toBe(0);
      now += 61_000;
      bridge.heartbeat(code, "online", "account");
      db.prepare("UPDATE client_reply_queue SET observed_at=?,received_at=? WHERE device_code=?").run(now, now, code);
      expect(bridge.claim(code, "", true)).toBeNull();
      db.prepare("UPDATE client_reply_queue SET items_json='[]',total=0,executable=0 WHERE device_code=?").run(code);
      expect(bridge.claim(code, "", true)?.kind).toBe("recontact");
    } finally { clock.mockRestore(); }
  });

  it.each(["sending", "waiting"])("preserves a delivered follow-up trigger during the old %s snapshot", (state) => {
    now = Date.now();
    bridge.heartbeat(code, "online", "account");
    db.prepare("INSERT INTO recontact_rules(position_id,stage,enabled,wait_minutes,start_minute,end_minute,parts_json) VALUES (9,'interview_invite',1,30,540,1260,?)")
      .run(JSON.stringify([{kind:"text",value:"你方便来面试吗？",delay_ms:0}]));
    const eventId = bridge.inboundEvent(code, `${cid}:456`, cid, "好的，先了解一下");
    db.prepare("INSERT INTO agent_messages(device_code,customer_id,direction,content,status,source_event_id,created_at) VALUES (?,?,'inbound','好的，先了解一下','received',?,?)")
      .run(code,customerId,eventId,new Date(now).toISOString());
    expect(markRecontactAnchor(db,{traceId:"race",deviceCode:code,sessionKey:cid,positionId:9,turnId:"456",
      provider:"agent",stage:"interview_invite",binding:{accountId:"account",modeGeneration:""}})).toBe(true);
    db.prepare("INSERT INTO client_reply_queue(device_code,account_id,epoch,sequence,observed_at,received_at,total,executable,items_json) VALUES (?,'account','test',1,?,?,1,1,?)")
      .run(code,now,now,JSON.stringify([{conv_id:cid,state}]));
    finishRecontactAnchor(db,"race",code,cid,now);
    expect(db.prepare("SELECT consumed FROM recontact_anchors WHERE trace_id='race'").get()?.consumed).toBe(0);
    expect(db.prepare("SELECT count(*) n FROM recontact_jobs").get()?.n).toBe(0);
    now += 21_000;
    db.prepare("UPDATE client_reply_queue SET items_json='[]',total=0,executable=0,observed_at=?,received_at=? WHERE device_code=?")
      .run(now,now,code);
    bridge.claim(code,"",true);
    bridge.claim(code,"",true);
    expect(db.prepare("SELECT count(*) n FROM recontact_jobs").get()?.n).toBe(1);
  });

  it.each(["complete", "inbound", "failed", "missing-address", "disabled", "fair-retry"] as const)(
    "runs two automatic rounds from confirmed delivery and handles %s", scenario => {
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      try {
        db.prepare("UPDATE service_positions SET data_json=? WHERE id=9")
          .run(JSON.stringify({ work_address: "测试园区一号门", wage_text: "22元/小时" }));
        const first = [{ kind: "text", value: "第一轮", delay_ms: 0 }, { kind: "text", value: "第一轮补充", delay_ms: 60_000 }];
        const second = [{ kind: "text", value: "第二轮", delay_ms: 0 }];
        db.prepare(`INSERT INTO recontact_rules(position_id,stage,enabled,wait_minutes,start_minute,end_minute,parts_json,second_round_json)
          VALUES (9,'work_location',1,5,540,1260,?,?)`).run(JSON.stringify(first), JSON.stringify({ wait_minutes: 15, parts: second }));
        const eventId = bridge.inboundEvent(code, `${cid}:76`, cid, "这个岗位怎么样？");
        db.prepare("INSERT INTO agent_messages(device_code,customer_id,direction,content,status,created_at,source_event_id) VALUES (?,?,'inbound','这个岗位怎么样？','received',?,?)")
          .run(code, customerId, new Date(now - 60_000).toISOString(), eventId);
        bridge.observeOutbound(code, `${cid}:77`, cid, "测试安检，工资22元/小时。", "测试联系人", new Date(now - 1000).toISOString());
        bridge.observeOutbound(code, `${cid}:75`, cid, "上次给的地址：测试园区一号门", "测试联系人", new Date(now - 120_000).toISOString());
        if (scenario === "fair-retry") {
          const retry = db.prepare(`INSERT INTO recontact_anchors(trace_id,device_code,contact_id,account_id,position_id,mode_generation,
            provider,inbound_source,stage,created_at,delivered_at) VALUES (?,?,?,'account',9,'','agent',?,'work_location',?,?)`);
          for (let i=0; i<30; i++) retry.run(`prior-${i}`,code,cid,eventId,now-1000,now-1000);
        }
        expect(markRecontactAnchor(db, { traceId: "two-rounds", deviceCode: code, sessionKey: cid, positionId: 9, provider: "agent",
          turnId: "76", stage: "work_location", binding: { accountId: "account", modeGeneration: "" } })).toBe(true);
        finishRecontactAnchor(db, "two-rounds", code, cid, now);
        expect(db.prepare("SELECT COUNT(*) n FROM recontact_jobs").get()?.n).toBe(0);
        if (scenario === "missing-address") return;
        bridge.observeOutbound(code, `${cid}:78`, cid, "地址：测试园区一号门", "测试联系人", new Date(now + 30_000).toISOString());
        now += 30_000;
        expect(bridge.claim(code, "", true)).toBeNull();
        const claimAt = (ms: number) => {
          now += ms;
          bridge.heartbeat(code, "online", "account");
          return bridge.claim(code, "", true);
        };
        expect(claimAt(5 * 60_000 - 1)).toBeNull();
        const part1 = claimAt(1)!;
        expect(part1.content).toBe("第一轮");
        if (scenario === "failed") {
          bridge.receipt(code, part1.id, part1.lease_token, "failed");
          expect(claimAt(30 * 60_000)).toBeNull();
          return;
        }
        bridge.receipt(code, part1.id, part1.lease_token, "succeeded", `${cid}:80`);
        if (scenario === "disabled") {
          const old = db.prepare("SELECT second_round_json FROM recontact_rules").get()!.second_round_json;
          db.exec("UPDATE recontact_rules SET second_round_json=NULL");
          stopPendingSecondRounds(db,9,"work_location");
          db.prepare("UPDATE recontact_rules SET second_round_json=?").run(old ?? null);
        }
        const part2 = claimAt(60_000)!;
        expect(part2.content).toBe("第一轮补充");
        now += 12_000;
        bridge.receipt(code, part2.id, part2.lease_token, "succeeded", `${cid}:81`);
        if (scenario === "disabled") {
          expect(claimAt(15 * 60_000)).toBeNull();
          expect(db.prepare("SELECT status FROM recontact_steps WHERE round=2").get()?.status).toBe("cancelled");
          return;
        }
        if (scenario === "inbound") {
          db.prepare("INSERT INTO agent_messages(device_code,customer_id,direction,content,status,created_at) VALUES (?,?,'inbound','我考虑好了','received',?)")
            .run(code, customerId, new Date(now + 500).toISOString());
          expect(claimAt(15 * 60_000)).toBeNull();
          expect(db.prepare("SELECT status FROM recontact_jobs").get()?.status).toBe("cancelled");
          return;
        }
        expect(claimAt(15 * 60_000 - 1)).toBeNull();
        const followup = claimAt(1)!;
        expect(followup.content).toBe("第二轮");
        bridge.receipt(code, followup.id, followup.lease_token, "succeeded", `${cid}:82`);
        expect(db.prepare("SELECT round,status FROM recontact_steps ORDER BY seq").all())
          .toEqual([{ round: 1, status: "sent" }, { round: 1, status: "sent" }, { round: 2, status: "sent" }]);
      } finally {
        clock.mockRestore();
      }
    });

  it("sends the configured automatic sequence in the next window with receipt-based intervals", () => {
    now = Date.parse("2026-11-27T20:45:00+08:00");
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      bridge.heartbeat(code, "online", "account");
      db.prepare("UPDATE service_positions SET data_json=? WHERE id=9")
        .run(JSON.stringify({ work_address: "测试园区一号门", work_coordinates: "23.17,113.32" }));
      const insertAsset = db.prepare("INSERT INTO media_assets(name,kind,storage_path,sha256) VALUES (?,?,?,?)");
      for (const [kind, name, hash] of [["image", "岗位图.jpg", "a".repeat(64)], ["video", "岗位视频.mp4", "b".repeat(64)]]) {
        insertAsset.run(name, kind, `media/${name}`, hash);
      }
      const parts = [
        { kind: "text", value: "有空过来看看吗？", delay_ms: 0 },
        { kind: "image", value: "岗位图.jpg", delay_ms: 3500 },
        { kind: "video", value: "岗位视频.mp4", delay_ms: 4500 },
        { kind: "location", value: "@work_address", delay_ms: 6000 },
      ];
      db.prepare(`INSERT INTO recontact_rules(position_id,stage,enabled,wait_minutes,start_minute,end_minute,parts_json)
        VALUES (9,'work_location',1,30,540,1260,?)`).run(JSON.stringify(parts));
      const eventId = bridge.inboundEvent(code, `${cid}:73`, cid, "公司在哪？");
      db.prepare(`INSERT INTO agent_messages(device_code,customer_id,direction,content,status,created_at,source_event_id)
        VALUES (?,?,'inbound','公司在哪？','received',?,?)`).run(code, customerId, new Date(now).toISOString(), eventId);
      expect(markRecontactAnchor(db, { traceId: "sequence", deviceCode: code, sessionKey: cid, positionId: 9,
        provider: "agent", turnId: "73", stage: "work_location", binding: { accountId: "account", modeGeneration: "" },
      })).toBe(true);
      finishRecontactAnchor(db, "sequence", code, cid, now);
      const dueAt = Date.parse("2026-11-28T09:00:00+08:00");
      expect(db.prepare("SELECT stage,due_at FROM recontact_jobs").get()).toMatchObject({ stage: "work_location", due_at: dueAt });
      now = dueAt - 1;
      bridge.heartbeat(code, "online", "account");
      expect(bridge.claim(code, "", true)).toBeNull();
      now += 1;
      for (const [i, part] of parts.entries()) {
        if (part.delay_ms) {
          now += part.delay_ms - 1;
          expect(bridge.claim(code, "", true)).toBeNull();
          now += 1;
        }
        const step = bridge.claim(code, "", true)!;
        expect(step).toMatchObject({ recontact_kind: part.kind });
        if (part.kind === "text") expect(step.content).toBe(part.value);
        if (part.kind === "location") expect(step.content).toMatch(/测试园区一号门[\s\S]*https:\/\//u);
        expect(authorizeRecontactCommand(db, code, step.id, step.lease_token, now)).toEqual({ ok: true });
        now += 500;
        bridge.receipt(code, step.id, step.lease_token, "succeeded", `${cid}:${100 + i}`);
      }
      expect(db.prepare("SELECT status FROM recontact_jobs").get()).toEqual({ status: "sent" });
      expect(bridge.claim(code, "", true)).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it("leaves a prior canvas timeout with the existing flow and recognizes only relevant new nodes", () => {
    db.prepare("INSERT INTO recontact_rules(position_id,stage,enabled,wait_minutes,start_minute,end_minute,parts_json) VALUES (9,'interview_invite',1,30,540,1260,'[]')").run();
    expect(recontactFlowStage(db,9,[{body:"方便的话，可以约个时间来面试。"}])).toBe("interview_invite");
    expect(recontactFlowStage(db,9,[{body:"如果你不方便来面试，可以以后再聊。"}])).toBeUndefined();
    db.prepare(`INSERT INTO agent_conversation_state(session_key,device_code,position_id,node_key,phase,snapshot_json)
      VALUES (?,?,9,'legacy','awaiting',?)`).run(cid,code,JSON.stringify({edges:[{from_key:"legacy",trigger:"timeout"}]}));
    expect(queue()).toBeUndefined();
    db.prepare("UPDATE agent_conversation_state SET snapshot_json=? WHERE device_code=?").run(JSON.stringify({edges:[]}),code);
    expect(queue()).toBeGreaterThan(0);
  });

  it("schedules from a durable canvas snapshot after restart and a new published flow version", () => {
    const part=[{kind:"text",value:"方便时来面试吗？",delay_ms:0}];
    db.prepare("INSERT INTO recontact_rules(position_id,stage,enabled,wait_minutes,start_minute,end_minute,parts_json) VALUES (9,'interview_invite',1,5,540,1260,?)")
      .run(JSON.stringify(part));
    const eventId=bridge.inboundEvent(code,`${cid}:42`,cid,"想找工作");
    db.prepare("INSERT INTO agent_messages(device_code,customer_id,direction,content,status,created_at,source_event_id) VALUES (?,?,'inbound','想找工作','received',?,?)")
      .run(code,customerId,new Date(now-5*60_000).toISOString(),eventId);
    db.prepare(`INSERT INTO agent_conversation_state
      (session_key,device_code,position_id,flow_version,node_key,phase,step_index,snapshot_json,await_since,recontact_inbound_id)
      VALUES (?,?,9,1,'invite','awaiting',1,?,?,'42')`).run(cid,code,JSON.stringify({reply_mode_id:"",edges:[],
      nodes:[{node_key:"invite",await_reply:true,recontact_stage:"interview_invite",parts:[{body:"你要不要来面试？"}]}]}),new Date(now-4*60_000).toISOString());
    db.prepare("INSERT INTO agent_flow(position_id,version,canvas_json,status) VALUES (9,2,'{}','enabled')").run();
    expect(new DeviceBridgeStore(db,()=>now).claim(code,"",true)).toBeNull();
    expect(db.prepare("SELECT source,stage,due_at FROM recontact_jobs").get()).toMatchObject({source:"auto",stage:"interview_invite",due_at:now+60_000});
    now+=60_000;
    bridge.heartbeat(code,"online","account");
    expect(bridge.claim(code,"",true)?.content).toBe(part[0].value);
    expect(db.prepare("SELECT COUNT(*) AS n FROM recontact_jobs").get()?.n).toBe(1);
  });
});
