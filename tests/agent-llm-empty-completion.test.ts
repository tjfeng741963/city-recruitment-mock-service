import { afterEach, describe, expect, it, vi } from "vitest";
import { complete, type ChatMessage } from "../src/modules/agent/agent-llm.js";

const config = {
  baseUrl: "https://api.deepseek.com/v1",
  apiKey: "sk-test-secret",
  model: "deepseek-flash",
  timeoutMs: 30_000,
};
const messages: ChatMessage[] = [{ role: "user", content: "你好" }];

const response = (body: unknown) => new Response(JSON.stringify(body), {
  status: 200,
  headers: { "content-type": "application/json" },
});
const body = (choice: Record<string, unknown>) => ({ model: "deepseek-flash", choices: [choice], usage: {} });

describe("模型空补全的自动重试", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("首次缺少 content 时用同一 payload 重试一次并成功", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(body({ message: { role: "assistant" }, finish_reason: "length" })))
      .mockResolvedValueOnce(response(body({ message: { role: "assistant", content: '{"skip":true}' }, finish_reason: "stop" })));
    vi.stubGlobal("fetch", fetchMock);

    const result = await complete(messages, { config });

    expect(result.content).toBe('{"skip":true}');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [first, second] = fetchMock.mock.calls;
    expect(second[1]?.body).toBe(first[1]?.body);
  });

  it("两次都空时抛结构化错误，带 finish_reason 和脱敏响应片段", async () => {
    const fetchMock = vi.fn(async () => response({
      ...body({ message: { role: "assistant" }, finish_reason: "length" }),
      // 上游把 key 回显在响应里时，错误片段必须先脱敏再截断。
      echo: config.apiKey,
    }));
    vi.stubGlobal("fetch", fetchMock);

    const error = await complete(messages, { config }).catch(value => value as Error & { code?: string });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(error).toMatchObject({ code: "empty_completion" });
    expect(error.message).toContain("finish_reason=length");
    expect(error.message).toContain("已自动重试 1 次");
    expect(error.message).toContain("***");
    expect(error.message).not.toContain(config.apiKey);
  });

  it("正常响应只请求一次，不触发重试", async () => {
    const fetchMock = vi.fn(async () => response(body({ message: { role: "assistant", content: "你好" }, finish_reason: "stop" })));
    vi.stubGlobal("fetch", fetchMock);

    const result = await complete(messages, { config });

    expect(result.content).toBe("你好");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("返回 reasoning_content 时仍按思考内容拦截，不把空 content 当成可重试错误", async () => {
    const fetchMock = vi.fn(async () => response(body({
      message: { role: "assistant", reasoning_content: "先想一下" },
      finish_reason: "stop",
    })));
    vi.stubGlobal("fetch", fetchMock);

    await expect(complete(messages, { config })).rejects.toMatchObject({ code: "provider_reasoning" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
