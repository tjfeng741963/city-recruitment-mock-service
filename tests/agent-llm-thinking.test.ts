import { describe, expect, it } from "vitest";
import { needsThinkingDisabled } from "../src/modules/agent/agent-llm.js";

describe("第三方中转关闭思考模式", () => {
  it("官方 DeepSeek 地址不加 thinking 参数", () => {
    expect(needsThinkingDisabled("https://api.deepseek.com/v1")).toBe(false);
    expect(needsThinkingDisabled("https://api.deepseek.com")).toBe(false);
    expect(needsThinkingDisabled("  https://api.deepseek.com/v1  ")).toBe(false);
  });

  it("第三方中转地址显式关闭思考", () => {
    expect(needsThinkingDisabled("https://ai.wcapis.com/v1")).toBe(true);
    expect(needsThinkingDisabled("https://example.com/v1")).toBe(true);
  });

  it("空地址按第三方处理，避免漏关思考", () => {
    expect(needsThinkingDisabled("")).toBe(true);
    expect(needsThinkingDisabled(undefined as unknown as string)).toBe(true);
  });

  it("形似的域名不会被误判成官方", () => {
    expect(needsThinkingDisabled("https://api.deepseek.com.evil.com/v1")).toBe(true);
    expect(needsThinkingDisabled("https://myapi.deepseek.com/v1")).toBe(true);
  });
});
