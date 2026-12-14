import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";
import { messageCreatedEvent } from "../src/modules/messaging/stream-events.js";

describe("observed device outbound messages", () => {
  let app: FastifyInstance;
  let admin: Record<string, string>;
  let device: Record<string, string>;
  const saved = { ...process.env };
  const code = "pc-observe";
  const contact = "S:customer";
  const payload = { event_id: `${contact}:102`, contact_id: contact, nickname: "Customer", content: "An actual reply", sent_at: "2026-11-06T02:00:00Z" };
  const post = (action: string, body: object, headers = device) => app.inject({ method: "POST", url: `/api/v1/bridge/devices/${code}/${action}`, headers, payload: body });
  const observe = (body: object = payload) => post("outbound", body);
  const count = (table: string) => Number((app.db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE device_code=?`).get(code) as { n: number }).n);

  beforeEach(async () => {
    process.env.REA_DATABASE_PATH = ":memory:";
    process.env.REA_MESSAGE_CHANNEL_PROVIDER = "bridge";
    process.env.REA_DIFY_PROVIDER = "mock";
    app = buildServer();
    await app.ready();
    const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "local-admin", password: "local-demo-only" } });
    admin = { authorization: `Bearer ${login.json().access_token}` };
    app.db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES ('Observer','enabled',?)").run(JSON.stringify({ device_code: code, observe_only: true }));
    const pair = await post("pair", {}, admin);
    device = { authorization: `Bearer ${pair.json().device_token}` };
    await post("heartbeat", { state: "online", account_id: "owner" });
  });
  afterEach(async () => {
    await app?.close();
    for (const key of ["REA_DATABASE_PATH", "REA_MESSAGE_CHANNEL_PROVIDER", "REA_DIFY_PROVIDER"]) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
  });

  it("records an agent bubble without unread, automation or delivery side effects", async () => {
    const result = await observe();
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({ status: "processed", created: true });
    expect(count("agent_messages")).toBe(1);
    expect(count("message_deliveries")).toBe(0);
    expect(count("bridge_commands")).toBe(0);
    expect(count("message_events")).toBe(0);
    expect(app.db.prepare("SELECT unread,last_msg,last_msg_at FROM agent_conversations WHERE device_code=?").get(code))
      .toMatchObject({ unread: 0, last_msg: payload.content, last_msg_at: "2026-11-06T02:00:00.000Z" });
    const messages = await app.inject({ url: `/api/v1/agent/messages?device_code=${code}&customer_id=${result.json().customer_id}`, headers: admin });
    expect(messages.json().items[0]).toMatchObject({ role: "agent", direction: "outbound", status: "sent", content: payload.content });
    expect(messageCreatedEvent(app.db, code, result.json().customer_id, result.json().source_event_id)?.event.data.message)
      .toMatchObject({ role: "agent", source: "bridge" });
  });

  it("allocates integer ids even when a group conversation stored a text customer_id", async () => {
    // 群聊会话历史把 customer_id 写成了群名（TEXT）：SQLite 的 MAX() 会取到它，
    // +1 退化成 1，新联系人插入撞 UNIQUE(device_code,customer_id) → 整条上报 500。
    app.db.prepare("INSERT INTO agent_conversations(device_code,customer_id,nickname,external_conversation_id) VALUES (?,?,?,?)")
      .run(code, "预约报名群", "预约报名群", "group:预约报名群");
    const first = await observe();
    expect(first.statusCode).toBe(200);
    const second = await observe({ ...payload, event_id: `${contact}:104`, contact_id: "S:another", nickname: "Another" });
    expect(second.statusCode).toBe(200);
    const ids = app.db.prepare("SELECT customer_id FROM bridge_contacts WHERE device_code=?").all(code)
      .map((row) => (row as { customer_id: unknown }).customer_id);
    expect(ids).toHaveLength(2);
    expect(ids.every((id) => typeof id === "number")).toBe(true);
    expect(new Set(ids).size).toBe(2);
  });

  it("deduplicates event replay but preserves distinct messages with equal text", async () => {
    await observe();
    expect((await observe()).json()).toMatchObject({ status: "duplicate", created: false });
    expect((await observe({ ...payload, event_id: `${contact}:103` })).statusCode).toBe(200);
    expect(count("agent_messages")).toBe(2);
    expect((await observe({ ...payload, content: "changed" })).statusCode).toBe(409);
    expect((await observe({ ...payload, contact_id: "S:other" })).statusCode).toBe(409);
    expect((await observe({ ...payload, sent_at: "2026-11-06T03:00:00Z" })).statusCode).toBe(409);
    expect(count("agent_conversations")).toBe(1);
  });

  it("does not overwrite a newer conversation preview with delayed observations", async () => {
    await observe({ ...payload, event_id: "new", sent_at: "2026-11-06T04:00:00Z", content: "newest" });
    await observe();
    await post("inbound", { ...payload, event_id: "late-inbound", sent_at: "2026-11-06T03:00:00Z", content: "older inbound" });
    expect(app.db.prepare("SELECT last_msg,unread FROM agent_conversations WHERE device_code=?").get(code)).toMatchObject({ last_msg: "newest", unread: 1 });
  });

  it("requires device credentials, enabled device and online heartbeat", async () => {
    expect((await post("outbound", payload, {})).statusCode).toBe(401);
    expect((await post("outbound", payload, admin)).statusCode).toBe(401);
    await post("heartbeat", { state: "offline" });
    expect((await observe()).statusCode).toBe(409);
    await post("heartbeat", { state: "online", account_id: "owner" });
    app.db.prepare("UPDATE agent_devices SET status='disabled' WHERE json_extract(data_json,'$.device_code')=?").run(code);
    expect((await observe()).statusCode).toBe(403);
    expect(count("agent_messages")).toBe(0);
  });

  it.each([
    { ...payload, sent_at: "yesterday" }, { ...payload, sent_at: 123 },
    { ...payload, content: " " }, { ...payload, event_id: "" },
    { ...payload, sent_at: "2026-11-06T02:00:00" },
  ])("rejects malformed observations before writing", async body => {
    expect((await observe(body)).statusCode).toBe(422);
    expect(count("agent_messages")).toBe(0);
  });

  const manual = async () => {
    await post("inbound", { event_id: "seed", contact_id: contact, nickname: "Customer", content: "hello" });
    const customer = (app.db.prepare("SELECT customer_id FROM bridge_contacts WHERE device_code=?").get(code) as { customer_id: number }).customer_id;
    const response = await app.inject({ method: "POST", url: `/api/v1/agent/conversations/${customer}/send`, headers: admin, payload: { device_code: code, content: payload.content } });
    expect(response.statusCode).toBe(202);
    return (await post("claim", {})).json().command;
  };
  const receipt = (command: { id: string; lease_token: string }, messageId = payload.event_id) => post("receipts", { command_id: command.id, lease_token: command.lease_token, status: "succeeded", message_id: messageId });

  it.each(["S:another:102", "R:wrong-group:102", "102", "S:customer:", "S:customer:   ", "S:customer:other:102"])(
    "rejects unbound live private reply receipt %s before the outbound upload arrives", async messageId => {
      const command = await manual();
      expect((await receipt(command, messageId)).statusCode).toBe(422);
      expect(app.db.prepare("SELECT status FROM bridge_commands WHERE id=?").get(command.id)).toMatchObject({ status: "claimed" });
      expect(app.db.prepare("SELECT status FROM agent_messages WHERE device_code=? AND direction='outbound'").get(code))
        .toMatchObject({ status: "queued" });
      expect(count("bridge_outbound")).toBe(0);
      expect((await receipt(command)).statusCode).toBe(200);
    },
  );

  it("acknowledges an identical historical private receipt without accepting a new opaque success", async () => {
    const command = await manual();
    const historicalId = `keyboard-${command.id}`;
    app.db.prepare("UPDATE bridge_commands SET status='succeeded',message_id=? WHERE id=?").run(historicalId, command.id);
    expect((await receipt(command, historicalId)).statusCode).toBe(200);
    expect((await receipt(command, `${contact}:102`)).statusCode).toBe(409);
    expect(app.db.prepare("SELECT status,message_id FROM bridge_commands WHERE id=?").get(command.id))
      .toMatchObject({ status: "succeeded", message_id: historicalId });
    expect(count("bridge_outbound")).toBe(0);
  });

  it("does not offer a resend after a mismatched receipt and expired private lease", async () => {
    const command = await manual();
    expect((await receipt(command, "S:another:102")).statusCode).toBe(422);
    app.db.prepare("UPDATE bridge_commands SET lease_until=0 WHERE id=?").run(command.id);
    expect((await post("claim", {})).json().command).toBeNull();
    expect(app.db.prepare("SELECT status FROM bridge_commands WHERE id=?").get(command.id)).toMatchObject({ status: "unknown" });
    const retry = await app.inject({ method: "POST", url: `/api/v1/agent/devices/${code}/queue/${command.id}/retry`, headers: admin });
    expect(retry.statusCode).toBe(409);
    expect((await post("claim", {})).json().command).toBeNull();
  });

  it("queues a saved native position card after its text and gates it to supported clients", async () => {
    const account = "1688858186855249";
    const target = `S:${account}_7881299918302353`;
    await post("heartbeat", { state: "online", account_id: account });
    const incoming = await post("inbound", { event_id: "card-test", contact_id: target, nickname: "Card test", content: "where" });
    const { customer_id: customer } = incoming.json();
    const position = Number(app.db.prepare("SELECT id FROM service_positions WHERE status='enabled' LIMIT 1").get()!.id);
    app.db.prepare("UPDATE agent_devices SET data_json=json_set(data_json,'$.position_id',?) WHERE json_extract(data_json,'$.device_code')=?").run(position, code);
    const location = { name: "内环东路", address: "广州大学城", lat: 23.055726, lng: 113.391448 };
    const opening = Number(app.db.prepare("INSERT INTO position_opening(position_id,seq,kind,content,status) VALUES (?,99,'location',?,'enabled')")
      .run(position, JSON.stringify(location)).lastInsertRowid);
    const url = `/api/v1/agent/conversations/${customer}/send`;
    const claim = () => app.inject({ method: "POST", url: `/api/v1/bridge/devices/${code}/claim?manual_attachment=1`, headers: device, payload: {} });
    const body = { device_code: code, content: "集合点", attachment: { kind: "location", id: opening } };
    const send = () => app.inject({ method: "POST", url, headers: { ...admin, "idempotency-key": "native-card" }, payload: body });
    const submitted = await send();
    expect(submitted.statusCode, submitted.body).toBe(202);
    const commands = submitted.json().commands;
    expect(commands).toHaveLength(2);
    expect((await send()).json().commands).toEqual(commands);
    expect((await post("claim", {})).json().command).toBeNull();
    const text = (await claim()).json().command;
    expect(text.content).toBe("集合点");
    expect(text.attachment.kind).toBe("text");
    expect((await claim()).json().command).toBeNull();
    expect((await receipt(text, `${target}:321`)).statusCode).toBe(200);
    expect((await post("claim", {})).json().command).toBeNull();
    const card = (await claim()).json().command;
    expect(card).toMatchObject({ kind: "manual_attachment", contact_id: target, attachment: { kind: "location", location } });
    expect((await receipt(card, "S:wrong:322")).statusCode).toBe(422);
    expect((await receipt(card, `${target}:322`)).statusCode).toBe(200);
    app.db.prepare("UPDATE position_opening SET status='disabled' WHERE id=?").run(opening);
    const replay = await send();
    expect(replay.statusCode).toBe(200);
    expect(replay.json().commands.map((command: { command_id: string }) => command.command_id)).toEqual(commands.map((command: { command_id: string }) => command.command_id));
    const messages = await app.inject({ url: `/api/v1/agent/messages?device_code=${code}&customer_id=${customer}`, headers: admin });
    expect(messages.json().items).toEqual(expect.arrayContaining([expect.objectContaining({ content: "[位置卡] 内环东路", status: "sent" })]));
  });

  it("fails an unclaimed card when the web page checks it after expiration", async () => {
    const account = "1688858186855249";
    await post("heartbeat", { state: "online", account_id: account });
    const incoming = await post("inbound", { event_id: "expired-card-in", contact_id: `S:${account}_7881299918302353`, nickname: "Card test", content: "where" });
    const { customer_id: customer } = incoming.json();
    const position = Number(app.db.prepare("SELECT id FROM service_positions WHERE status='enabled' LIMIT 1").get()!.id);
    app.db.prepare("UPDATE agent_devices SET data_json=json_set(data_json,'$.position_id',?) WHERE json_extract(data_json,'$.device_code')=?").run(position, code);
    const opening = Number(app.db.prepare("INSERT INTO position_opening(position_id,seq,kind,content,status) VALUES (?,99,'location',?,'enabled')")
      .run(position, JSON.stringify({ name: "东门", address: "集合点", lat: 23.05, lng: 113.39 })).lastInsertRowid);
    const submitted = await app.inject({ method: "POST", url: `/api/v1/agent/conversations/${customer}/send`, headers: admin,
      payload: { device_code: code, attachment: { kind: "location", id: opening } } });
    expect(submitted.statusCode, submitted.body).toBe(202);
    app.db.prepare("UPDATE bridge_commands SET created_at=0 WHERE id=?").run(submitted.json().command_id);
    await post("heartbeat", { state: "offline" });
    const messages = await app.inject({ url: `/api/v1/agent/messages?device_code=${code}&customer_id=${customer}`, headers: admin });
    expect(messages.json().items).toEqual(expect.arrayContaining([expect.objectContaining({ content: "[位置卡] 东门", status: "failed", send_error: expect.stringContaining("素材已过期") })]));
  });

  it.each(["unchanged", "changed", "changed-after", "predecessor", "account", "uncertain", "unproven", "before-send"] as const)(
    "retries only a known unsent location card with its original current inputs (%s)", async scenario => {
      const account = "1688858186855249";
      const target = `S:${account}_7881299918302353`;
      await post("heartbeat", { state: "online", account_id: account });
      const incoming = await post("inbound", { event_id: "card-retry-in", contact_id: target, nickname: "Card test", content: "where" });
      const customer = incoming.json().customer_id;
      const position = Number(app.db.prepare("SELECT id FROM service_positions WHERE status='enabled' LIMIT 1").get()!.id);
      app.db.prepare("UPDATE agent_devices SET data_json=json_set(data_json,'$.position_id',?) WHERE json_extract(data_json,'$.device_code')=?").run(position, code);
      const original = { name: "东门", address: "集合点", lat: 23.05, lng: 113.39 };
      const asset = Number(app.db.prepare("INSERT INTO position_opening(position_id,seq,kind,content,status) VALUES (?,99,'location',?,'enabled')")
        .run(position, JSON.stringify(original)).lastInsertRowid);
      const send = await app.inject({ method: "POST", url: `/api/v1/agent/conversations/${customer}/send`, headers: admin,
        payload: { device_code: code, content: "集合点", attachment: { kind: "location", id: asset } } });
      expect(send.statusCode, send.body).toBe(202);
      const [txt, card] = send.json().commands;
      const claim = () => post("claim?manual_attachment=1", {});
      const first = (await claim()).json().command;
      expect(first.id).toBe(txt.command_id);
      expect((await receipt(first, `${target}:400`)).statusCode).toBe(200);
      if (scenario === "before-send") {
        const attempted = (await claim()).json().command;
        expect(attempted.id).toBe(card.command_id);
        expect((await post("receipts", { command_id: attempted.id, lease_token: attempted.lease_token, status: "failed",
          error: "发送前会话已变化，素材未发送" })).statusCode).toBe(200);
      }
      const created = Date.now() - 11 * 60_000;
      app.db.prepare("UPDATE bridge_commands SET created_at=? WHERE id=?").run(created, card.command_id);
      expect((await claim()).json().command).toBeNull();
      if (scenario === "changed") app.db.prepare("UPDATE position_opening SET content=? WHERE id=?").run(JSON.stringify({ ...original, lat: 24 }), asset);
      if (scenario === "predecessor") app.db.prepare("UPDATE bridge_commands SET status='unknown' WHERE id=?").run(txt.command_id);
      if (scenario === "account") await post("heartbeat", { state: "online", account_id: "1688858186855250" });
      if (scenario === "uncertain") app.db.prepare("UPDATE bridge_commands SET error='未回读到唯一新消息，请核对' WHERE id=?").run(card.command_id);
      if (scenario === "unproven") app.db.prepare("UPDATE bridge_commands SET error='' WHERE id=?").run(card.command_id);
      const retry = await app.inject({ method: "POST", url: `/api/v1/agent/devices/${code}/queue/${card.command_id}/retry`, headers: admin });
      if (scenario !== "unchanged" && scenario !== "changed-after" && scenario !== "before-send") {
        expect(retry.statusCode).toBe(409);
        expect((await claim()).json().command).toBeNull();
        return;
      }
      expect(retry.statusCode, retry.body).toBe(200);
      expect(app.db.prepare("SELECT status FROM agent_messages WHERE id=?").get(card.message_id)?.status).toBe("queued");
      if (scenario === "changed-after") {
        app.db.prepare("UPDATE position_opening SET status='disabled' WHERE id=?").run(asset);
        expect((await claim()).json().command).toBeNull();
        expect(app.db.prepare("SELECT status FROM agent_messages WHERE id=?").get(card.message_id)?.status).toBe("failed");
        return;
      }
      const second = (await claim()).json().command;
      expect(second).toMatchObject({ id: card.command_id, contact_id: target, attachment: { kind: "location", location: original } });
      expect(app.db.prepare("SELECT created_at FROM bridge_commands WHERE id=?").get(card.command_id)?.created_at).toBe(created);
      expect((await receipt(second, `${target}:401`)).statusCode).toBe(200);
      expect((await claim()).json().command).toBeNull();
      expect(count("bridge_commands")).toBe(2);
    },
  );

  it.each([true, false])("reconciles a manual reply with a real id, receipt first=%s", async receiptFirst => {
    const command = await manual();
    if (receiptFirst) expect((await receipt(command)).statusCode).toBe(200);
    expect((await observe()).statusCode).toBe(200);
    if (!receiptFirst) expect((await receipt(command)).statusCode).toBe(200);
    expect((await observe()).json().created).toBe(false);
    expect((await receipt(command)).statusCode).toBe(200);
    expect(app.db.prepare("SELECT COUNT(*) n FROM agent_messages WHERE device_code=? AND direction='outbound'").get(code)).toMatchObject({ n: 1 });
    expect(app.db.prepare("SELECT status FROM agent_messages WHERE device_code=? AND direction='outbound'").get(code)).toMatchObject({ status: "sent" });
    expect(count("bridge_commands")).toBe(1);
    expect(count("message_deliveries")).toBe(1);
  });

  it("keeps a direct reply with identical text separate from an unrelated manual command", async () => {
    const command = await manual();
    await receipt(command, `${contact}:different-id`);
    await observe();
    expect(app.db.prepare("SELECT COUNT(*) n FROM agent_messages WHERE device_code=? AND direction='outbound'").get(code)).toMatchObject({ n: 2 });
  });

  it("preserves the greatest message id during reconciliation so after_id never misses the next message", async () => {
    const command = await manual();
    await observe();
    const cursor = (app.db.prepare("SELECT MAX(id) id FROM agent_messages").get() as { id: number }).id;
    await receipt(command);
    await observe({ ...payload, event_id: `${contact}:103`, content: "next" });
    const rows = app.db.prepare("SELECT content FROM agent_messages WHERE device_code=? AND id>?").all(code, cursor);
    expect(rows).toEqual([expect.objectContaining({ content: "next" })]);
  });

  it("keeps identical external event ids isolated by device", async () => {
    await observe();
    const otherCode = "pc-other";
    app.db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES ('Other','enabled',?)").run(JSON.stringify({ device_code: otherCode, observe_only: true }));
    const pair = await app.inject({ method: "POST", url: `/api/v1/bridge/devices/${otherCode}/pair`, headers: admin });
    const headers = { authorization: `Bearer ${pair.json().device_token}` };
    await app.inject({ method: "POST", url: `/api/v1/bridge/devices/${otherCode}/heartbeat`, headers, payload: { state: "online", account_id: "other-owner" } });
    const other = await app.inject({ method: "POST", url: `/api/v1/bridge/devices/${otherCode}/outbound`, headers, payload });
    expect(other.statusCode).toBe(200);
    const original = app.db.prepare("SELECT customer_id FROM bridge_contacts WHERE device_code=?").get(code) as { customer_id: number };
    expect(other.json().customer_id).not.toBe(original.customer_id);
    expect(count("agent_messages")).toBe(1);
  });

  it("accepts normalized multiline database content without duplicating a manual reply", async () => {
    const multiline = { ...payload, content: "line one\r\nline two" };
    await post("inbound", { event_id: "seed", contact_id: contact, nickname: "Customer", content: "hello" });
    const customer = (app.db.prepare("SELECT customer_id FROM bridge_contacts WHERE device_code=?").get(code) as { customer_id: number }).customer_id;
    await app.inject({ method: "POST", url: `/api/v1/agent/conversations/${customer}/send`, headers: admin, payload: { device_code: code, content: multiline.content } });
    const command = (await post("claim", {})).json().command;
    await observe({ ...multiline, content: "line one\nline two" });
    expect((await receipt(command)).statusCode).toBe(200);
    expect(count("agent_messages")).toBe(2);
  });

  it("rejects a receipt referencing another contact's observed message", async () => {
    const command = await manual();
    await observe({ ...payload, contact_id: "S:other" });
    expect((await receipt(command)).statusCode).toBe(409);
    expect(app.db.prepare("SELECT status FROM bridge_commands WHERE id=?").get(command.id)).toMatchObject({ status: "claimed" });
  });
});
