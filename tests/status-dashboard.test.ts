import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildServer } from "../src/server.js";

const now = new Date("2026-12-01T18:00:00Z");

describe("recruitment status dashboard", () => {
  let app: ReturnType<typeof buildServer>;
  let admin: { authorization: string };
  let customer: { authorization: string };

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    vi.stubEnv("REA_DATABASE_PATH", ":memory:");
    app = buildServer();
    await app.ready();
    app.db.exec("DELETE FROM agent_messages; DELETE FROM agent_conversations; DELETE FROM candidate_events;");
    admin = await login("local-admin");
    customer = await login("local-customer");
    app.db.prepare("INSERT INTO agent_devices(device_name,data_json) VALUES (?,?)")
      .run("Other", '{"device_code":"other"}');
  });

  afterEach(async () => {
    await app.close();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  async function login(username: string) {
    return {
      authorization: `Bearer ${(await app.inject({
        method: "POST", url: "/api/v1/auth/login", payload: { username, password: "local-demo-only" },
      })).json().access_token}`,
    };
  }

  async function dashboard(headers = admin) {
    const response = await app.inject({ url: "/api/v1/agent/status/dashboard", headers });
    expect(response.statusCode).toBe(200);
    return response.json();
  }

  it("uses the same Shanghai day and device scope for message total, hours and ranking", async () => {
    const message = app.db.prepare("INSERT INTO agent_messages(device_code,customer_id,direction,status,created_at) VALUES (?,1,?,?,?)");
    message.run("local-device-001", "inbound", "received", "2026-12-01 15:59:59");
    message.run("local-device-001", "inbound", "received", "2026-12-01 16:00:00");
    message.run("local-device-001", "outbound", "sent", "2026-12-02T01:30:00+08:00");
    message.run("local-device-001", "outbound", "queued", "2026-12-01 17:30:00");
    message.run("local-device-001", "outbound", "failed", "2026-12-01 17:30:00");
    message.run("local-device-001", "outbound", "simulated", "2026-12-01 17:30:00");
    message.run("other", "inbound", "received", "2026-12-01T17:20:00Z");

    const all = await dashboard();
    expect(all.messages.total).toBe(3);
    const url = "/api/v1/agent/status/dashboard?device_code=other";
    const report = await app.inject({ url, headers: admin });
    expect(report.json()).toMatchObject({
      devices: { total: 1, active_today: 1 }, messages: { total: 1 },
      device_ranking: [{ device_code: "other", count: 1 }],
    });
    expect((await app.inject({ url, headers: customer })).statusCode).toBe(403);
    expect((await app.inject({ url: url + "-missing", headers: admin })).statusCode).toBe(403);
    expect(all.messages.hourly).toHaveLength(24);
    expect(all.messages.hourly.filter((point: { count: number }) => point.count)).toEqual([
      { hour: 0, count: 1 }, { hour: 1, count: 2 },
    ]);
    expect(all.devices.active_today).toBe(2);
    expect(all.device_ranking).toEqual([
      { device_code: "local-device-001", count: 2 }, { device_code: "other", count: 1 },
    ]);
    expect(await dashboard(customer)).toMatchObject({
      devices: { total: 1, active_today: 1 }, messages: { total: 2 },
      device_ranking: [{ device_code: "local-device-001", count: 2 }],
    });
  });

  it("calculates invitation conversion by first inbound day and deduplicates both routes", async () => {
    const addConversation = app.db.prepare("INSERT INTO agent_conversations(device_code,customer_id,external_conversation_id,recruit_status,state) VALUES (?,?,?,?,?) RETURNING id");
    const addMessage = app.db.prepare("INSERT INTO agent_messages(device_code,customer_id,direction,status,created_at) VALUES (?,?,'inbound','received',?)");
    const local = "local-device-001";
    const contact = (id: number, key: string, timestamp: string, status = "none", state = "active", device = local) => {
      addMessage.run(device, id, timestamp);
      return addConversation.get(device, id, key, status, state)!.id;
    };
    contact(1, "S:agent", "2026-11-30 16:00:00");
    const difyId = contact(2, "S:dify", "2026-12-01T02:15:05+08:00");
    const draftId = contact(3, "S:draft", "2026-11-30T20:00:00Z", "pending_invite");
    contact(4, "S:old", "2026-11-30T15:59:59Z");
    contact(5, "R:group", "2026-11-30T20:00:00Z", "invited");
    contact(6, "group:legacy", "2026-11-30T20:00:00Z", "invited");
    contact(7, "S:other", "2026-11-30T20:00:00Z", "invited", "active", "other");
    contact(8, "S:waiting", "2026-12-01T16:00:00Z", "none", "waiting");
    contact(9, "S:ambiguous", "2026-12-01T16:30:00Z", "none", "active");
    contact(10, "S:ambiguous", "2026-12-01T16:30:00Z", "none", "active", "other");
    addMessage.run(local, 1, "2026-12-01T16:00:00Z");
    addMessage.run(local, 4, "2026-12-01T16:00:00Z");
    const archive = app.db.prepare(`INSERT INTO agent_archive (session_key,position_id,interview_confirmed,
      updated_at,dify_device_code,dify_conversation_row_id,dify_external_session) VALUES (?,1,?,'2026-12-01 17:30:00',?,?,?)`);
    archive.run("S:agent", 1, "", null, "");
    archive.run("dify:confirmed", 1, local, difyId, "S:dify");
    archive.run("dify:wrong-association", 1, local, draftId, "S:different");
    archive.run("S:draft", 0, "", null, "");
    archive.run("S:ambiguous", 1, "", null, "");
    app.db.prepare("UPDATE agent_archive SET arrival_status='arrived' WHERE session_key='dify:confirmed'").run();
    const inviteEvent = app.db.prepare("INSERT INTO candidate_events(device_code,customer_id,event_type,status) VALUES (?,?,'invited','invited')");
    inviteEvent.run(local, "1");
    inviteEvent.run(local, "4");

    const own = await dashboard(customer);
    expect(own.daily_trend).toEqual([
      { date: "2026-12-01", total: 3, invited: 2, rate: 66.7 },
      { date: "2026-12-02", total: 2, invited: 0, rate: 0 },
    ]);
    expect(own.state_distribution).toMatchObject({ invited: 1, checked_in: 1, pending_invite: 1, waiting: 1, active: 2 });
    expect((await dashboard()).daily_trend[0]).toEqual({ date: "2026-12-01", total: 4, invited: 3, rate: 75 });

    vi.setSystemTime(new Date("2026-12-02T17:00:00Z"));
    expect((await dashboard(await login("local-customer"))).daily_trend.at(-1)).toEqual({
      date: "2026-12-03", total: 0, invited: 0, rate: null,
    });
  });

  it("returns an empty monthly series when there is no candidate to divide by", async () => {
    expect(await dashboard()).toMatchObject({ messages: { total: 0 }, device_ranking: [], daily_trend: [] });
  });

  it("counts a configured device as active after a heartbeat even with no messages", async () => {
    app.db.prepare("INSERT INTO bridge_devices(device_code,token_hash,heartbeat_at) VALUES (?,'test',?)")
      .run("other", now.getTime() - 60_000);
    expect(await dashboard()).toMatchObject({ devices: { total: 2, active_today: 1 }, messages: { total: 0 } });
    expect(await dashboard(customer)).toMatchObject({ devices: { total: 1, active_today: 0 } });
  });
});
