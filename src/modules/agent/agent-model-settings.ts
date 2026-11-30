import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { rolePreHandler } from "../../auth/rbac.js";
import { complete, parseJsonObject } from "./agent-llm.js";
import { ModelProviderError, modelBaseUrl, providerRequest } from "./agent-model-transport.js";
import { configSecret, encryptKey, environmentModel, resolveModelConfig, storedModelRow, type ModelConfig } from "./model-config.js";

const route = "/api/v1/settings/agent/model";
const proofLifetime = 5 * 60_000;

export function agentModelStatus(db: DatabaseSync) {
  const current = storedModelRow(db);
  const defaults = environmentModel();
  const httpsOrigin = settingsHttpsOrigin();
  return {
    base_url: current?.base_url ?? defaults.baseUrl,
    model: current?.model ?? defaults.model,
    source: current ? "settings" : "environment",
    key_configured: current ? true : Boolean(defaults.apiKey),
    revision: current?.revision ?? 0,
    updated_at: current?.updated_at ?? null,
    settings_https_url: httpsOrigin ? httpsOrigin + "/settings" : "",
  };
}

function field(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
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

function draftCredentials(db: DatabaseSync, body: Record<string, unknown>) {
  const suppliedUrl = field(body.base_url);
  if (!suppliedUrl || suppliedUrl.length > 512) throw new ModelProviderError("invalid_provider_url", "请填写有效的模型 API 地址");
  const baseUrl = modelBaseUrl(suppliedUrl);
  let apiKey = field(body.api_key);
  if (!apiKey) {
    const current = resolveModelConfig(db);
    let activeUrl: string | undefined;
    try { activeUrl = modelBaseUrl(current.baseUrl); } catch { /* a legacy URL is not reusable */ }
    if (activeUrl === baseUrl) apiKey = current.apiKey;
  }
  if (!apiKey || apiKey.length > 2048 || /[^\x21-\x7e]/.test(apiKey)) {
    throw new ModelProviderError("invalid_provider_key", "请填写该供应商的有效 API Key");
  }
  return { baseUrl, apiKey };
}

function signedDraft(user: number, revision: unknown, draft: ModelConfig, expires: number): Buffer {
  return createHmac("sha256", configSecret("test-proof"))
    .update(JSON.stringify([user, revision, draft.baseUrl, draft.apiKey, draft.model, expires])).digest();
}

export function registerAgentModelSettings(app: FastifyInstance, db: DatabaseSync) {
  const admin = { preHandler: rolePreHandler("admin") };
  app.get(route, admin, (_request, reply) => reply.header("Cache-Control", "no-store").send(agentModelStatus(db)));

  for (const action of ["models", "test", "save"] as const) {
    app.route<{ Body: Record<string, unknown> }>({
      ...admin,
      method: action === "save" ? "PUT" : "POST",
      url: action === "save" ? route : route + "/" + action,
      bodyLimit: 8192,
      async handler(request, reply) {
        reply.header("Cache-Control", "no-store");
        const body = request.body ?? {};
        try {
          requireProtectedOrigin(request);
          const credentials = draftCredentials(db, body);
          if (action === "models") {
            const catalog = await providerRequest(credentials.baseUrl, credentials.apiKey, "models", 12_000) as { data?: unknown };
            if (!Array.isArray(catalog?.data)) {
              throw new ModelProviderError("provider_no_catalog", "供应商未提供可读的模型列表，可手动填写模型 ID 后测试");
            }
            const ids = catalog.data.map(item => field(item?.id))
              .filter(id => id && id.length <= 200 && !id.includes(credentials.apiKey));
            return { models: Array.from(new Set(ids)).sort().slice(0, 1000) };
          }
          const revision = storedModelRow(db)?.revision ?? 0;
          if (body.revision !== revision) return reply.code(409).send({ detail: "生效配置已更新，请重新加载后测试" });
          const model = field(body.model);
          if (!model || model.length > 200 || /[\u0000-\u001f\u007f]/.test(model) ||
              model.includes(credentials.apiKey) || /(?:reasoner|thinking|glm-z1|(?:^|[\W_])(?:r1|qwq)(?:$|[\W_]))/i.test(model)) {
            return reply.code(422).send({ detail: "请选择有效的非思考对话模型" });
          }
          const draft = { ...credentials, model, timeoutMs: 20_000, managed: true };
          const user = request.auth!.id;
          if (action === "test") {
            const expires = Date.now() + proofLifetime;
            const signature = signedDraft(user, revision, draft, expires);
            const result = await complete([
              { role: "system", content: "Connectivity check. Respond only with a JSON object with a messages array containing one item with type text and nonempty content." },
              { role: "user", content: "Reply briefly with the requested JSON." },
            ], { temperature: 0.1, maxTokens: 160, config: draft });
            let output: unknown;
            try { output = parseJsonObject(result.content).messages; } catch { /* give a fixed error below */ }
            if (!Array.isArray(output) || !output.length || !output.every(item => item?.type === "text" && field(item?.content))) {
              return reply.code(422).send({ detail: "模型可连接，但没有返回 Agent 所需的 JSON 格式" });
            }
            return { test_id: `${expires}.${signature.toString("hex")}`, latency_ms: result.latency_ms };
          }
          const proof = /^(\d{13})\.([a-f0-9]{64})$/.exec(field(body.test_id));
          const expires = Number(proof?.[1]);
          if (!proof || expires <= Date.now() ||
              !timingSafeEqual(Buffer.from(proof[2], "hex"), signedDraft(user, revision, draft, expires))) {
            return reply.code(409).send({ detail: "请先测试当前 URL、Key 和模型，再保存启用" });
          }
          const changed = db.prepare(`INSERT INTO agent_model_settings(id,base_url,encrypted_key,model,revision,updated_at)
            VALUES(1,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET base_url=excluded.base_url,encrypted_key=excluded.encrypted_key,
            model=excluded.model,revision=excluded.revision,updated_at=excluded.updated_at WHERE agent_model_settings.revision=?`)
            .run(draft.baseUrl, encryptKey(draft.apiKey), model, revision + 1, new Date().toISOString(), revision);
          if (!changed.changes) return reply.code(409).send({ detail: "生效配置已更新，请重新测试" });
          return agentModelStatus(db);
        } catch (error) {
          if (!(error instanceof ModelProviderError)) throw error;
          const status = error.code === "insecure_origin" ? 400 : error.code === "settings_secret" ? 503 :
            error.code.startsWith("invalid_") || error.code === "provider_reasoning" ? 422 : 502;
          return reply.code(status).send({ code: error.code, detail: error.message });
        }
      },
    });
  }
}
