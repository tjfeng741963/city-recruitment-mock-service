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
import { ModelProviderError, providerHttpError, providerRequest } from "./agent-model-transport.js";
import type { RecontactStage } from "../recontact/recontact.js";
import { environmentModel, orderedModelChannels, needsThinkingDisabled, type ModelConfig, type ModelSlot } from "./model-config.js";

export type { ModelConfig } from "./model-config.js";
export { needsThinkingDisabled };

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

export type LlmResult = {
  content: string;
  model: string;
  /** 供应商明确回报的型号。model 兼容旧调用，在缺失时回退到请求型号。 */
  reportedModel?: string;
  usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | null;
  latency_ms: number;
};

export type ChannelAttempt = {
  slot: ModelSlot;
  revision: number;
  count: number;
  code: string;
  http_status?: number;
};

export type CompleteOptions = {
  temperature?: number;
  maxTokens?: number;
  /** 显式配置，优先于 db 和环境变量（设置页测试连接用） */
  config?: ModelConfig;
  /** 传入 db 时优先使用设置页保存的配置 */
  db?: DatabaseSync;
  allowModel?: (model: string) => boolean;
  attempts?: ChannelAttempt[];
};

const EMPTY_COMPLETION = "empty_completion";
const RETRY_DELAYS_MS = [300, 600];

export async function complete(
  messages: ChatMessage[],
  opts: CompleteOptions = {},
): Promise<LlmResult> {
  const started = Date.now();
  const noKey = new ModelProviderError("no_api_key", "未配置 AGENT_LLM_API_KEY，无法调用模型");
  if (opts.config) {
    if (!opts.config.apiKey) throw noKey;
    return completeOnChannel(messages, opts, opts.config, started, started + opts.config.timeoutMs);
  }

  // The client waits 45 s. Split remaining time, including backoff, among
  // eligible channels. An early failure gives its unused time to the next one.
  const deadline = started + Math.min(environmentModel().timeoutMs, 38_000);
  const channels = orderedModelChannels(opts.db).filter(channel =>
    channel.key_configured && (!opts.allowModel || opts.allowModel(channel.model)));
  if (!channels.length) throw noKey;
  let failure = new ModelProviderError("provider_timeout", "请求模型服务超时");
  for (const [index, channel] of channels.entries()) {
    const now = Date.now();
    if (now >= deadline) break;
    const until = now + Math.ceil((deadline - now) / (channels.length - index));
    const attempt: ChannelAttempt = { slot: channel.slot, revision: channel.revision, count: 0, code: "failed" };
    opts.attempts?.push(attempt);
    try {
      const result = await completeOnChannel(messages, opts, channel.resolve(), started, until, attempt);
      attempt.code = "ok";
      return result;
    } catch (error) {
      if (!(error instanceof ModelProviderError)) throw error;
      attempt.code = error.code;
      attempt.http_status = error.status;
      failure = error;
    }
  }
  throw failure;
}

async function completeOnChannel(
  messages: ChatMessage[], opts: CompleteOptions, config: ModelConfig, started: number, deadline: number,
  record?: ChannelAttempt,
): Promise<LlmResult> {
  const payload: Record<string, unknown> = {
    model: config.model,
    messages,
    temperature: opts.temperature ?? 0.7,
    max_tokens: opts.maxTokens ?? 700,
  };
  if (needsThinkingDisabled(config.baseUrl)) payload.thinking = { type: "disabled" };

  let previousEmpty = false;
  for (let attempt = 0; ; attempt++) {
    const timeoutMs = deadline - Date.now();
    if (timeoutMs <= 0) throw new ModelProviderError("provider_timeout", "请求模型服务超时");
    try {
      if (record) record.count++;
      return await requestCompletion(payload, { ...config, timeoutMs }, started);
    } catch (error) {
      if (!(error instanceof ModelProviderError)) throw error;
      const empty = error.code === EMPTY_COMPLETION;
      if (empty && previousEmpty) {
        throw new ModelProviderError(EMPTY_COMPLETION, `模型连续返回空内容（已自动重试 1 次）：${error.message}`);
      }
      previousEmpty = empty;
      const transient = error.code === "provider_unavailable" || error.code === "provider_timeout"
        || error.status === 408 || (error.status ?? 0) >= 500;
      const delay = RETRY_DELAYS_MS[attempt];
      const retry = empty || (transient && !opts.config);
      if (!retry || delay === undefined || Date.now() + delay >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

/** 把上游响应体压成 200 字内的诊断片段：错误信息必须带上 finish_reason 才能区分
 * 「被长度截断」与「供应商真的返回空」，同时先脱掉 api_key 再截断，防止密钥出现在
 * 看板/日志/客户端错误里。
 */
function responseSnippet(value: unknown, apiKey: string): string {
  let raw: string;
  try { raw = JSON.stringify(value) ?? String(value); } catch { raw = String(value); }
  const safe = apiKey ? raw.split(apiKey).join("***") : raw;
  return safe.slice(0, 200);
}

/**
 * 单次请求（managed 走校验过公网地址的 https 通道，其余走 fetch）。
 * 重试由 complete() 负责，这里保持「一次调用一次请求」。
 */
async function requestCompletion(
  payload: Record<string, unknown>,
  config: ModelConfig,
  started: number,
): Promise<LlmResult> {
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

    if (!response.ok) {
      await response.body?.cancel();
      throw providerHttpError(response.status);
    }
    return completionResult(await response.json(), config, started);
  } catch (error) {
    if (error instanceof ModelProviderError) throw error;
    if (controller.signal.aborted) throw new ModelProviderError("provider_timeout", "请求模型服务超时");
    if (error instanceof SyntaxError) throw new ModelProviderError("provider_response", "模型服务未返回有效 JSON");
    throw new ModelProviderError("provider_unavailable", "无法连接模型服务");
  } finally {
    clearTimeout(timer);
  }
}

function completionResult(value: unknown, config: ModelConfig, started: number): LlmResult {
  const data = value as {
    model?: string;
    choices?: Array<{
      message?: { content?: string; reasoning_content?: unknown; reasoning?: unknown };
      finish_reason?: string;
    }>;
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
    // 不把空串/缺字段透给调用方：调用方会把它当作正常回复继续解析，最后变成
    // 「模型输出缺少 messages 数组」这类与上游无关的误报。finish_reason 常常就是
    // 根因（length=被 max_tokens 截断，stop=供应商空包），必须原样带出来。
    const finish = data?.choices?.[0]?.finish_reason;
    const reason = typeof finish === "string" && finish ? finish : "未知";
    throw new ModelProviderError(EMPTY_COMPLETION,
      `模型返回空内容（finish_reason=${reason}；响应片段：${responseSnippet(value, config.apiKey)}）`);
  }
  if (config.managed && content.includes(config.apiKey)) {
    throw new ModelProviderError("provider_response", "模型响应包含不应返回的内容");
  }
  const model = data?.model;
  const reportedModel = typeof model === "string" && model.trim() && (!config.managed || !model.includes(config.apiKey))
    ? model : undefined;
  return {
    content,
    model: reportedModel ?? config.model,
    reportedModel,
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
