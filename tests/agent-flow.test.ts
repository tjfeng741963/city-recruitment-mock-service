import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";
import { DeviceBridgeStore } from "../src/modules/messaging/device-bridge.js";
import { setRecontactDevice } from "../src/modules/recontact/recontact.js";

describe("node workflow and conversation state API", () => {
  let app: FastifyInstance;
  let admin: Record<string, string>;
  let device: Record<string, string>;

  beforeAll(async () => {
    process.env.REA_DATABASE_PATH = ":memory:";
    process.env.REA_SEED_FIXTURES = "1";
    app = buildServer();
    await app.ready();
    const login = await app.inject({
      method: "POST", url: "/api/v1/auth/login",
      payload: { username: "local-admin", password: "local-demo-only" },
    });
    admin = { authorization: `Bearer ${login.json().access_token}` };
    const pair = await app.inject({ method: "POST", url: "/api/v1/bridge/devices/local-device-001/pair", headers: admin });
    device = { authorization: `Bearer ${pair.json().device_token}` };
  });

  afterAll(async () => {
    await app?.close();
    delete process.env.REA_DATABASE_PATH;
    delete process.env.REA_SEED_FIXTURES;
  });

  const flow = {
    position_id: 1,
    entry_key: "qualify",
    canvas: { viewport: { x: 0, y: 0, z: 1 } },
    nodes: [
      {
        node_key: "qualify", node_type: "text", title: "用人要求", await_reply: true,
        parts: [{ kind: "text", body: "请先看下招聘要求，符合的话回复我。", delay_ms: 1000 }],
      },
      {
        node_key: "wage", node_type: "text", title: "薪资", await_reply: true, wait_minutes: 15,
        parts: [{ kind: "text", body: "薪资按岗位安排，具体面试时说明。" }],
      },
      {
        node_key: "wage_followup", node_type: "followup", title: "薪资复聊", max_times: 3,
        parts: [{ kind: "text", body: "薪资这块看明白了吗？" }],
      },
      { node_key: "end", node_type: "end", title: "结束" },
    ],
    edges: [
      { from_key: "qualify", to_key: "wage", trigger: "any_reply", priority: 10 },
      { from_key: "wage", to_key: "end", trigger: "any_reply", priority: 10 },
      { from_key: "wage", to_key: "wage_followup", trigger: "timeout", priority: 5 },
      { from_key: "wage_followup", to_key: "end", trigger: "default" },
    ],
  };

  it("saves a graph, forces followup max_times to one, and increments version", async () => {
    const first = await app.inject({ method: "PUT", url: "/api/v1/agent-flow", headers: admin, payload: flow });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ position_id: 1, version: 1, entry_key: "qualify" });
    expect(first.json().nodes.find((node: { node_key: string }) => node.node_key === "wage_followup").max_times).toBe(1);

    const second = await app.inject({
      method: "PUT", url: "/api/v1/agent-flow", headers: admin,
      payload: { ...flow, nodes: flow.nodes.map((node) => node.node_key === "wage" ? { ...node, title: "新薪资" } : node) },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().version).toBe(2);
    expect(second.json().nodes.find((node: { node_key: string }) => node.node_key === "wage").title).toBe("新薪资");

    const read = await app.inject({ method: "GET", url: "/api/v1/agent-flow?position_id=1", headers: admin });
    expect(read.statusCode).toBe(200);
    expect(read.json().edges).toHaveLength(4);
  });

  it("rejects orphan nodes and timeout edges from non-await nodes", async () => {
    const orphan = await app.inject({
      method: "PUT", url: "/api/v1/agent-flow", headers: admin,
      payload: { ...flow, nodes: [...flow.nodes, { node_key: "orphan", node_type: "end" }] },
    });
    expect(orphan.statusCode).toBe(422);

    const badTimeout = await app.inject({
      method: "PUT", url: "/api/v1/agent-flow", headers: admin,
      payload: {
        ...flow,
        edges: flow.edges.map((edge) => edge.trigger === "timeout" ? { ...edge, from_key: "end" } : edge),
      },
    });
    expect(badTimeout.statusCode).toBe(422);
  });

  it("validates and persists the eight conversation phases", async () => {
    const posted = await app.inject({
      method: "POST", url: "/api/v1/agent/state", headers: device,
      payload: {
        device_code: "local-device-001",
        items: [{
          session_key: "S:demo_123", position_id: 1, flow_version: 2, node_key: "wage",
          step_index: 0, phase: "awaiting", await_since: "2026-11-19T03:20:00Z", followup_round: 0,
        }],
      },
    });
    expect(posted.statusCode).toBe(200);
    const read = await app.inject({ method: "GET", url: "/api/v1/agent/state?device_code=local-device-001", headers: device });
    expect(read.json().items).toHaveLength(1);
    expect(read.json().items[0]).toMatchObject({ session_key: "S:demo_123", phase: "awaiting", node_key: "wage" });

    const invalid = await app.inject({
      method: "POST", url: "/api/v1/agent/state", headers: device,
      payload: { device_code: "local-device-001", items: [{ session_key: "S:bad", phase: "failed" }] },
    });
    expect(invalid.statusCode).toBe(422);
  });

  it("keeps core state batches and revision checks working with invalid optional follow-up IDs", async () => {
    const ids: unknown[] = [undefined, null, "", "message-1", "42:extra", " 42", "42\n", "４２", "9".repeat(25), 42, {}, "42", "9".repeat(24)];
    const items = ids.map((id, index) => ({
      session_key: `S:optional_id_${index}`, position_id: 1, flow_version: 2, node_key: "wage",
      step_index: 1, phase: "awaiting", followup_round: 0, revision: 3,
      recontact_inbound_id: id, snapshot: { version: 2 },
    }));
    const post = (rows: unknown[]) => app.inject({ method: "POST", url: "/api/v1/agent/state", headers: device,
      payload: { device_code: "local-device-001", items: rows } });
    expect((await post(items)).json()).toEqual({ ok: true, items: ids.length, stale: [] });
    const read = (await app.inject({ method: "GET", url: "/api/v1/agent/state?device_code=local-device-001", headers: device })).json();
    for (const [index, id] of ids.entries()) {
      expect(read.items.find((row: { session_key: string }) => row.session_key === items[index].session_key))
        .toMatchObject({ phase: "awaiting", step_index: 1, revision: 3,
          recontact_inbound_id: index >= ids.length - 2 ? id : "" });
    }
    const stale = await post([{ ...items[ids.length - 2], revision: 2, recontact_inbound_id: "bad" }]);
    expect(stale.json().stale).toEqual([items[ids.length - 2].session_key]);
    expect(app.db.prepare("SELECT recontact_inbound_id FROM agent_conversation_state WHERE session_key=?")
      .get(items[ids.length - 2].session_key)).toMatchObject({ recontact_inbound_id: "42" });
    const invalid = await post([{ ...items[0], revision: 4, phase: "running" }, { ...items[1], phase: "invalid" }]);
    expect(invalid.statusCode).toBe(422);
    expect(app.db.prepare("SELECT phase,revision FROM agent_conversation_state WHERE session_key=?")
      .get(items[0].session_key)).toMatchObject({ phase: "awaiting", revision: 3 });
  });

  it("cannot recover a follow-up from an invalid mirrored ID even with a matching inbound event", async () => {
    const db = app.db, code = "optional-id-device", cid = "S:optional_account_candidate", now = Date.now();
    const positionId = Number(db.prepare("INSERT INTO service_positions(position_name,status) VALUES ('可选标识隔离','enabled')").run().lastInsertRowid);
    db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES (?,'enabled',?)")
      .run(code, JSON.stringify({ device_code: code, agent_position_id: positionId }));
    const bridge = new DeviceBridgeStore(db, () => now);
    const headers = { authorization: `Bearer ${bridge.pair(code)}` };
    bridge.heartbeat(code, "online", "optional_account");
    const customerId = bridge.contact(code, cid, "测试联系人");
    expect(bridge.claim(code, "", true)).toBeNull();
    expect(setRecontactDevice(db, code, true, now - 10_000)).toBe(true);
    db.prepare(`INSERT INTO recontact_rules(position_id,stage,enabled,wait_minutes,start_minute,end_minute,parts_json)
      VALUES (?,'interview_invite',1,5,0,1440,?)`).run(positionId, JSON.stringify([{kind:"text",value:"测试复聊",delay_ms:0}]));
    const addInbound = (id: string) => {
      const event = bridge.inboundEvent(code, `${cid}:${id}`, cid, "想找工作");
      db.prepare(`INSERT INTO agent_messages(device_code,customer_id,direction,content,status,created_at,source_event_id)
        VALUES (?,?,'inbound','想找工作','received',?,?)`).run(code, customerId, new Date(now - 2000).toISOString(), event);
    };
    const state = {session_key:cid,position_id:positionId,flow_version:1,node_key:"invite",step_index:1,phase:"awaiting",followup_round:0,
      await_since:new Date(now - 1000).toISOString(),snapshot:{reply_mode_id:"",edges:[],nodes:[{
        node_key:"invite",await_reply:true,recontact_stage:"interview_invite",parts:[{body:"方便来面试吗？"}]}]}};
    const post = (id: string, revision: number) => app.inject({method:"POST",url:"/api/v1/agent/state",headers,
      payload:{device_code:code,items:[{...state,revision,recontact_inbound_id:id}]}});
    const count = (table: string) => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE device_code=?`).get(code)?.n;
    addInbound("message-1");
    expect((await post("message-1",1)).statusCode).toBe(200);
    expect(bridge.claim(code,"",true)).toBeNull();
    expect(count("recontact_anchors")).toBe(0);
    expect(count("recontact_jobs")).toBe(0);
    // Positive control: the same pipeline still schedules an actual numeric ID.
    addInbound("42");
    expect((await post("42",2)).statusCode).toBe(200);
    expect(bridge.claim(code,"",true)).toBeNull();
    expect(count("recontact_anchors")).toBe(1);
    expect(count("recontact_jobs")).toBe(1);
  });

  it("serves an admin flow state summary without exposing conversation details", async () => {
    const posted = await app.inject({
      method: "POST", url: "/api/v1/agent/state", headers: device,
      payload: {
        device_code: "local-device-001",
        items: [
          { session_key: "S:summary_1", position_id: 1, flow_version: 2, node_key: "qualify", step_index: 0,
            phase: "awaiting", followup_round: 0, conv_name: "客户甲", last_error: "不得返回", snapshot: { nodes: [{ body: "不得返回正文" }] } },
          { session_key: "S:summary_2", position_id: 1, flow_version: 2, node_key: "qualify", step_index: 0,
            phase: "awaiting", followup_round: 0, conv_name: "客户乙", snapshot: { nodes: [{ body: "不得返回正文" }] } },
        ],
      },
    });
    expect(posted.statusCode).toBe(200);
    app.db.prepare("UPDATE agent_conversation_state SET updated_at=? WHERE device_code=? AND node_key=?")
      .run("2026-11-21 05:30:00", "local-device-001", "qualify");
    const anotherDeviceId = Number(app.db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES ('汇总隔离测试设备','enabled',?)")
      .run(JSON.stringify({ device_code: "summary-other-device" })).lastInsertRowid);
    expect(anotherDeviceId).toBeGreaterThan(0);
    app.db.prepare(`INSERT INTO agent_conversation_state
      (session_key,device_code,position_id,flow_version,node_key,phase,updated_at)
      VALUES ('S:other-device-summary','summary-other-device',99,9,'foreign-node','held',CURRENT_TIMESTAMP)`).run();

    const summary = await app.inject({
      method: "GET", url: "/api/v1/agent/state?device_code=local-device-001&summary=1", headers: admin,
    });
    expect(summary.statusCode).toBe(200);
    expect(summary.json()).toMatchObject({
      device_code: "local-device-001",
      items: expect.arrayContaining([expect.objectContaining({ position_id: 1, flow_version: 2, node_key: "qualify", phase: "awaiting", count: 2, updated_at: "2026-11-21T05:30:00.000Z" })]),
    });
    for (const item of summary.json().items) {
      expect(Object.keys(item).sort()).toEqual(["count", "flow_version", "node_key", "phase", "position_id", "updated_at"]);
      expect(typeof item.updated_at).toBe("string");
    }
    expect(summary.json().items.some((item: { node_key: string }) => item.node_key === "foreign-node")).toBe(false);
    expect(JSON.stringify(summary.json())).not.toMatch(/session_key|conv_name|snapshot|last_error|summary_1|summary_2|客户甲|客户乙|不得返回/);

    const missingDevice = await app.inject({
      method: "GET", url: "/api/v1/agent/state?summary=1", headers: admin,
    });
    expect(missingDevice.statusCode).toBe(422);
    expect((await app.inject({
      method: "GET", url: "/api/v1/agent/state?device_code=local-device-001", headers: admin,
    })).statusCode).toBe(403);
    expect((await app.inject({
      method: "GET", url: "/api/v1/agent/state?device_code=local-device-001&summary=1", headers: device,
    })).statusCode).toBe(403);
    const unknownDevice = await app.inject({
      method: "GET", url: "/api/v1/agent/state?device_code=summary-no-device&summary=1", headers: admin,
    });
    expect(unknownDevice.statusCode).toBe(200);
    expect(unknownDevice.json()).toEqual({ device_code: "summary-no-device", items: [] });
  });

  it("rejects invalid graph updates without replacing the saved graph or version", async () => {
    const original = (await app.inject({method:"GET",url:"/api/v1/agent-flow?position_id=1",headers:admin})).json();
    for (const invalid of [
      {...flow, entry_key:"missing"},
      {...flow, nodes:flow.nodes.map(node => node.node_key === "qualify" ? {...node,node_type:"await"} : node)},
      {...flow, edges:[...flow.edges,{from_key:"end",to_key:"qualify",trigger:"default"}]},
      {...flow, edges:flow.edges.map(edge => edge.from_key === "qualify" ? {...edge,to_key:"qualify"} : edge)},
    ]) {
      const response = await app.inject({method:"PUT",url:"/api/v1/agent-flow",headers:admin,payload:invalid});
      expect(response.statusCode).toBe(422);
    }
    const conflict = await app.inject({method:"PUT",url:"/api/v1/agent-flow",headers:admin,payload:{...flow,version:0}});
    expect(conflict.statusCode).toBe(409);
    const latest = (await app.inject({method:"GET",url:"/api/v1/agent-flow?position_id=1",headers:admin})).json();
    expect(latest).toEqual(original);
  });

  it("blocks foreign media and prices not present in position facts", async () => {
    const foreignId = Number(app.db.prepare("INSERT INTO service_positions(position_name,status) VALUES ('另一岗位','enabled')").run().lastInsertRowid);
    app.db.prepare("INSERT INTO media_assets(name,kind,storage_path,sha256,position_id,status) VALUES ('foreign.jpg','image','foreign.jpg','test-hash',?,'enabled')").run(foreignId);
    const media = await app.inject({method:"PUT",url:"/api/v1/agent-flow",headers:admin,payload:{...flow,nodes:flow.nodes.map(node =>
      node.node_key === "qualify" ? {...node,parts:[{kind:"image",media_name:"foreign.jpg"}]} : node)}});
    expect(media.statusCode).toBe(422);
    const price = await app.inject({method:"PUT",url:"/api/v1/agent-flow",headers:admin,payload:{...flow,nodes:flow.nodes.map(node =>
      node.node_key === "qualify" ? {...node,parts:[{kind:"text",body:"工资987654元/天"}]} : node)}});
    expect(price.statusCode).toBe(422);
    expect(price.json().detail).toContain("岗位事实");
  });

  it("migrates once into a disabled draft and leaves legacy opening data unchanged", async () => {
    const pid = Number(app.db.prepare("INSERT INTO service_positions(position_name,status) VALUES ('迁移岗位','enabled')").run().lastInsertRowid);
    app.db.prepare("INSERT INTO position_opening(position_id,seq,kind,content,status) VALUES (?,1,'text','原始介绍','enabled')").run(pid);
    const first = await app.inject({method:"POST",url:"/api/v1/agent-flow/migrate",headers:admin,payload:{position_id:pid}});
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({version:1,status:"disabled"});
    expect(first.json().nodes[0]).toMatchObject({await_reply:true,parts:[{kind:"text",body:"原始介绍"}]});
    const again = await app.inject({method:"POST",url:"/api/v1/agent-flow/migrate",headers:admin,payload:{position_id:pid}});
    expect(again.json()).toEqual(first.json());
    expect(app.db.prepare("SELECT content FROM position_opening WHERE position_id=?").get(pid)).toMatchObject({content:"原始介绍"});
  });

  it("binds flow and state to the authenticated device and rejects stale revisions", async () => {
    expect((await app.inject({method:"GET",url:"/api/v1/agent/flow?device_code=another-device",headers:device})).statusCode).toBe(403);
    expect((await app.inject({method:"GET",url:"/api/v1/agent-flow?position_id=1",headers:device})).statusCode).toBe(401);
    const state = {session_key:"S:revisions",position_id:1,flow_version:2,node_key:"wage",step_index:1,phase:"awaiting",followup_round:0,revision:3};
    expect((await app.inject({method:"POST",url:"/api/v1/agent/state",headers:device,payload:{device_code:"local-device-001",items:[state]}})).statusCode).toBe(200);
    const stale = await app.inject({method:"POST",url:"/api/v1/agent/state",headers:device,payload:{device_code:"local-device-001",items:[{...state,phase:"running",revision:2}]}});
    expect(stale.json().stale).toEqual(["S:revisions"]);
    const read = await app.inject({method:"GET",url:"/api/v1/agent/state?device_code=local-device-001&session_key=S:revisions",headers:device});
    expect(read.json().items[0]).toMatchObject({phase:"awaiting",revision:3});
  });

  it("only expands the first flow gate when mode=flow is explicit", async () => {
    app.db.prepare("UPDATE agent_devices SET data_json=json_set(data_json,'$.position_id',1) WHERE json_extract(data_json,'$.device_code')='local-device-001'").run();
    app.db.prepare("INSERT INTO position_opening(position_id,seq,kind,content,status) VALUES (1,999,'text','legacy-marker','enabled')").run();
    const normal = await app.inject({method:"GET",url:"/api/v1/agent/opening?device_code=local-device-001",headers:device});
    expect(normal.json().items.some((item:{content:string})=>item.content === "legacy-marker")).toBe(true);
    const segment = await app.inject({method:"GET",url:"/api/v1/agent/opening?device_code=local-device-001&mode=flow",headers:device});
    expect(segment.json().items).toHaveLength(1);
    expect(segment.json().items[0].content).toBe(flow.nodes[0].parts?.[0].body);
    const result = await app.inject({method:"GET",url:"/api/v1/agent/flow?device_code=local-device-001",headers:device});
    expect(result.json()).toMatchObject({position_id:1,version:2});
    await app.inject({method:"PUT",url:"/api/v1/agent-flow",headers:admin,payload:{...flow,status:"disabled"}});
    const disabled = await app.inject({method:"GET",url:"/api/v1/agent/flow?device_code=local-device-001",headers:device});
    expect(disabled.json().nodes).toEqual([]);
  });

  it("accepts a connected disabled node as a bypass and serves its status to devices", async () => {
    const bypassFlow = {
      position_id: 1,
      version: (await app.inject({ method: "GET", url: "/api/v1/agent-flow?position_id=1", headers: admin })).json().version,
      status: "enabled",
      entry_key: "start",
      canvas: { viewport: {} },
      nodes: [
        { node_key: "start", node_type: "text", title: "入口", status: "enabled", await_reply: false,
          parts: [{ kind: "text", body: "入口内容", delay_ms: 2000 }] },
        { node_key: "skip", node_type: "text", title: "停用节点", status: "disabled", await_reply: false,
          parts: [{ kind: "text", body: "不应发送", delay_ms: 2000 }] },
        { node_key: "end", node_type: "end", title: "结束", status: "enabled", parts: [] },
      ],
      edges: [
        { from_key: "start", to_key: "skip", trigger: "default", condition_value: "", priority: 0 },
        { from_key: "skip", to_key: "end", trigger: "default", condition_value: "", priority: 0 },
      ],
    };
    const saved = await app.inject({ method: "PUT", url: "/api/v1/agent-flow", headers: admin, payload: bypassFlow });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().nodes.find((node: { node_key: string }) => node.node_key === "skip").status).toBe("disabled");
    const deviceFlow = await app.inject({ method: "GET", url: "/api/v1/agent/flow?device_code=local-device-001", headers: device });
    expect(deviceFlow.statusCode).toBe(200);
    expect(deviceFlow.json().nodes.find((node: { node_key: string }) => node.node_key === "skip").status).toBe("disabled");
  });

  it("rejects an enabled timeout followup reachable only from a disabled waiting node", async () => {
    const currentVersion = (await app.inject({ method: "GET", url: "/api/v1/agent-flow?position_id=1", headers: admin })).json().version;
    const invalidFlow = {
      position_id: 1,
      version: currentVersion,
      status: "enabled",
      entry_key: "start",
      canvas: { viewport: {} },
      nodes: [
        { node_key: "start", node_type: "text", status: "enabled", await_reply: false,
          parts: [{ kind: "text", body: "入口", delay_ms: 2000 }] },
        { node_key: "skip_wait", node_type: "text", status: "disabled", await_reply: true,
          parts: [{ kind: "text", body: "不发送", delay_ms: 2000 }] },
        { node_key: "active", node_type: "text", status: "enabled", await_reply: true,
          parts: [{ kind: "text", body: "可达节点", delay_ms: 2000 }] },
        { node_key: "followup", node_type: "followup", status: "enabled", parts: [{ kind: "text", body: "复聊", delay_ms: 2000 }] },
        { node_key: "end", node_type: "end", status: "enabled", parts: [] },
      ],
      edges: [
        { from_key: "start", to_key: "skip_wait", trigger: "default", condition_value: "", priority: 0 },
        { from_key: "skip_wait", to_key: "active", trigger: "any_reply", condition_value: "", priority: 0 },
        { from_key: "skip_wait", to_key: "followup", trigger: "timeout", condition_value: "", priority: 1 },
        { from_key: "active", to_key: "end", trigger: "any_reply", condition_value: "", priority: 0 },
        { from_key: "followup", to_key: "end", trigger: "default", condition_value: "", priority: 0 },
      ],
    };
    const response = await app.inject({ method: "PUT", url: "/api/v1/agent-flow", headers: admin, payload: invalidFlow });
    expect(response.statusCode).toBe(422);
    expect(response.json().detail).toContain("启用等待节点");
  });
});
