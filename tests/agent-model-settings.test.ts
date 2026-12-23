import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { buildServer } from "../src/server.js";
import { DeviceBridgeStore } from "../src/modules/messaging/device-bridge.js";
import { providerHttpError, providerRequest } from "../src/modules/agent/agent-model-transport.js";
import { complete } from "../src/modules/agent/agent-llm.js";
import { encryptKey, modelChannels, supportsFollowup } from "../src/modules/agent/model-config.js";

vi.mock("../src/modules/agent/agent-model-transport.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/modules/agent/agent-model-transport.js")>(),
  providerRequest: vi.fn(),
}));

let app: ReturnType<typeof buildServer>;
let headers: { authorization: string };
const endpoint = "/api/v1/settings/agent/model";
const draft = { base_url: "https://models.example/v1", api_key: "synthetic-provider-key", model: "fixture-chat", revision: 0 };
const replyText = "好的，麻烦提供一下姓名和手机号，方便我帮您登记。";
const message = { content: JSON.stringify({ messages: [{ type: "text", content: replyText }] }) };

beforeEach(async () => {
  vi.stubEnv("REA_DATABASE_PATH", ":memory:");
  vi.stubEnv("AGENT_LLM_API_KEY", "existing-fixture");
  vi.stubEnv("AGENT_LLM_CONFIG_SECRET", "a separate synthetic configuration encryption secret");
  vi.mocked(providerRequest).mockReset();
  app = buildServer();
  const login = await app.inject({ method: "POST", url: "/api/v1/auth/login",
    payload: { username: "local-admin", password: "local-demo-only" } });
  headers = { authorization: "Bearer " + login.json().access_token };
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await app.close();
  vi.unstubAllEnvs();
});

const testDraft = () => app.inject({ method: "POST", url: endpoint + "/test", headers, payload: draft });
const save = (payload: Record<string, unknown>) => app.inject({ method: "PUT", url: endpoint, headers, payload });
const readSettings = async () => (await app.inject({ method: "GET", url: endpoint, headers })).json();
const readUsage = async () => (await app.inject({ method: "GET", url: endpoint + "/usage", headers })).json();
const reorder = (priority: unknown, priority_revision = 0) => app.inject({
  method: "PUT", url: endpoint + "/priority", headers, payload: { priority, priority_revision },
});
const check = (payload: Record<string, unknown>) => app.inject({ method: "POST", url: endpoint + "/test", headers, payload });
const backup = { ...draft, slot: 1, api_key: "second-fixture-key", model: "qwen-plus" };
const last = { ...backup, slot: 2, base_url: "https://last.example/v1", api_key: "third-fixture-key", model: "glm-4-flash" };
const messages = [{ role: "user" as const, content: "你好" }];

async function activate(...channels: typeof draft[]) {
  for (const channel of channels) {
    vi.mocked(providerRequest).mockResolvedValueOnce({ choices: [{ message }] });
    const checked = await check(channel);
    expect(checked.statusCode).toBe(200);
    expect((await save({ ...channel, test_id: checked.json().test_id })).statusCode).toBe(200);
  }
  vi.mocked(providerRequest).mockClear();
}

it("meters each upstream attempt including rejected text, retries and switching to another key", async () => {
  await activate(draft, backup);
  app.db.exec("DELETE FROM agent_token_usage");
  vi.mocked(providerRequest)
    .mockResolvedValueOnce({ choices: [{ message: { content: "" } }], usage: { prompt_tokens: 11, completion_tokens: 3 } })
    .mockRejectedValueOnce(providerHttpError(402))
    .mockResolvedValueOnce({ choices: [{ message }], usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } });
  await complete(messages, { db: app.db });
  const result = await readUsage();
  expect(result.today).toEqual([
    { slots: [0], requests: 2, missing: 1, input_tokens: 11, output_tokens: 3, total_tokens: 14 },
    { slots: [1], requests: 1, missing: 0, input_tokens: 7, output_tokens: 2, total_tokens: 9 },
  ]);
  expect(result.month).toEqual(result.today);
  expect(result.all).toEqual(result.today);
  expect(JSON.stringify(result)).not.toMatch(/key_id|salt|fixture-key|synthetic-provider/);
  expect((await app.inject({ method: "GET", url: endpoint + "/usage" })).statusCode).toBe(403);
  await reorder([1, 0, 2]);
  expect((await readUsage()).today[0]).toEqual(result.today[1]);
});

it("meters model tests before saving and keeps the same key together across models, slots and rotation", async () => {
  const call = vi.mocked(providerRequest);
  call.mockResolvedValueOnce({ ...responsesReply, usage: { input_tokens: 17, output_tokens: 9, output_tokens_details: { reasoning_tokens: 5 } } });
  const response = await check({ ...draft, protocol: "responses" });
  expect(response.statusCode).toBe(200);
  const saved = await save({ ...draft, protocol: "responses", test_id: response.json().test_id });
  expect(saved.statusCode).toBe(200);
  call.mockResolvedValueOnce({ ...nativeReply, usage: { input_tokens: 4, output_tokens: 1 } });
  const second = { ...backup, api_key: draft.api_key, protocol: "messages" };
  const checked = await check(second);
  expect((await save({ ...second, test_id: checked.json().test_id })).statusCode).toBe(200);
  expect((await readUsage()).today).toEqual([
    { slots: [0, 1], requests: 2, missing: 0, input_tokens: 21, output_tokens: 10, total_tokens: 31 },
  ]);
  await activate({ ...draft, revision: 1, api_key: "replacement-key" });
  expect((await readUsage()).today).toMatchObject([
    { slots: [0], requests: 1, missing: 1, total_tokens: null },
    { slots: [1], requests: 2, total_tokens: 31 },
  ]);
  await save({ slot: 1, revision: 1, disable: true });
  expect((await readUsage()).today[1]).toMatchObject({ slots: [], total_tokens: 31, legacy: false });
});

it("keeps environment key usage distinct, respects Beijing periods and records absent totals", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({
    choices: [{ message }], usage: { total_tokens: 19 },
  }) }));
  await complete(messages, { db: app.db });
  app.db.exec(`INSERT INTO agent_token_usage(key_id,day,total_tokens,requests,missing)
    SELECT key_id,date('now','+8 hours','start of month','-1 day'),13,1,0 FROM agent_token_usage`);
  const result = await readUsage();
  expect(result.today[0]).toMatchObject({ total_tokens: 19, input_tokens: null, output_tokens: null, missing: 0 });
  expect(result.month).toEqual(result.today);
  expect(result.all[0].total_tokens).toBe(32);
  vi.stubEnv("AGENT_LLM_API_KEY", "rotated-fixture");
  expect((await readUsage()).all).toMatchObject([{ slots: [0], total_tokens: 0 }, { slots: [], total_tokens: 32 }]);
});

it("snapshots legacy calls by Beijing day without assigning them to a current key", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE agent_execution_trace(engine,created_at,usage_json,model_channels_json);
      INSERT INTO agent_execution_trace VALUES
        ('agent','2026-12-22 15:59:59','{"total_tokens":23}','[]'),
        ('agent','2026-12-22 16:00:00','{"prompt_tokens":7,"completion_tokens":2}','[{"count":2},{"count":1}]'),
        ('agent','2026-12-22 16:01:00','bad','bad'),
        ('dify','2026-12-22 16:01:00','{"total_tokens":10}','[]')`);
    db.exec(readFileSync("src/db/migrations/096_agent_token_usage.sql", "utf8"));
    expect(db.prepare("SELECT key_id,day,total_tokens,missing FROM agent_token_usage ORDER BY day").all()).toEqual([
      { key_id: "legacy", day: "2026-12-22", total_tokens: 23, missing: 0 },
      { key_id: "legacy", day: "2026-12-23", total_tokens: 9, missing: 2 },
    ]);
  } finally { db.close(); }
});

it("requests light reasoning and exposes only the final recruitment answer across protocols", async () => {
  const call = vi.mocked(providerRequest);
  const hidden = "internal-only-marker";
  for (const [protocol, response, expected] of [
    ["chat", { choices: [{ message: { ...message, reasoning_content: hidden } }] }, { reasoning_effort: "low" }],
    ["messages", { ...nativeReply, content: [{ type: "thinking", thinking: hidden }, ...nativeReply.content] },
      { thinking: { type: "adaptive" }, output_config: { effort: "low" } }],
    ["responses", { ...responsesReply, output: [{ type: "reasoning", summary: hidden }, ...responsesReply.output],
      usage: { output_tokens_details: { reasoning_tokens: 80 } } }, { reasoning: { effort: "low" } }],
  ] as const) {
    call.mockResolvedValueOnce(response);
    const result = await check({ ...draft, protocol });
    expect(result.json()).toMatchObject({ reply: replyText, protocol });
    expect(result.payload).not.toContain(hidden);
    expect(call.mock.calls.at(-1)?.[4]).toMatchObject(expected);
  }
});

it("retries only an explicitly unsupported effort parameter and rejects partial or mixed text", async () => {
  const call = vi.mocked(providerRequest);
  call.mockRejectedValueOnce(providerHttpError(400, "unsupported parameter: reasoning_effort"))
    .mockResolvedValueOnce({ choices: [{ message }] });
  expect((await testDraft()).statusCode).toBe(200);
  expect(call.mock.calls[0][4]).toMatchObject({ reasoning_effort: "low" });
  expect(call.mock.calls[1][4]).not.toHaveProperty("reasoning_effort");
  for (const choice of [
    { message, finish_reason: "length" },
    { message: { reasoning_content: "private-marker" } },
    { message: { content: "<analysis>private-marker</analysis>" + message.content } },
    { message: { content: message.content, tool_calls: [{}] } },
  ]) {
    call.mockResolvedValueOnce({ choices: [choice] });
    const result = await testDraft();
    expect(result.json()).not.toHaveProperty("test_id");
    expect(result.payload).not.toContain("private-marker");
  }
});

it("keeps same-name applicant turns isolated when the dialogue includes separate reasoning", async () => {
  await activate(draft);
  const position = app.db.prepare("INSERT INTO service_positions(position_name,status,data_json) VALUES ('测试岗位','enabled','{}') RETURNING id").get()!;
  const call = vi.mocked(providerRequest);
  const create = app.db.prepare("INSERT INTO agent_conversations(device_code,customer_id,nickname,external_conversation_id) VALUES ('',?,'张先生',?)");
  create.run(81001, "S:memory-a");
  create.run(81002, "S:memory-b");
  const turn = async (session: string, text: string) => {
    call.mockResolvedValueOnce({ choices: [{ message: { ...message, reasoning_content: "secret-plan" } }] });
    const response = await app.inject({ method: "POST", url: "/api/v1/agent/chat", headers,
      payload: { position_id: position.id, session_key: session, text } });
    expect(response.json()).toMatchObject({ ok: true, model: draft.model });
    expect(response.payload).not.toContain("secret-plan");
    const payload = call.mock.calls.at(-1)![4]!;
    expect(payload.reasoning_effort).toBe("low");
    const history = JSON.stringify(payload.messages);
    expect(history).toContain("张先生");
    expect(history).not.toContain("secret-plan");
    return history;
  };
  await turn("S:memory-a", "我叫李小林，想明天上午来面试");
  await turn("S:memory-b", "我叫陈小海，想先问宿舍");
  const first = await turn("S:memory-a", "现在怎么登记呢");
  const second = await turn("S:memory-b", "那还有什么费用吗");
  expect(first).toContain("李小林");
  expect(first).not.toContain("陈小海");
  expect(second).toContain("陈小海");
  expect(second).not.toContain("李小林");
  expect(JSON.stringify(app.db.prepare("SELECT context_json FROM agent_session").all())).not.toContain("secret-plan");
});

it("migrates a previously encrypted main channel without rewriting its key or revision", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const apply = (name: string) => db.exec(readFileSync("src/db/migrations/" + name + ".sql", "utf8"));
    apply("052_agent_execution_trace");
    apply("060_agent_model_settings");
    const encrypted = encryptKey(draft.api_key);
    db.prepare("INSERT INTO agent_model_settings VALUES(1,?,?,?,7,CURRENT_TIMESTAMP)")
      .run(draft.base_url, encrypted, draft.model);
    apply("092_agent_model_channels");
    apply("093_agent_model_priority");
    apply("094_agent_model_protocol");
    apply("095_agent_model_stream");
    expect(db.prepare("SELECT encrypted_key,revision FROM agent_model_settings WHERE id=1").get())
      .toEqual({ encrypted_key: encrypted, revision: 7 });
    const channels = modelChannels(db);
    expect(channels.map(channel => channel.key_configured)).toEqual([true, false, false]);
    expect(channels[0].resolve()).toMatchObject({ apiKey: draft.api_key, model: draft.model, protocol: "chat", stream: false });
  } finally { db.close(); }
});

const nativeReply = {
  model: "claude-sonnet-4-6", content: [{ type: "text", text: message.content }],
  usage: { input_tokens: 10, output_tokens: 9 }, stop_reason: "end_turn",
};
const responsesReply = {
  model: "fixture-chat", status: "completed",
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: message.content }] }],
};

it("probes only the selected model, signs the first working protocol and persists it for subsequent chat", async () => {
  const call = vi.mocked(providerRequest);
  call.mockRejectedValueOnce(providerHttpError(404)).mockResolvedValueOnce(nativeReply);
  const checked = await check({ ...backup, protocol: "auto" });
  expect(checked.statusCode).toBe(200);
  expect(checked.json()).toMatchObject({ protocol: "messages", reply: replyText, attempts: [
    { protocol: "chat", http_status: 404 }, { protocol: "messages", code: "ok" },
  ] });
  expect(call.mock.calls.map(c => [c[1], c[2], c[4]?.model])).toEqual([
    [backup.api_key, "chat/completions", backup.model], [backup.api_key, "messages", backup.model],
  ]);
  const tested = { ...backup, test_id: checked.json().test_id };
  expect((await save({ ...tested, protocol: "responses" })).statusCode).toBe(409);
  expect((await save({ ...tested, protocol: "messages" })).statusCode).toBe(200);
  expect((await readSettings()).channels[1]).toMatchObject({ protocol: "messages", revision: 1 });
  expect((await reorder([1, 0, 2])).statusCode).toBe(200);
  call.mockResolvedValueOnce(nativeReply);
  const result = await complete([
    { role: "system", content: "招聘" }, { role: "system", content: "已发定位卡" },
    { role: "user", content: "面试" }, { role: "assistant", content: "明天可以吗" }, ...messages,
  ], { db: app.db });
  expect(result).toMatchObject({ content: message.content, usage: { prompt_tokens: 10, completion_tokens: 9, total_tokens: 19 } });
  expect(call.mock.calls[2][2]).toBe("messages");
  expect(call.mock.calls[2][4]).toMatchObject({ system: "招聘\n\n已发定位卡", messages: [
    { role: "user", content: "面试" }, { role: "assistant", content: "明天可以吗" }, ...messages,
  ] });
  expect(app.db.prepare("SELECT COUNT(*) n FROM bridge_commands").get()!.n).toBe(0);
});

it("uses the saved Responses payload after a failed Chat Completions channel", async () => {
  await activate(draft);
  const call = vi.mocked(providerRequest);
  call.mockResolvedValueOnce(responsesReply);
  const chosen = { ...backup, protocol: "responses" };
  const checked = await check(chosen);
  expect(checked.json()).toMatchObject({ protocol: "responses", reply: replyText });
  expect((await save({ ...chosen, test_id: checked.json().test_id })).statusCode).toBe(200);
  call.mockRejectedValueOnce(providerHttpError(401)).mockResolvedValueOnce(responsesReply);
  expect((await complete(messages, { db: app.db })).content).toBe(message.content);
  expect(call.mock.calls.map(c => c[2])).toEqual(["responses", "chat/completions", "responses"]);
  expect(call.mock.calls[2][4]).toEqual({ model: backup.model, input: messages, max_output_tokens: 700, store: false });
});

it("finds a streaming Responses endpoint, signs the exact route and reuses it for recruitment", async () => {
  const request = { ...backup, base_url: "https://models.example", protocol: "responses" };
  const call = vi.mocked(providerRequest);
  call.mockRejectedValueOnce(providerHttpError(404)).mockRejectedValueOnce(providerHttpError(404))
    .mockRejectedValueOnce(providerHttpError(400)).mockResolvedValueOnce(responsesReply);
  const tested = await check(request);
  expect(tested.json()).toMatchObject({ base_url: draft.base_url, protocol: "responses", stream: true, reply: replyText });
  expect(call.mock.calls.map(c => [c[0], !!c[4]?.stream])).toEqual([
    [request.base_url, false], [request.base_url, true], [draft.base_url, false], [draft.base_url, true],
  ]);
  const result = { ...request, stream: true, test_id: tested.json().test_id };
  expect((await save(result)).statusCode).toBe(409);
  expect((await save({ ...result, base_url: draft.base_url, stream: false })).statusCode).toBe(409);
  const saved = await save({ ...result, base_url: draft.base_url });
  expect(saved.json().channels[1]).toMatchObject({ base_url: draft.base_url, stream: true, protocol: "responses" });
  await reorder([1, 0, 2]);
  call.mockResolvedValueOnce(responsesReply);
  await complete(messages, { db: app.db });
  expect(call.mock.calls.at(-1)).toMatchObject([draft.base_url, backup.api_key, "responses", expect.any(Number),
    { model: backup.model, stream: true, store: false, input: messages }]);
  call.mockClear().mockRejectedValue(providerHttpError(404));
  await check({ ...request, base_url: draft.base_url, stream: true, revision: 1, api_key: "" });
  expect(call.mock.calls.map(c => c[0])).toEqual([draft.base_url]);
});

it("tries SSE in auto mode, stops on rate limits and leaves custom prefixes alone", async () => {
  const call = vi.mocked(providerRequest);
  call.mockRejectedValueOnce(providerHttpError(404)).mockRejectedValueOnce(providerHttpError(404))
    .mockRejectedValueOnce(providerHttpError(502)).mockResolvedValueOnce(responsesReply);
  const tested = await check({ ...draft, protocol: "auto" });
  expect(tested.json()).toMatchObject({ protocol: "responses", stream: true });
  expect(call.mock.calls.at(-1)?.[4]).toMatchObject({ stream: true, store: false });
  call.mockClear().mockRejectedValue(providerHttpError(429));
  expect((await check({ ...draft, protocol: "auto" })).json().attempts).toHaveLength(1);
  call.mockClear().mockRejectedValue(providerHttpError(404));
  await check({ ...draft, protocol: "auto", base_url: "https://models.example/team/v1" });
  expect(new Set(call.mock.calls.map(c => c[0]))).toEqual(new Set(["https://models.example/team/v1"]));
  expect((await check({ ...draft, protocol: "chat", stream: true })).statusCode).toBe(422);
});

it("discovers the root catalog after /v1 returns HTML and never reports an untested model as active", async () => {
  vi.mocked(providerRequest).mockResolvedValueOnce({}).mockResolvedValueOnce({ data: [{ id: "fixture-chat" }] });
  const result = await app.inject({ method: "POST", url: endpoint + "/models", headers, payload: draft });
  expect(result.json()).toEqual({ models: ["fixture-chat"], base_url: "https://models.example" });
  expect((await readSettings()).revision).toBe(0);
});

it("checks all three protocols without saving on failure or revealing raw provider content", async () => {
  const call = vi.mocked(providerRequest);
  call.mockRejectedValueOnce(providerHttpError(503))
    .mockResolvedValueOnce({ choices: [{ message: { content: "invalid" } }] })
    .mockResolvedValueOnce({ ...responsesReply, output: [{ type: "reasoning" }] });
  const before = await readSettings();
  const failed = await check({ ...backup, protocol: "auto", model: nativeReply.model });
  expect(failed.statusCode).toBeGreaterThanOrEqual(400);
  expect(failed.json().attempts).toMatchObject([
    { protocol: "messages", http_status: 503 }, { protocol: "chat" }, { protocol: "responses", code: "provider_reasoning" },
  ]);
  expect(failed.json()).not.toHaveProperty("test_id");
  expect(failed.payload).not.toContain(backup.api_key);
  expect(await readSettings()).toEqual(before);
});

it("blocks unexpected protocols, reasoning-only outputs, truncated responses and provider errors in success envelopes", async () => {
  expect((await check({ ...draft, protocol: "other" })).statusCode).toBe(422);
  expect(providerRequest).not.toHaveBeenCalled();
  for (const [protocol, body] of [
    ["messages", { ...nativeReply, content: [{ type: "thinking", thinking: draft.api_key }] }],
    ["messages", { ...nativeReply, stop_reason: "max_tokens" }],
    ["responses", { ...responsesReply, output: [{ type: "function_call" }, ...responsesReply.output] }],
    ["responses", { ...responsesReply, status: "incomplete" }],
    ["responses", { ...responsesReply, error: { message: draft.api_key } }],
  ] as const) {
    vi.mocked(providerRequest).mockResolvedValueOnce(body);
    const failed = await check({ ...draft, protocol });
    expect(failed.statusCode).toBeGreaterThanOrEqual(400);
    expect(failed.payload).not.toContain(draft.api_key);
    expect(failed.json()).not.toHaveProperty("test_id");
  }
});

it("uses native authentication when probing a Claude-only catalog", async () => {
  vi.mocked(providerRequest).mockRejectedValueOnce(providerHttpError(401))
    .mockResolvedValueOnce({ data: [{ id: nativeReply.model }] });
  const found = await app.inject({ method: "POST", url: endpoint + "/models", headers, payload: { ...backup, protocol: "auto" } });
  expect(found.json()).toEqual({ models: [nativeReply.model] });
  expect(vi.mocked(providerRequest).mock.calls.map(c => c[2])).toEqual(["models", "messages-models"]);
});

it("uses saved priority in context and live chat, without moving credentials or redirecting settings tests", async () => {
  await activate(draft, backup, last);
  const initial = await readSettings();
  expect(initial).toMatchObject({ priority: [0, 1, 2], priority_revision: 0 });
  const order = await reorder([2, 0, 1]);
  expect(order.statusCode).toBe(200);
  expect(order.json()).toEqual({ priority: [2, 0, 1], priority_revision: 1 });
  const saved = await readSettings();
  expect(saved.channels).toEqual(initial.channels);
  expect(saved).toMatchObject({ ...order.json(), model: draft.model });
  const position = app.db.prepare("INSERT INTO service_positions(position_name,status,data_json) VALUES ('测试岗位','enabled','{}')").run();
  const context = await app.inject({ method: "GET", headers,
    url: "/api/v1/agent/context?position_id=" + position.lastInsertRowid });
  expect(context.json().llm).toEqual({ model: last.model, configured: true });
  const call = vi.mocked(providerRequest);
  call.mockRejectedValueOnce(providerHttpError(429)).mockResolvedValue({ choices: [{ message }] });
  const chat = async () => (await app.inject({ method: "POST", url: "/api/v1/agent/chat", headers,
    payload: { position_id: Number(position.lastInsertRowid), session_key: "S:priority", text: "你好" } })).json();
  expect(await chat()).toMatchObject({ ok: true, model: draft.model });
  expect(await chat()).toMatchObject({ ok: true, model: last.model });
  expect((await check({ ...backup, api_key: "", revision: 1 })).statusCode).toBe(200);
  expect(call.mock.calls.map(c => [c[0], c[1], c[4]?.model])).toEqual(
    [last, draft, last, backup].map(c => [c.base_url, c.api_key, c.model]));
  expect((await save({ slot: 2, revision: 1, disable: true })).statusCode).toBe(200);
  expect((await readSettings()).priority).toEqual([2, 0, 1]);
  expect((await complete(messages, { db: app.db, allowModel: supportsFollowup })).model).toBe(backup.model);
  expect((await complete(messages, { db: app.db })).model).toBe(draft.model);
});

it("requires an exact slot permutation, an up-to-date revision and a protected admin request", async () => {
  for (const invalid of [null, "201", [1, 2], [0, 0, 1], [0, 1, 3], ["0", 1, 2], [0, 1, 2, 0]]) {
    expect((await reorder(invalid)).statusCode).toBe(422);
  }
  const url = endpoint + "/priority";
  const payload = { priority: [1, 2, 0], priority_revision: 0 };
  const login = await app.inject({ method: "POST", url: "/api/v1/auth/login",
    payload: { username: "local-customer", password: "local-demo-only" } });
  const denied = await app.inject({ method: "PUT", url, payload,
    headers: { authorization: "Bearer " + login.json().access_token } });
  expect(denied.statusCode).toBe(403);
  const insecure = await app.inject({ method: "PUT", url, payload, remoteAddress: "192.0.2.10",
    headers: { ...headers, "x-forwarded-proto": "https", host: "recruitment.example" } });
  expect(insecure.statusCode).toBe(400);
  expect((await reorder(payload.priority)).statusCode).toBe(200);
  expect((await reorder([2, 1, 0])).statusCode).toBe(409);
  expect(await readSettings()).toMatchObject({ priority: payload.priority, priority_revision: 1 });
  expect((await reorder([0, 1, 2], 1)).statusCode).toBe(200);
  expect(providerRequest).not.toHaveBeenCalled();
});

it("isolates slot keys, proofs and revisions even on the same provider, including after removal", async () => {
  vi.mocked(providerRequest).mockResolvedValue({ choices: [{ message }] });
  expect((await check({ ...backup, slot: 3 })).statusCode).toBe(422);
  const { test_id } = (await check(backup)).json();
  expect((await save({ ...backup, slot: 0, test_id })).statusCode).toBe(409);
  expect((await save({ ...backup, test_id })).statusCode).toBe(200);
  expect((await check({ ...backup, slot: 2, api_key: "" })).statusCode).toBe(422);
  expect((await check({ ...backup, revision: 1, api_key: "" })).statusCode).toBe(200);
  expect(vi.mocked(providerRequest).mock.calls.at(-1)?.[1]).toBe(backup.api_key);
  const state = await readSettings();
  expect(state.channels.map((c: { revision: number }) => c.revision)).toEqual([0, 1, 0]);
  expect(JSON.stringify(state)).not.toContain(backup.api_key);
  expect(JSON.stringify(app.db.prepare("SELECT * FROM agent_model_settings").all())).not.toContain(backup.api_key);
  expect((await save({ slot: 0, revision: 0, disable: true })).statusCode).toBe(422);
  expect((await save({ slot: 1, revision: 0, disable: true })).statusCode).toBe(409);
  const removed = await save({ slot: 1, revision: 1, disable: true });
  expect(removed.json().channels[1]).toMatchObject({ key_configured: false, revision: 2, model: "", base_url: "" });
  expect((await save({ ...backup, test_id })).statusCode).toBe(409);
  expect((await check({ ...backup, revision: 2, api_key: "" })).statusCode).toBe(422);
});

it("retries a transient failure twice, switches key and model once, and starts the next chat on primary", async () => {
  await activate(draft, backup, last);
  const call = vi.mocked(providerRequest);
  call.mockRejectedValueOnce(providerHttpError(502)).mockRejectedValueOnce(providerHttpError(502))
    .mockRejectedValueOnce(providerHttpError(502)).mockResolvedValue({ choices: [{ message }] });
  const position = app.db.prepare("INSERT INTO service_positions(position_name,status,data_json) VALUES ('测试岗位','enabled','{}')").run();
  const chat = async () => (await app.inject({ method: "POST", url: "/api/v1/agent/chat", headers,
    payload: { position_id: Number(position.lastInsertRowid), session_key: "S:routing", text: "你好" } })).json();
  const first = await chat();
  expect(first).toMatchObject({ ok: true, model: backup.model });
  expect(first.reply.messages).toHaveLength(1);
  expect(call.mock.calls.map(c => c[1])).toEqual([draft.api_key, draft.api_key, draft.api_key, backup.api_key]);
  expect(call.mock.calls[3][4]?.messages).toEqual(call.mock.calls[0][4]?.messages);
  expect((await readSettings()).last_call).toBeNull();
  expect(await chat()).toMatchObject({ ok: true, model: draft.model });
  expect(call).toHaveBeenCalledTimes(5);
});

it("skips missing or unreadable channels, never borrows a working backup for a failed settings test", async () => {
  vi.stubEnv("AGENT_LLM_API_KEY", "");
  await activate(backup, last);
  const call = vi.mocked(providerRequest);
  call.mockRejectedValueOnce(providerHttpError(502)).mockResolvedValue({ choices: [{ message }] });
  expect((await testDraft()).statusCode).toBe(502);
  expect(call).toHaveBeenCalledTimes(1);
  expect((await complete(messages, { db: app.db })).model).toBe(backup.model);
  app.db.prepare("UPDATE agent_model_settings SET encrypted_key='broken' WHERE model=?").run(backup.model);
  expect((await complete(messages, { db: app.db })).model).toBe(last.model);
  expect(call).toHaveBeenCalledTimes(3);
});

it("moves straight past billing, credentials and rate limits, retaining the summary model allowlist", async () => {
  await activate(draft, backup, last);
  const call = vi.mocked(providerRequest);
  call.mockRejectedValueOnce(providerHttpError(402)).mockRejectedValueOnce(providerHttpError(401))
    .mockResolvedValueOnce({ choices: [{ message }] });
  expect((await complete(messages, { db: app.db })).model).toBe(last.model);
  expect(call.mock.calls.map(c => c[0])).toEqual([draft.base_url, backup.base_url, last.base_url]);
  call.mockRejectedValueOnce(providerHttpError(429)).mockResolvedValueOnce({ choices: [{ message }] });
  expect((await complete(messages, { db: app.db, allowModel: supportsFollowup })).model).toBe(last.model);
  expect(call.mock.calls.slice(3).map(c => c[1])).toEqual([backup.api_key, last.api_key]);
});

it("reserves time for both backups when the environment primary times out", async () => {
  vi.stubEnv("AGENT_LLM_TIMEOUT_MS", "9000");
  await activate(backup, last);
  vi.useFakeTimers();
  const fetch = vi.fn((_url: string, options: RequestInit) => new Promise((_resolve, reject) =>
    options.signal!.addEventListener("abort", () => reject(new Error("timeout")))));
  vi.stubGlobal("fetch", fetch);
  const call = vi.mocked(providerRequest);
  call.mockRejectedValueOnce(providerHttpError(403)).mockResolvedValueOnce({ choices: [{ message }] });
  const result = complete(messages, { db: app.db });
  await vi.advanceTimersByTimeAsync(3000);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(call.mock.calls.map(c => c[3])).toEqual([3000, 6000]);
  await expect(result).resolves.toMatchObject({ model: last.model, latency_ms: 3000 });
});

it("records actual device failover and falls back to verified job data only after exhausting the channels", async () => {
  await activate(draft, backup, last);
  const code = "model-failover-device";
  const bridge = new DeviceBridgeStore(app.db);
  const position = app.db.prepare("INSERT INTO service_positions(position_name,status,data_json) VALUES ('测试岗位','enabled',?)")
    .run(JSON.stringify({ work_address: "陈村基地" }));
  app.db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES ('轮换测试','enabled',?)")
    .run(JSON.stringify({ device_code: code, agent_position_id: Number(position.lastInsertRowid) }));
  const auth = { authorization: "Bearer " + bridge.pair(code) };
  bridge.heartbeat(code, "online", "account");
  const chat = async (text: string) => (await app.inject({ method: "POST", url: "/api/v1/agent/chat", headers: auth,
    payload: { device_code: code, session_key: "S:account_candidate", text } })).json();
  const call = vi.mocked(providerRequest);
  call.mockRejectedValueOnce(providerHttpError(402))
    .mockRejectedValueOnce(providerHttpError(403)).mockResolvedValueOnce({ choices: [{ message }] });
  expect(await chat("你好")).toMatchObject({ ok: true, model: last.model });
  expect((await readSettings()).last_call).toMatchObject({ message_count: 1, delivery_status: "", attempts: [
    { slot: 0, count: 1, http_status: 402 }, { slot: 1, count: 1, http_status: 403 }, { slot: 2, count: 1, code: "ok" },
  ] });
  call.mockRejectedValueOnce(providerHttpError(402)).mockRejectedValueOnce(providerHttpError(429))
    .mockRejectedValueOnce(providerHttpError(401));
  const fallback = await chat("这个是在哪里的呢");
  expect(fallback).toMatchObject({ ok: true, model: "", reply: { messages: [{ content: expect.stringContaining("陈村基地") }] } });
  expect(call).toHaveBeenCalledTimes(6);
  expect((await readSettings()).last_call.attempts.map((item: { http_status: number }) => item.http_status)).toEqual([402, 429, 401]);
});

it("does not emit thinking or accept a disallowed response from a backup", async () => {
  await activate(draft, backup, last);
  const call = vi.mocked(providerRequest);
  call.mockRejectedValueOnce(providerHttpError(401))
    .mockResolvedValueOnce({ choices: [{ message: { ...message, reasoning_content: "hidden" } }] })
    .mockResolvedValueOnce({ choices: [{ message }] });
  await expect(complete(messages, { db: app.db })).resolves.toMatchObject({ model: last.model });
  for (const parameters of call.mock.calls) expect(parameters[4]?.thinking).toEqual({ type: "disabled" });
});

it("does not mistake a gateway error followed by an empty reply for two empty replies", async () => {
  await activate(draft, backup);
  const call = vi.mocked(providerRequest);
  call.mockRejectedValueOnce(providerHttpError(502))
    .mockResolvedValueOnce({ choices: [{ message: { content: "" } }] })
    .mockResolvedValueOnce({ choices: [{ message }] });
  const result = await complete(messages, { db: app.db });
  expect(result.model).toBe(draft.model);
  expect(call.mock.calls.map(c => c[1])).toEqual([draft.api_key, draft.api_key, draft.api_key]);
});

it("discovers unique model IDs and protects the settings endpoints", async () => {
  const login = await app.inject({ method: "POST", url: "/api/v1/auth/login",
    payload: { username: "local-customer", password: "local-demo-only" } });
  const denied = await app.inject({ method: "GET", url: endpoint,
    headers: { authorization: "Bearer " + login.json().access_token } });
  expect(denied.statusCode).toBe(403);
  vi.mocked(providerRequest).mockResolvedValue({ data: [{ id: "fixture-chat" }, { id: "other" }, { id: "fixture-chat" }, {}] });
  const found = await app.inject({ method: "POST", url: endpoint + "/models", headers, payload: draft });
  expect(found.statusCode).toBe(200);
  expect(found.json()).toEqual({ models: ["fixture-chat", "other"] });
  expect(providerRequest).toHaveBeenCalledWith(draft.base_url, draft.api_key, "models", expect.any(Number));
});

it("keeps catalog IDs consistent with testable IDs and does not expose provider credentials", async () => {
  vi.mocked(providerRequest).mockResolvedValueOnce({
    data: [" deepseek-flash ", "deepseek-flash", "deepseek-reasoner", "model\nname", draft.api_key, "qwq-32b"]
      .map(id => ({ id })),
  });
  const catalog = await app.inject({ method: "POST", url: endpoint + "/models", headers, payload: draft });
  expect(catalog.statusCode).toBe(200);
  expect(catalog.json().models).toEqual(["deepseek-flash"]);
  expect(catalog.payload).not.toContain(draft.api_key);
  expect((await readSettings()).revision).toBe(0);
});

it("rejects empty or unrelated replies without returning a test proof or provider diagnostics", async () => {
  const call = vi.mocked(providerRequest);
  for (const content of ["ok", "{}", JSON.stringify({ messages: [{ type: "text", content: "服务已连接" }] }),
    JSON.stringify({ skip: true, messages: JSON.parse(message.content).messages }),
    JSON.stringify({ messages: [{ type: "text", content: replyText + draft.api_key }] }).replace("synthetic", "\\u0073ynthetic")]) {
    call.mockResolvedValueOnce({ choices: [{ message: { content } }] });
    const checked = await testDraft();
    expect(checked.statusCode).toBe(422);
    expect(checked.json()).not.toHaveProperty("test_id");
    expect(checked.payload).not.toContain(draft.api_key);
  }
  call.mockResolvedValue({ choices: [{ finish_reason: draft.api_key, message: {} }], echo: "private diagnostic" });
  const empty = await testDraft();
  expect(empty.payload).not.toContain(draft.api_key);
  expect(empty.payload).not.toContain("private diagnostic");
  expect(empty.json()).not.toHaveProperty("test_id");
});

it("tests the exact selected model with a synthetic interview and shows only the provider's reported model", async () => {
  const call = vi.mocked(providerRequest);
  call.mockResolvedValueOnce({ model: "fixture-chat-dated", choices: [{ message }] })
    .mockResolvedValueOnce({ choices: [{ message }] });
  const before = await readSettings();
  const checked = await check(backup);
  expect(checked.statusCode).toBe(200);
  expect(checked.json()).toMatchObject({
    requested_model: backup.model, returned_model: "fixture-chat-dated", latency_ms: expect.any(Number),
    question: "我明天可以来面试。", reply: replyText, test_id: expect.any(String),
  });
  expect(call).toHaveBeenCalledWith(backup.base_url, backup.api_key, "chat/completions", expect.any(Number),
    expect.objectContaining({ model: backup.model, messages: [
      { role: "system", content: expect.stringContaining("姓名和手机号") },
      { role: "user", content: checked.json().question },
    ] }));
  expect(checked.payload).not.toContain(backup.api_key);
  const noModel = await testDraft();
  expect(noModel.json()).toMatchObject({ requested_model: draft.model, returned_model: null });
  expect(await readSettings()).toEqual(before);
  expect(app.db.prepare("SELECT COUNT(*) n FROM bridge_commands").get()!.n).toBe(0);
});

it("rejects a reasoning alias and distinguishes unsupported requests from unavailable channels", async () => {
  const call = vi.mocked(providerRequest);
  call.mockResolvedValueOnce({ model: "deepseek-reasoner", choices: [{ message }] })
    .mockRejectedValueOnce(providerHttpError(400))
    .mockRejectedValueOnce(providerHttpError(503));
  const reasoning = await testDraft();
  expect(reasoning.statusCode).toBe(422);
  expect(reasoning.json()).not.toHaveProperty("test_id");
  for (const expected of [/HTTP 400.*轻度/, /HTTP 503.*渠道/]) {
    const failed = await testDraft();
    expect(failed.json().detail).toMatch(expected);
    expect(failed.json()).not.toHaveProperty("test_id");
  }
  expect(call).toHaveBeenCalledTimes(3);
});

it("activates only the tested draft and uses it for the real Agent chat route", async () => {
  vi.mocked(providerRequest).mockResolvedValue({ model: draft.model, choices: [{ message }] });
  expect((await save(draft)).statusCode).toBe(409);
  const checked = await testDraft();
  expect(checked.statusCode).toBe(200);
  const { test_id } = checked.json();
  expect((await save({ ...draft, model: "other", test_id })).statusCode).toBe(409);

  const saved = await save({ ...draft, test_id });
  expect(saved.statusCode).toBe(200);
  expect(saved.json()).toMatchObject({ model: draft.model, source: "settings", revision: 1, key_configured: true });
  expect(saved.payload).not.toContain(draft.api_key);
  expect(JSON.stringify(app.db.prepare("SELECT * FROM agent_model_settings").get())).not.toContain(draft.api_key);
  expect((await save({ ...draft, test_id })).statusCode).toBe(409);

  const position = app.db.prepare("INSERT INTO service_positions(position_name,status,data_json) VALUES ('测试岗位','enabled','{}') RETURNING id").get()!;
  const chat = await app.inject({ method: "POST", url: "/api/v1/agent/chat", headers,
    payload: { position_id: position.id, session_key: "S:settings-fixture", text: "你好" } });
  expect(chat.json()).toMatchObject({ ok: true, model: draft.model });
  expect(providerRequest).toHaveBeenLastCalledWith(draft.base_url, draft.api_key, "chat/completions", expect.any(Number),
    expect.objectContaining({ model: draft.model }));
});

it("rejects private destinations, inline reasoning and browser submissions over plain HTTP", async () => {
  const badUrl = await app.inject({ method: "POST", url: endpoint + "/models", headers,
    payload: { ...draft, base_url: "https://127.0.0.1/v1" } });
  expect(badUrl.statusCode).toBe(422);
  const insecure = await app.inject({ method: "POST", url: endpoint + "/models",
    headers: { ...headers, origin: "http://production.example:4222" }, payload: draft });
  expect(insecure.statusCode).toBe(400);
  const fakeHost = await app.inject({ method: "POST", url: endpoint + "/models", remoteAddress: "192.0.2.10",
    headers: { ...headers, host: "localhost" }, payload: draft });
  expect(fakeHost.statusCode).toBe(400);
  const forbidden = await app.inject({ method: "POST", url: endpoint + "/test", headers,
    payload: { ...draft, model: "glm-z1-flash" } });
  expect(forbidden.statusCode).toBe(422);
  expect(providerRequest).not.toHaveBeenCalled();
  vi.mocked(providerRequest).mockResolvedValue({ choices: [{ message: { ...message, reasoning_content: "reasoning" } }] });
  expect((await testDraft()).statusCode).toBe(200);
  vi.mocked(providerRequest).mockResolvedValue({ choices: [{ message: { content: "<think>reasoning</think>" + message.content } }] });
  expect((await testDraft()).statusCode).toBe(422);
});

it("lets multiple administrators use the same HTTPS gateway and rejects forged headers at the HTTP listener", async () => {
  vi.stubEnv("REA_AGENT_SETTINGS_HTTPS_ORIGIN", "https://recruitment.example");
  const credentials = { ...draft, api_key: "replacement-synthetic-key" };
  vi.mocked(providerRequest).mockResolvedValue({ model: draft.model, choices: [{ message }] });
  const secureHeaders = { ...headers, host: "recruitment.example", origin: "https://recruitment.example",
    "x-forwarded-proto": "https" };
  const gatewayListener = createServer((request, response) => app.routing(request, response));
  await new Promise<void>(resolve => gatewayListener.listen(0, "127.0.0.1", resolve));
  const port = (gatewayListener.address() as AddressInfo).port;
  vi.stubEnv("REA_AGENT_SETTINGS_PORT", String(port));
  const send = (authHeaders: Record<string, string>, action = "/test", payload = credentials) =>
    new Promise<{ status: number; body: { test_id: string } }>((resolve, reject) => {
      const body = JSON.stringify(payload);
      const req = request(`http://127.0.0.1:${port}${endpoint}${action}`, {
        method: action ? "POST" : "PUT",
        headers: { ...authHeaders, "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      }, response => {
        const chunks: Buffer[] = [];
        response.on("data", chunk => chunks.push(chunk));
        response.on("end", () => {
          try { resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()) }); }
          catch (error) { reject(error); }
        });
        response.on("error", reject);
      });
      req.on("error", reject);
      req.end(body);
    });
  try {
    const rejected = await app.inject({ method: "POST", url: endpoint + "/test", headers: secureHeaders, payload: credentials });
    expect(rejected.statusCode).toBe(400);
    expect((await send({ ...secureHeaders, origin: "https://elsewhere.example" })).status).toBe(400);
    expect(vi.mocked(providerRequest)).not.toHaveBeenCalled();

    const adminTest = await send(secureHeaders);
    expect(adminTest.status).toBe(200);
    const { test_id } = adminTest.body;
    app.db.prepare("INSERT INTO users(username,password_hash,role) SELECT 'other-model-admin',password_hash,'admin' FROM users WHERE username='local-admin'").run();
    const login = await app.inject({ method: "POST", url: "/api/v1/auth/login",
      payload: { username: "other-model-admin", password: "local-demo-only" } });
    expect(login.statusCode).toBe(200);
    const other = { ...secureHeaders, authorization: "Bearer " + login.json().access_token };
    expect((await send(other, "", { ...credentials, test_id })).status).toBe(409);
    const otherTest = await send(other);
    expect(otherTest.status).toBe(200);
    expect((await send(other, "", { ...credentials, test_id: otherTest.body.test_id })).status).toBe(200);
    const status = await app.inject({ method: "GET", url: endpoint, headers });
    expect(status.json()).toMatchObject({ revision: 1, settings_https_url: "https://recruitment.example/settings" });
  } finally {
    await new Promise<void>(resolve => gatewayListener.close(() => resolve()));
  }
});
