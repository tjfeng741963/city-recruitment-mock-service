import type { ChatMessage } from "./agent-llm.js";
import { ModelProviderError } from "./agent-model-transport.js";
import { needsThinkingDisabled, type ModelConfig, type ModelProtocol } from "./model-config.js";

export function completionRequest(config: ModelConfig, messages: ChatMessage[], temperature: number, maxTokens: number, light = false) {
  const model = config.model;
  if (config.protocol === "responses") {
    return {
      endpoint: "responses",
      payload: {
        model, input: messages, max_output_tokens: maxTokens, store: false,
        ...(light ? { reasoning: { effort: "low" } } : {}),
        ...(config.stream ? { stream: true } : {}),
      },
    } as const;
  }
  const standard = {
    temperature,
    ...(needsThinkingDisabled(config.baseUrl) ? { thinking: { type: "disabled" } } : {}),
  };
  const options = { model, max_tokens: maxTokens };
  if (config.protocol === "messages") {
    const mode = light ? { thinking: { type: "adaptive" }, output_config: { effort: "low" } } : standard;
    const system = messages.filter(item => item.role === "system").map(item => item.content).join("\n\n");
    const dialogue = messages.filter(item => item.role !== "system");
    return {
      endpoint: "messages",
      payload: { ...options, ...mode, ...(system ? { system } : {}), messages: dialogue },
    } as const;
  }
  const mode = light ? { reasoning_effort: "low" } : standard;
  return { endpoint: "chat/completions", payload: { ...options, ...mode, messages } } as const;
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

// 将原生响应转成已有的统一校验结构。只读取助手正文，跳过独立推理块，拒绝截断和工具调用。
export function normalizeCompletion(protocol: ModelProtocol | undefined, value: unknown, light = false): unknown {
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
  const output = blocks(data.output).filter(item => !light || item.type !== "reasoning");
  if (light && !native && !output.length && Array.isArray(data.output) && data.output.some(item => item?.type === "reasoning")) {
    throw new ModelProviderError("provider_reasoning", "仅返回推理信息，缺少最终正文");
  }
  const parts = native
    ? blocks(data.content).filter(item => !light || !["thinking", "redacted_thinking"].includes(item.type ?? ""))
    : output.flatMap(item => blocks(item.content));
  const usage = data.usage;
  if (!light && (hasReasoning(data) || output.some(hasReasoning) || parts.some(hasReasoning) ||
      Number(usage?.reasoning_tokens) > 0 || Number(usage?.output_tokens_details?.reasoning_tokens) > 0 ||
      Number(usage?.completion_tokens_details?.reasoning_tokens) > 0)) {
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
