import type { ChatMessage } from "./agent-llm.js";
import { ModelProviderError } from "./agent-model-transport.js";
import { needsThinkingDisabled, type ModelConfig, type ModelProtocol } from "./model-config.js";

export function completionRequest(config: ModelConfig, messages: ChatMessage[], temperature: number, maxTokens: number) {
  const model = config.model;
  if (config.protocol === "responses") {
    return {
      endpoint: "responses",
      payload: { model, input: messages, max_output_tokens: maxTokens, store: false, ...(config.stream ? { stream: true } : {}) },
    } as const;
  }
  const options = {
    model, temperature, max_tokens: maxTokens,
    ...(needsThinkingDisabled(config.baseUrl) ? { thinking: { type: "disabled" } } : {}),
  };
  if (config.protocol === "messages") {
    const system = messages.filter(item => item.role === "system").map(item => item.content).join("\n\n");
    const dialogue = messages.filter(item => item.role !== "system");
    return {
      endpoint: "messages",
      payload: { ...options, ...(system ? { system } : {}), messages: dialogue },
    } as const;
  }
  return { endpoint: "chat/completions", payload: { ...options, messages } } as const;
}

interface Block {
  status?: string;
  type?: string;
  text?: string;
  role?: string;
  content?: Block[];
  reasoning_content?: unknown;
  reasoning?: unknown;
}

function blocks(value: unknown): Block[] {
  if (!Array.isArray(value)) return [];
  return value.filter(item => item && typeof item === "object");
}

function hasReasoning(item: Block) {
  return Boolean(item.reasoning_content || item.reasoning ||
    item.type === "thinking" || item.type === "redacted_thinking" || item.type === "reasoning");
}

// 将原生响应转成已有的统一校验结构。只读取助手正文，拒绝截断、思考和工具调用。
export function normalizeCompletion(protocol: ModelProtocol | undefined, value: unknown): unknown {
  if (!protocol || protocol === "chat") return value;
  const data = value as {
    model?: string; error?: unknown; status?: string; stop_reason?: string;
    output?: Block[]; content?: Block[]; reasoning_content?: unknown; reasoning?: unknown;
    usage?: { input_tokens?: number; output_tokens?: number; reasoning_tokens?: number;
      output_tokens_details?: { reasoning_tokens?: number }; completion_tokens_details?: { reasoning_tokens?: number } };
  } | null;
  if (!data || data.error || (data.status && data.status !== "completed") ||
      (data.stop_reason && !["end_turn", "stop_sequence"].includes(data.stop_reason))) {
    throw new ModelProviderError("provider_response", "模型未完成文本回复");
  }
  const native = protocol === "messages";
  const output = blocks(data.output);
  const parts = native ? blocks(data.content) : output.flatMap(item => blocks(item.content));
  const usage = data.usage;
  if (hasReasoning(data) || output.some(hasReasoning) || parts.some(hasReasoning) ||
      Number(usage?.reasoning_tokens) > 0 || Number(usage?.output_tokens_details?.reasoning_tokens) > 0 ||
      Number(usage?.completion_tokens_details?.reasoning_tokens) > 0) {
    throw new ModelProviderError("provider_reasoning", "模型返回了思考内容，请选择非思考模型");
  }
  const textType = native ? "text" : "output_text";
  if ((!native && output.some(item => item.type !== "message" || item.role !== "assistant" ||
      (item.status && item.status !== "completed"))) ||
      !parts.length || parts.some(part => part.type !== textType || typeof part.text !== "string")) {
    throw new ModelProviderError("provider_response", "模型响应与所选协议的文本格式不匹配");
  }
  const input = usage?.input_tokens;
  const generated = usage?.output_tokens;
  return {
    model: data.model,
    choices: [{ message: { content: parts.map(part => part.text).join("") } }],
    usage: usage && {
      prompt_tokens: input, completion_tokens: generated,
      total_tokens: typeof input === "number" && typeof generated === "number" ? input + generated : undefined,
    },
  };
}
