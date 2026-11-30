/**
 * Agent 会话用的模型调用（OpenAI 兼容）。
 *
 * 配置统一由 model-config.ts 提供：传 db 时优先用设置页保存的配置，
 * 否则回落环境变量。这里只负责发请求和校验响应，**不读 process.env**。
 *
 * 只用非思考模型：payload 里只有 model + messages + temperature + max_tokens；
 * 第三方中转会被显式关掉思考（见 model-config.needsThinkingDisabled）。
 *
 * 没有配 key 时不抛到调用方上层崩掉：抛出一个带 code 的 Error，
 * 路由把它转成 {ok:false,error}，调试页能直接看见「没配模型」而不是 500。
 */

import type { DatabaseSync } from "node:sqlite";
import { ModelProviderError, providerRequest } from "./agent-model-transport.js";
import type { RecontactStage } from "../recontact/recontact.js";
import { needsThinkingDisabled, resolveModelConfig, type ModelConfig } from "./model-config.js";

export type { ModelConfig } from "./model-config.js";
export { needsThinkingDisabled };

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

export type LlmResult = {
  content: string;
  model: string;
  usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | null;
  latency_ms: number;
};

export type CompleteOptions = {
  temperature?: number;
  maxTokens?: number;
  /** 显式配置，优先于 db 和环境变量（设置页测试连接用） */
  config?: ModelConfig;
  /** 传入 db 时优先使用设置页保存的配置 */
  db?: DatabaseSync;
};

export async function complete(
  messages: ChatMessage[],
  opts: CompleteOptions = {},
): Promise<LlmResult> {
  const config = opts.config ?? resolveModelConfig(opts.db);
  if (!config.apiKey) {
    const error = new Error("未配置 AGENT_LLM_API_KEY，无法调用模型");
    (error as Error & { code?: string }).code = "no_api_key";
    throw error;
  }

  const started = Date.now();
  const payload: Record<string, unknown> = {
    model: config.model,
    messages,
    temperature: opts.temperature ?? 0.7,
    max_tokens: opts.maxTokens ?? 700,
  };
  if (needsThinkingDisabled(config.baseUrl)) payload.thinking = { type: "disabled" };
  if (config.managed) {
    const data = await providerRequest(config.baseUrl, config.apiKey, "chat/completions", config.timeoutMs, payload);
    return completionResult(data, config, started);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);

  try {
    const response = await fetch(`${config.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const raw = await response.text();
    if (!response.ok) {
      throw new Error(`模型返回 HTTP ${response.status}：${raw.slice(0, 200)}`);
    }
    return completionResult(JSON.parse(raw), config, started);
  } finally {
    clearTimeout(timer);
  }
}

function completionResult(value: unknown, config: ModelConfig, started: number): LlmResult {
  const data = value as {
    model?: string;
    choices?: Array<{ message?: { content?: string; reasoning_content?: unknown; reasoning?: unknown } }>;
    usage?: LlmResult["usage"] & {
      reasoning_tokens?: number;
      completion_tokens_details?: { reasoning_tokens?: number };
    };
  } | null;
  const message = data?.choices?.[0]?.message;
  const content = message?.content;
  if (message?.reasoning_content || message?.reasoning || /<think(?:\s|>)/i.test(content ?? "") ||
      Number(data?.usage?.reasoning_tokens) > 0 ||
      Number(data?.usage?.completion_tokens_details?.reasoning_tokens) > 0) {
    throw new ModelProviderError("provider_reasoning", "模型返回了思考内容，请选择非思考模型");
  }
  if (typeof content !== "string" || !content.trim()) {
    throw new ModelProviderError("provider_response", "模型返回空内容");
  }
  if (config.managed && content.includes(config.apiKey)) {
    throw new ModelProviderError("provider_response", "模型响应包含不应返回的内容");
  }
  const model = data?.model;
  return {
    content,
    model: typeof model === "string" && model && (!config.managed || !model.includes(config.apiKey)) ? model : config.model,
    usage: data?.usage ? {
      prompt_tokens: Number.isFinite(data.usage.prompt_tokens) ? data.usage.prompt_tokens : undefined,
      completion_tokens: Number.isFinite(data.usage.completion_tokens) ? data.usage.completion_tokens : undefined,
      total_tokens: Number.isFinite(data.usage.total_tokens) ? data.usage.total_tokens : undefined,
    } : null,
    latency_ms: Date.now() - started,
  };
}

/** 把 ```json 包裹、前后多余文字都剥掉，只留第一个 JSON 对象。 */
export function parseJsonObject(raw: string): Record<string, unknown> {
  let text = String(raw || "").trim();
  if (text.startsWith("```")) {
    text = text.replace(/^```[a-zA-Z]*\n?/, "").replace(/\n?```$/, "").trim();
  }
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("模型没有返回 JSON 对象");
  const parsed = JSON.parse(text.slice(start, end + 1)) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("模型返回的不是 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

export type AgentFollowupDecision =
  | { needed: false }
  | { needed: true; stage: RecontactStage; reason: string };

export function parseAgentFollowup(value: unknown): AgentFollowupDecision | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { needed, stage, reason } = value as Record<string, unknown>;
  if (needed === false) return { needed: false };
  if (needed !== true || (stage !== "work_location" && stage !== "interview_invite") || typeof reason !== "string") return;
  const explanation = reason.trim();
  if (!explanation || explanation.length > 120) return;
  return { needed: true, stage, reason: explanation };
}
