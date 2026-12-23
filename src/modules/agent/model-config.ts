/**
 * 模型配置的唯一入口。
 *
 * 优先级：`/settings` 保存到库里的配置 > 环境变量（AGENT_LLM_*）。
 * 只有主渠道可使用环境变量。备用渠道必须独立配置、测试并保存。
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { modelDatabase } from "../../enterprise-context.js";
import { ModelProviderError } from "./agent-model-transport.js";

export const MODEL_PROTOCOLS = ["chat", "messages", "responses"] as const;
export type ModelProtocol = typeof MODEL_PROTOCOLS[number];

export type ModelConfig = {
  protocol?: ModelProtocol;
  stream?: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  managed?: boolean;
};

export const MODEL_SLOTS = [0, 1, 2] as const;
export type ModelSlot = typeof MODEL_SLOTS[number];

export function modelPriority(db: DatabaseSync) {
  const row = modelDatabase(db).prepare("SELECT priority, revision FROM agent_model_priority WHERE id=1").get()!;
  return { priority: JSON.parse(String(row.priority)) as ModelSlot[], priority_revision: Number(row.revision) };
}

/** Only runtime selection uses priority. Credential lookup always uses the original slot. */
export function orderedModelChannels(db?: DatabaseSync) {
  const channels = modelChannels(db);
  return db ? modelPriority(db).priority.map(slot => channels[slot]) : channels;
}

/** 库里的原始行，供设置页展示 revision / updated_at。 */
export type StoredModel = {
  protocol: ModelProtocol;
  stream: number;
  base_url: string;
  encrypted_key: string;
  model: string;
  revision: number;
  updated_at: string;
};

/**
 * 允许用于「复聊摘要」这类要求稳定 JSON 输出的模型。
 * 不在白名单的模型仍可用于普通对话，但摘要接口会返回 503。
 */
export const FOLLOWUP_MODELS: readonly string[] = ["deepseek-chat", "deepseek-flash", "qwen-plus", "glm-4-flash"];

export function supportsFollowup(model: string): boolean {
  return FOLLOWUP_MODELS.includes(String(model || "").trim());
}

/**
 * 第三方中转（非 DeepSeek 官方域名）默认走思考模式，响应带 reasoning_content，
 * 会被 agent-llm 的校验拦成 provider_reasoning；官方接口不认识该参数，
 * 所以只在非官方地址时显式关闭。
 */
export function needsThinkingDisabled(baseUrl: string): boolean {
  return !/^https?:\/\/api\.deepseek\.com(?:\/|$)/i.test(String(baseUrl || "").trim());
}

/** 环境变量里的兜底配置（没有在设置页保存过时使用）。 */
export function environmentModel(): ModelConfig {
  const timeoutMs = Number(process.env.AGENT_LLM_TIMEOUT_MS);
  return {
    baseUrl: (process.env.AGENT_LLM_BASE_URL || "https://api.deepseek.com/v1").replace(/\/+$/, ""),
    apiKey: (process.env.AGENT_LLM_API_KEY || "").trim(),
    model: (process.env.AGENT_LLM_MODEL || "deepseek-chat").trim(),
    timeoutMs: Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : 45_000,
  };
}

/** 从服务端密钥派生出用途隔离的子密钥（加密、测试签名等）。 */
export function configSecret(purpose: string): Buffer {
  const value = process.env.AGENT_LLM_CONFIG_SECRET?.trim() || process.env.REA_LOCAL_JWT_SECRET?.trim();
  if (!value || value.length < 24) {
    throw new ModelProviderError("settings_secret", "服务端尚未配置模型密钥保护，请联系部署管理员");
  }
  return Buffer.from(hkdfSync("sha256", value, "city-recruitment-agent", purpose, 32));
}

export function encryptKey(apiKey: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", configSecret("encryption"), iv);
  const ciphertext = Buffer.concat([cipher.update(apiKey, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
}

function decryptKey(value: string): string {
  const key = configSecret("encryption");
  try {
    const data = Buffer.from(value, "base64");
    const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
    cipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString("utf8");
  } catch {
    throw new ModelProviderError("settings_secret", "无法解密已保存的模型 Key，请联系部署管理员");
  }
}

export function storedModelRow(db: DatabaseSync, slot: ModelSlot = 0): StoredModel | undefined {
  return modelDatabase(db).prepare("SELECT base_url,encrypted_key,model,protocol,stream,revision,updated_at FROM agent_model_settings WHERE id=?")
    .get(slot + 1) as StoredModel | undefined;
}

/** Read metadata first. Decrypt only the channel actually selected for a request. */
export function modelChannels(db?: DatabaseSync) {
  const defaults = environmentModel();
  return MODEL_SLOTS.map(slot => {
    const row = db && storedModelRow(db, slot);
    const stored = row?.encrypted_key ? row : undefined;
    const env = slot === 0 && !row ? defaults : undefined;
    const baseUrl = stored?.base_url ?? env?.baseUrl ?? "";
    const model = stored?.model ?? env?.model ?? "";
    const protocol = stored?.protocol ?? "chat";
    const stream = stored?.stream === 1;
    return {
      slot,
      protocol,
      stream,
      base_url: baseUrl,
      model,
      source: stored ? "settings" : env ? "environment" : "none",
      key_configured: Boolean(stored || env?.apiKey),
      revision: row?.revision ?? 0,
      updated_at: row?.updated_at ?? null,
      resolve: (): ModelConfig => ({
        baseUrl,
        protocol,
        stream,
        apiKey: stored ? decryptKey(stored.encrypted_key) : env?.apiKey ?? "",
        model,
        timeoutMs: defaults.timeoutMs,
        managed: Boolean(stored),
      }),
    };
  });
}
