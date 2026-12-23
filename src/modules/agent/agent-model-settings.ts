import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { rolePreHandler } from "../../auth/rbac.js";
import { complete, parseJsonObject } from "./agent-llm.js";
import { tokenUsage } from "./token-usage.js";
import { ModelProviderError, modelBaseUrl, providerRequest } from "./agent-model-transport.js";
import {
  configSecret, encryptKey, MODEL_PROTOCOLS, MODEL_SLOTS, modelChannels, modelPriority, storedModelRow,
  type ModelConfig, type ModelProtocol, type ModelSlot,
} from "./model-config.js";

const route = "/api/v1/settings/agent/model";
const proofLifetime = 5 * 60_000;

function agentModelStatus(db: DatabaseSync) {
  const channels = modelChannels(db).map(({ resolve, ...summary }) => summary);
  const latest = db.prepare(`SELECT created_at, status, delivery_status, model_channels_json,
      CASE WHEN json_valid(reply_json) THEN json_array_length(reply_json,'$.messages') ELSE 0 END AS message_count
    FROM agent_execution_trace WHERE model_channels_json <> '[]'
    ORDER BY created_at DESC, rowid DESC LIMIT 1`).get();
  const httpsOrigin = settingsHttpsOrigin();
  return {
    ...channels[0],
    channels,
    ...modelPriority(db),
    last_call: latest ? {
      at: String(latest.created_at).replace(" ", "T") + "Z",
      status: latest.status,
      delivery_status: latest.delivery_status,
      message_count: Number(latest.message_count || 0),
      attempts: JSON.parse(String(latest.model_channels_json)),
    } : null,
    settings_https_url: httpsOrigin ? httpsOrigin + "/settings" : "",
  };
}

function field(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isChatModel(id: string, apiKey: string): boolean {
  return id.length > 0 && id.length <= 200 && !/[\u0000-\u001f\u007f]/.test(id) &&
    !id.includes(apiKey) && !/(?:reasoner|thinking|glm-z1|(?:^|[\W_])(?:r1|qwq)(?:$|[\W_]))/i.test(id);
}

const testQuestion = "我明天可以来面试。";

function recruitmentReply(content: string, apiKey: string): string {
  let output: Record<string, unknown>;
  try { output = parseJsonObject(content); } catch { return ""; }
  const items = output.messages;
  if (output.skip === true || !Array.isArray(items) || !items.length ||
      !items.every(item => item?.type === "text" && field(item.content))) return "";
  const reply = items.map(item => field(item.content)).join("\n");
  // JSON 转义在解析后才还原，不能只检查上游的原始字符串。
  if (reply.includes(apiKey) || reply.length > 500) return "";
  return reply;
}

function settingsHttpsOrigin(): string {
  try {
    const url = new URL(process.env.REA_AGENT_SETTINGS_HTTPS_ORIGIN ?? "");
    return url.protocol === "https:" && !url.username && !url.password ? url.origin : "";
  } catch {
    return "";
  }
}

function requireProtectedOrigin(request: FastifyRequest) {
  // Loopback also supports the SSH tunnel used by operators of HTTP deployments.
  const isLoopback = (hostname: string) => ["localhost", "127.0.0.1", "::1", "[::1]"].includes(hostname);
  const origin = request.headers.origin;
  let originUrl: URL | undefined;
  try { originUrl = origin ? new URL(origin) : undefined; } catch { /* reject invalid origins below */ }
  const settingsPort = Number(process.env.REA_AGENT_SETTINGS_PORT ?? 0);
  const socket = request.raw.socket;
  const publicOrigin = settingsHttpsOrigin();
  // The HTTPS gateway overwrites this header and forwards to the private settings listener.
  // The public HTTP listener must never use it to decide whether a request is secure.
  const fromGateway = settingsPort > 0 && socket.localPort === settingsPort && publicOrigin &&
    request.headers["x-forwarded-proto"] === "https" && "https://" + request.host === publicOrigin;
  if (fromGateway && (!origin || origin === publicOrigin)) return;
  const localConnection = settingsPort
    ? socket.localPort === settingsPort
    : isLoopback(socket.remoteAddress ?? "") && isLoopback(socket.localAddress ?? "127.0.0.1");
  if ((request.protocol === "https" && (!origin || origin === "https://" + request.host)) ||
      (localConnection && isLoopback(request.hostname) &&
        (!origin || (originUrl?.protocol === "http:" && originUrl.host === request.host)))) return;
  throw new ModelProviderError("insecure_origin", "请通过 HTTPS 或本机安全转发打开设置后再提交 Key");
}

function draftCredentials(db: DatabaseSync, slot: ModelSlot, body: Record<string, unknown>) {
  const suppliedUrl = field(body.base_url);
  if (!suppliedUrl || suppliedUrl.length > 512) throw new ModelProviderError("invalid_provider_url", "请填写有效的模型 API 地址");
  const baseUrl = modelBaseUrl(suppliedUrl);
  let apiKey = field(body.api_key);
  if (!apiKey) {
    const current = modelChannels(db)[slot].resolve();
    let activeUrl: string | undefined;
    try { activeUrl = modelBaseUrl(current.baseUrl); } catch { /* a legacy URL is not reusable */ }
    if (activeUrl === baseUrl) apiKey = current.apiKey;
  }
  if (!apiKey || apiKey.length > 2048 || /[^\x21-\x7e]/.test(apiKey)) {
    throw new ModelProviderError("invalid_provider_key", "请填写该供应商的有效 API Key");
  }
  return { baseUrl, apiKey };
}

function signedDraft(user: number, slot: ModelSlot, revision: number, draft: ModelConfig, expires: number): Buffer {
  return createHmac("sha256", configSecret("test-proof"))
    .update(JSON.stringify([user, slot, revision, draft.baseUrl, draft.apiKey, draft.model, draft.protocol, !!draft.stream, expires])).digest();
}

type ProtocolChoice = ModelProtocol | "auto";

// Only freshly entered keys can be tested against the other standard path.
// A saved key is bound to one exact URL, including its path.
function candidateUrls(baseUrl: string, newKey: boolean) {
  const url = new URL(baseUrl);
  if (!newKey || (url.pathname !== "/" && url.pathname !== "/v1")) return [baseUrl];
  return [baseUrl, url.pathname === "/" ? url.origin + "/v1" : url.origin];
}

function stopProbe(error: ModelProviderError) {
  return error.code === "invalid_provider_url" || error.status === 402 || error.status === 429;
}

async function readCatalog(urls: string[], apiKey: string, protocol: ProtocolChoice) {
  const endpoints: ("models" | "messages-models")[] = protocol === "messages" ? ["messages-models"] : ["models"];
  if (protocol === "auto") endpoints.push("messages-models");
  const deadline = Date.now() + 24_000;
  let failure = new ModelProviderError("provider_no_catalog", "供应商未提供可读的模型列表，可手动填写模型 ID 后测试");
  for (const baseUrl of urls) {
    for (const endpoint of endpoints) {
      const timeout = Math.min(12_000, deadline - Date.now());
      if (timeout <= 0) throw failure;
      try {
        const catalog = await providerRequest(baseUrl, apiKey, endpoint, timeout) as { data?: unknown };
        if (!Array.isArray(catalog?.data)) break;
        const ids = catalog.data.map(item => field(item?.id)).filter(id => isChatModel(id, apiKey));
        const models = Array.from(new Set(ids)).sort().slice(0, 1000);
        return baseUrl === urls[0] ? { models } : { models, base_url: baseUrl };
      } catch (error) {
        if (!(error instanceof ModelProviderError) || stopProbe(error)) throw error;
        failure = error;
        if (![400, 401, 403, 404].includes(error.status ?? 0)) break;
      }
    }
  }
  throw failure;
}

async function testReply(db: DatabaseSync, config: ModelConfig) {
  const result = await complete([
    { role: "system", content: '你是招聘客服。应聘者确认可以来面试，尚未提供姓名和手机号。只用一句简短中文请他提供姓名和手机号以便登记。只输出 JSON 对象，格式为 {"messages":[{"type":"text","content":"你的回复"}]}。' },
    { role: "user", content: testQuestion },
  ], { db, dialogue: true, config });
  const answer = recruitmentReply(result.content, config.apiKey);
  if (!answer) throw new ModelProviderError("invalid_reply", "模型可连接，但没有返回 Agent 所需的 JSON 格式");
  if (!/姓名|名字|称呼/.test(answer) || !/手机|电话|联系方式|联系号码/.test(answer)) {
    throw new ModelProviderError("invalid_reply", "模型已回复，但未按测试要求询问姓名和电话，请换一个型号再试");
  }
  if (result.reportedModel && !isChatModel(result.reportedModel, config.apiKey)) {
    throw new ModelProviderError("invalid_reply", "供应商返回的型号不适用于轻度对答，请换一个型号再试");
  }
  return {
    requested_model: config.model, returned_model: result.reportedModel ?? null,
    latency_ms: result.latency_ms, question: testQuestion, reply: answer,
  };
}

function protocolOrder(choice: ProtocolChoice, model: string): readonly ModelProtocol[] {
  if (choice !== "auto") return [choice];
  if (/claude/i.test(model)) return ["messages", "chat", "responses"];
  return MODEL_PROTOCOLS;
}

function testFailure(error: ModelProviderError) {
  if (error.code === "empty_completion") return "模型连续返回空内容，请检查所选型号或稍后重试";
  if (error.message.startsWith("供应商返回 HTTP")) return error.message;
  if (error.status === 400) return "供应商返回 HTTP 400，请检查型号是否支持对话接口和轻度对答";
  if (error.status === 503) return "供应商返回 HTTP 503，当前无法提供该模型，请核对渠道或稍后重试";
  return error.message;
}

type ProbeAttempt = {
  base_url: string; protocol: ModelProtocol; stream: boolean; code: string;
  http_status?: number; detail?: string; trace_id?: string;
};

async function probeModel(db: DatabaseSync, params: ModelConfig, urls: string[], choice: ProtocolChoice, stream?: boolean) {
  const routes = urls.flatMap(baseUrl => protocolOrder(choice, params.model).flatMap(protocol => {
    const modes = protocol !== "responses" ? [false] : stream === undefined ? [false, true] : [stream];
    return modes.map(mode => ({ baseUrl, protocol, stream: mode }));
  }));
  const attempts: ProbeAttempt[] = [];
  const deadline = Date.now() + 58_000;
  for (const [index, route] of routes.entries()) {
    // Share the browser request budget so a slow first protocol cannot starve SSE.
    const timeoutMs = Math.min(params.timeoutMs, Math.floor((deadline - Date.now()) / (routes.length - index)));
    if (timeoutMs <= 0) return { attempts };
    const draft = { ...params, ...route, timeoutMs };
    const attempt = { base_url: route.baseUrl, protocol: route.protocol, stream: route.stream };
    try {
      const result = await testReply(db, draft);
      attempts.push({ ...attempt, code: "ok" });
      return { attempts, draft, result };
    } catch (error) {
      if (!(error instanceof ModelProviderError)) throw error;
      attempts.push({ ...attempt, code: error.code, http_status: error.status, detail: testFailure(error), trace_id: error.traceId });
      if (stopProbe(error) || error.code === "provider_reasoning" || (choice !== "auto" && error.code === "invalid_reply")) {
        return { attempts, error };
      }
    }
  }
  return { attempts };
}

export function registerAgentModelSettings(app: FastifyInstance, db: DatabaseSync) {
  const admin = { preHandler: rolePreHandler("admin") };
  app.get(route, admin, (_request, reply) => reply.header("Cache-Control", "no-store").send(agentModelStatus(db)));
  app.get(route + "/usage", admin, (_request, reply) => reply.header("Cache-Control", "no-store").send(tokenUsage(db)));

  for (const action of ["models", "test", "save", "priority"] as const) {
    app.route<{ Body: Record<string, unknown> }>({
      ...admin,
      method: action === "save" || action === "priority" ? "PUT" : "POST",
      url: action === "save" ? route : route + "/" + action,
      bodyLimit: 8192,
      async handler(request, reply) {
        reply.header("Cache-Control", "no-store");
        const body = request.body ?? {};
        try {
          requireProtectedOrigin(request);
          if (action === "priority") {
            const { priority, priority_revision } = body;
            if (!Array.isArray(priority) || priority.length !== MODEL_SLOTS.length ||
                !MODEL_SLOTS.every(slot => priority.includes(slot)) ||
                typeof priority_revision !== "number" || !Number.isSafeInteger(priority_revision) || priority_revision < 0) {
              return reply.code(422).send({ detail: "请提交完整的渠道顺序和优先级版本" });
            }
            const changed = db.prepare(`UPDATE agent_model_priority SET priority=?, revision=revision+1
              WHERE id=1 AND revision=?`).run(JSON.stringify(priority), priority_revision);
            if (!changed.changes) return reply.code(409).send({ detail: "优先级已更新，请刷新后重新调整" });
            return modelPriority(db);
          }
          const slot = MODEL_SLOTS.find(value => value === (body.slot === undefined ? 0 : body.slot));
          if (slot === undefined) return reply.code(422).send({ detail: "请选择主渠道、备用 1 或备用 2" });
          const revision = storedModelRow(db, slot)?.revision ?? 0;
          if (action !== "models" && body.revision !== revision) {
            return reply.code(409).send({ detail: "该渠道已更新，请重新加载后测试" });
          }
          if (action === "save" && body.disable === true) {
            if (slot === 0) return reply.code(422).send({ detail: "只能移除备用渠道" });
            const changed = db.prepare(`UPDATE agent_model_settings
              SET base_url='',encrypted_key='',model='',protocol='chat',stream=0,revision=revision+1,updated_at=?
              WHERE id=? AND revision=? AND encrypted_key<>''`)
              .run(new Date().toISOString(), slot + 1, revision);
            if (!changed.changes) return reply.code(409).send({ detail: "该渠道已更新，请重新加载" });
            return agentModelStatus(db);
          }
          const choice = body.protocol === undefined ? "chat" : body.protocol;
          const protocol = choice === "auto" ? "auto" : MODEL_PROTOCOLS.find(value => value === choice);
          if (!protocol) return reply.code(422).send({ detail: "请选择有效的接口协议" });
          const credentials = draftCredentials(db, slot, body);
          const urls = candidateUrls(credentials.baseUrl, !!field(body.api_key));
          if (action === "models") {
            return await readCatalog(urls, credentials.apiKey, protocol);
          }
          const model = field(body.model);
          if (!isChatModel(model, credentials.apiKey)) {
            return reply.code(422).send({ detail: "请选择有效的对话模型" });
          }
          const params = { ...credentials, model, timeoutMs: 20_000, managed: true };
          const user = request.auth!.id;
          const stream = body.stream;
          if (stream !== undefined && (typeof stream !== "boolean" || (stream && protocol !== "responses"))) {
            return reply.code(422).send({ detail: "仅 Responses 支持流式配置" });
          }
          if (action === "test") {
            const paths = body.protocol === undefined ? [credentials.baseUrl] : urls;
            const { draft, result, attempts, error } = await probeModel(db, params, paths, protocol, stream);
            if (!draft) {
              const last = attempts.at(-1);
              const detail = last?.detail ?? "探测超时，请稍后再试";
              const status = error?.code === "invalid_reply" || error?.code === "provider_reasoning" ||
                error?.code === "invalid_provider_url" ? 422 : 502;
              return reply.code(status).send({ code: protocol === "auto" ? "protocol_failed" : last?.code, detail, attempts });
            }
            const expires = Date.now() + proofLifetime;
            const signature = signedDraft(user, slot, revision, draft, expires);
            return { ...result, base_url: draft.baseUrl, protocol: draft.protocol, stream: draft.stream, attempts,
              test_id: `${expires}.${signature.toString("hex")}` };
          }
          if (protocol === "auto") return reply.code(422).send({ detail: "请先探测协议" });
          const draft = { ...params, protocol, stream: stream === true };
          const proof = /^(\d{13})\.([a-f0-9]{64})$/.exec(field(body.test_id));
          const expires = Number(proof?.[1]);
          if (!proof || expires <= Date.now() ||
              !timingSafeEqual(Buffer.from(proof[2], "hex"), signedDraft(user, slot, revision, draft, expires))) {
            return reply.code(409).send({ detail: "请先测试当前 URL、Key 和模型，再保存启用" });
          }
          const changed = db.prepare(`INSERT INTO agent_model_settings(id,base_url,encrypted_key,model,protocol,stream,revision,updated_at)
            VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET base_url=excluded.base_url,encrypted_key=excluded.encrypted_key,
            model=excluded.model,protocol=excluded.protocol,stream=excluded.stream,revision=excluded.revision,updated_at=excluded.updated_at
            WHERE agent_model_settings.revision=?`)
            .run(slot + 1, draft.baseUrl, encryptKey(draft.apiKey), model, protocol, Number(draft.stream), revision + 1, new Date().toISOString(), revision);
          if (!changed.changes) return reply.code(409).send({ detail: "生效配置已更新，请重新测试" });
          return agentModelStatus(db);
        } catch (error) {
          if (!(error instanceof ModelProviderError)) throw error;
          const status = error.code === "insecure_origin" ? 400 : error.code === "settings_secret" ? 503 :
            error.code.startsWith("invalid_") || error.code === "provider_reasoning" ? 422 : 502;
          const detail = action === "test" ? testFailure(error) : error.message;
          return reply.code(status).send({ code: error.code, detail, trace_id: error.traceId });
        }
      },
    });
  }
}
