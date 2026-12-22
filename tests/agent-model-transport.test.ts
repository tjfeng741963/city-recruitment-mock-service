import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { request } from "node:https";
import { providerRequest } from "../src/modules/agent/agent-model-transport.js";
import { normalizeCompletion } from "../src/modules/agent/model-protocol.js";

vi.mock("node:https", () => ({ request: vi.fn() }));

const key = "synthetic-test-key";
function respond(body: string, statusCode = 200, headers: Record<string, string> = {}, light = false) {
  vi.mocked(request).mockImplementationOnce(((_url: URL, options: any, receive: Function) => {
    expect(options.headers.accept).toContain("text/event-stream");
    const req = new EventEmitter();
    return Object.assign(req, { end() {
      const response = Object.assign(new PassThrough(), {
        statusCode, headers: { "content-type": "text/event-stream; charset=utf-8", ...headers },
      });
      receive(response);
      for (const byte of Buffer.from(body)) response.write(Buffer.from([byte]));
      response.end();
    } });
  }) as typeof request);
  return providerRequest("https://provider.example/v1", key, "responses", 2000, { stream: true, ...(light ? { reasoning: { effort: "low" } } : {}) });
}

const item = { type: "message", role: "assistant", content: [{ type: "output_text", text: "姓名和手机号" }] };
const done = { type: "response.completed", response: { status: "completed", model: "fixture", output: [item] } };
const frame = (data: unknown) => "data: " + JSON.stringify(data) + "\r\n\r\n";

it("handles split UTF-8, heartbeats, event names and authoritative final Responses output", async () => {
  const first = frame({ type: "response.output_text.delta", delta: "姓名" });
  const raw = await respond(": ping\r\n\r\n" + first + "event: response.completed\r\n" + frame(done) + "data: [DONE]\n\n");
  expect(normalizeCompletion("responses", raw)).toMatchObject({
    model: "fixture", choices: [{ message: { content: "姓名和手机号" } }],
  });
  const finished = frame({ type: "response.output_item.done", item });
  const result = await respond(finished + frame({ type: "response.completed", response: { status: "completed" } }));
  expect(result).toMatchObject({ output: [item] });
});

it("discards separate reasoning events only in light mode and requires completed assistant text", async () => {
  const prefix = frame({ type: "response.reasoning_summary_text.delta", delta: key }) +
    frame({ type: "response.output_item.done", item: { type: "reasoning", summary: key } });
  const raw = await respond(prefix + frame(done), 200, {}, true);
  expect(normalizeCompletion("responses", raw, true)).toMatchObject({ choices: [{ message: { content: "姓名和手机号" } }] });
  await expect(respond(prefix, 200, {}, true)).rejects.toMatchObject({ code: "provider_response" });
});

it("never accepts partial, failed, tool or reasoning streams as replies", async () => {
  for (const body of [
    frame({ type: "response.output_text.delta", delta: "姓名和手机号" }) + "data: [DONE]\n\n",
    frame({ type: "response.failed" }) + frame(done),
    frame({ type: "response.incomplete" }) + frame(done),
    frame({ type: "response.output_item.added", item: { type: "function_call" } }) + frame(done),
    frame({ type: "response.reasoning_summary_text.delta", delta: key }) + frame(done),
    frame({ type: "response.output_item.done", item: { type: "reasoning" } }) + frame(done),
    "data: invalid\n\n" + frame(done),
  ]) {
    await expect(respond(body)).rejects.toMatchObject({ code: expect.stringMatching(/^provider_(response|reasoning)$/) });
  }
});

it("reports allowlisted provider errors and safe request IDs without reflecting secrets", async () => {
  const body = JSON.stringify({ error: { message: "No available accounts: " + key } });
  const error = await respond(body, 503, { "x-request-id": key, "cf-ray": "abcdef0123456789-FRA" }).catch(e => e);
  expect(error).toMatchObject({ status: 503, traceId: "abcdef0123456789-FRA", message: expect.stringContaining("可用账号") });
  expect(String(error)).not.toContain(key);
  expect(JSON.stringify(error)).not.toContain(key);
  await expect(respond("<html>Bad gateway | Cloudflare</html>", 502, { "x-request-id": "req_12345678" }))
    .rejects.toMatchObject({ traceId: "req_12345678", message: expect.stringContaining("Cloudflare") });
  await expect(respond("error code: 502", 502, { server: "cloudflare", "cf-ray": "abcdef0123456789-LAX" }))
    .rejects.toMatchObject({ message: expect.stringContaining("Cloudflare") });
  await expect(respond("<!doctype html>", 200, { "content-type": "text/html", "cf-ray": "abcdef0123456789-LAX" }))
    .rejects.toMatchObject({ status: 200, traceId: "abcdef0123456789-LAX", message: expect.stringContaining("网页") });
});
