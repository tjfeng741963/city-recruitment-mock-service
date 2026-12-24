import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import type { EnterpriseContext } from "./enterprise-context.js";
import { accountExpired, deviceBindings, today, type EnterpriseDirectory } from "./enterprise.js";
import { rolePreHandler } from "./auth/rbac.js";
import { registerTalentPool } from "./modules/agent/talent-pool.routes.js";
import { registerMarket } from "./template-market.js";

type Input = Record<string, unknown>;
const admin = { preHandler: rolePreHandler("admin") };

// An enterprise administrator is local to one application instance. Only business
// operations are exposed here. Platform maintenance and provider credentials stay upstream.
const businessRoutes = new Set([
  "import-export",
  "position-map",
  "auth",
  "agent",
  "agent-flow",
  "agent-opening",
  "agent-persona",
  "cities",
  "city-links",
  "employers",
  "factories",
  "holiday-schedules",
  "kb-faqs",
  "kb-templates",
  "knowledge",
  "location-cards",
  "locations",
  "media",
  "recontact",
  "recruiter-featured",
  "recruiters",
  "service-positions",
  "templates",
  "unknown-questions",
  "verticals",
  "admin",
]);
const privateFields = new Set([
  "windows_runtime",
  "server_version",
  "client_ip",
  "ip",
  "host",
  "hostname",
  "client_commit",
  "server_commit",
  "cloud_assignment",
  "machine_code",
  "client_version",
  "token_hash",
  "base_url",
  "api_key",
  "dify_url",
  "dify_key",
  "model",
  "usage",
  "usage_json",
  "model_channels_json",
  "llm",
  "api_base",
  "api_url",
  "agent_base_url",
  "client_connected",
  "agent_url",
  "access_key",
  "key_configured",
  "model_name",
  "provider_url",
  "total_tokens",
  "prompt_tokens",
  "completion_tokens",
  "model_channels",
  "raw",
  "encrypted_key",
  "device_token",
  "storage_path",
  "config_sync",
]);

function customerResponse(_key: string, value: unknown) {
  if (privateFields.has(_key)) return undefined;
  if (
    ["error", "error_message", "delivery_detail", "last_error", "detail"].includes(_key) &&
    typeof value === "string" &&
    /https?:\/\/|Windows|云电脑|模型|密钥|token|sk-|余额|API Key|provider|localhost|(?:\d+\.){3}\d+/i.test(value)
  ) {
    return "服务暂时不可用，请联系管理员";
  }
  return value;
}

export function protectBusinessRoutes(
  app: FastifyInstance,
  company: EnterpriseContext,
  deviceRoutes: Set<string>,
) {
  app.addHook("onRequest", async (request, reply) => {
    const route = request.routeOptions.url ?? "";
    const device = deviceBindings.get(request.raw);
    if (device) {
      const params = request.params as { code?: string };
      if (!deviceRoutes.has(request.method + " " + route) || (params.code && params.code !== device.device_code)) {
        return reply.code(403).send({ detail: "账号不可用" });
      }
      if (params.code) params.code = device.account_code;
      return;
    }
    const area = route.split("/")[3];
    if (
      !businessRoutes.has(area) ||
      route.startsWith("/api/v1/agent/cloud") ||
      route === "/api/v1/unknown-questions/:id/convert" ||
      route === "/api/v1/agent/config-sync" ||
      route.endsWith("/reply-mode") ||
      route.endsWith("/workflow") ||
      route === "/api/v1/auth/login" ||
      (area === "admin" && route !== "/api/v1/admin/overview") ||
      (route === "/api/v1/agent/devices" && request.method !== "GET") ||
      (route === "/api/v1/agent/devices/:id" && request.method === "DELETE")
    ) {
      return reply.code(403).send({ detail: "仅平台可操作" });
    }
    const code = (request.params as { code?: string }).code;
    if (code && route.startsWith("/api/v1/agent/devices/")) {
      const binding = company.platform
        .prepare("SELECT 1 FROM enterprise_account WHERE enterprise_id=? AND account_code=?")
        .get(company.id, code);
      if (!binding) return reply.code(403).send({ detail: "账号不属于本企业" });
    }
  });
  app.addHook("preValidation", async (request, reply) => {
    const body = (request.body ?? {}) as Input;
    const query = request.query as Input;
    const device = deviceBindings.get(request.raw);
    if (device) {
      const binding = company.platform.prepare(`SELECT 1 FROM enterprise_account WHERE enterprise_id=? AND account_code=?
        AND device_code=? AND binding_version=? AND detached=0`)
        .get(company.id, device.account_code, device.device_code, device.binding_version);
      if (!binding) return reply.code(403).send({ detail: "设备绑定已变化" });
      if (device.binding_version > 0) {
        const route = request.routeOptions.url ?? "";
        const heartbeat = route.endsWith("/heartbeat");
        const login = route.endsWith("/login-qr") || route.endsWith("/verify-code") ||
          (route.endsWith("/claim") && query.only === "refresh_login_qr");
        const qrReceipt = route.endsWith("/receipts") && app.db.prepare(
          "SELECT 1 FROM bridge_commands WHERE device_code=? AND id=? AND kind='refresh_login_qr'"
        ).get(device.account_code, String(body.command_id ?? ""));
        const state = app.db.prepare("SELECT state,account_id,heartbeat_at FROM bridge_devices WHERE device_code=?")
          .get(device.account_code);
        const expected = device.expected_account || state?.account_id;
        const reported = typeof body.account_id === "string" ? body.account_id : "";
        if (heartbeat && ((body.state === "online" && !reported.trim()) || (expected && reported && reported !== expected))) {
          app.db.prepare("UPDATE bridge_devices SET state='offline',heartbeat_at=0 WHERE device_code=?").run(device.account_code);
          app.db.prepare("DELETE FROM windows_runtime_health WHERE device_code=?").run(device.account_code);
          app.db.prepare("UPDATE agent_devices SET data_json=json_set(data_json,'$.online',json('false')) WHERE data_json->>'device_code'=?")
            .run(device.account_code);
          const now = Date.now();
          app.db.prepare("UPDATE agent_account_controls SET paused=1,paused_at=coalesce(paused_at,?),updated_at=? WHERE device_code=?")
            .run(now, now, device.account_code);
          return reply.code(409).send({ detail: "请登录原企微账号" });
        }
        if (!heartbeat && !login && !qrReceipt && !route.endsWith("/config") &&
            (state?.state !== "online" || !state.account_id || state.account_id !== expected || Date.now() - Number(state.heartbeat_at) > 60000)) {
          return reply.code(403).send({ detail: "请先确认原企微账号已登录" });
        }
      }
      for (const target of [body, query]) {
        if (!target.device_code) continue;
        if (target.device_code !== device.device_code) return reply.code(403).send({ detail: "账号不匹配" });
        target.device_code = device.account_code;
      }
      return;
    }
    if (request.method !== "GET") {
      const code = (request.params as { code?: string }).code ?? body.device_code ?? query.device_code;
      if (typeof code === "string" && code) {
        const account = company.platform
          .prepare("SELECT expires_on,detached,binding_version FROM enterprise_account WHERE enterprise_id=? AND account_code=?")
          .get(company.id, code);
        if (account?.detached) return reply.code(409).send({ detail: "该账号已解绑，请联系管理员" });
        if (account?.binding_version && request.routeOptions.url?.endsWith("/ai-control") && body.paused === false &&
            !app.db.prepare("SELECT 1 FROM bridge_devices WHERE device_code=? AND state='online' AND heartbeat_at>=?").get(code, Date.now()-60000)) {
          return reply.code(409).send({ detail: "请先登录原企微账号" });
        }
        if (account && accountExpired(account.expires_on))
          return reply.code(403).send({ detail: "账号已到期，请联系管理员续费" });
      }
    }
    if (request.routeOptions.url === "/api/v1/agent/devices/:id" && request.method === "PUT") {
      const row = app.db
        .prepare("SELECT data_json->>'device_code' code FROM agent_devices WHERE id=?")
        .get(Number((request.params as { id: string }).id));
      if (
        row &&
        !company.platform
          .prepare("SELECT 1 FROM enterprise_account WHERE account_code=? AND enterprise_id=? AND (expires_on='' OR expires_on>=?)")
          .get(row.code, company.id, today())
      )
        return reply.code(403).send({ detail: "账号不可用，请联系管理员" });
      if (!row || ("device_code" in body && body.device_code !== row.code))
        return reply.code(403).send({ detail: "账号绑定无法更改" });
      const editable = new Set([
        "device_code",
        "device_name",
        "name",
        "recruiter_id",
        "expected_reply_provider",
        "position_id",
        "group_chat",
        "appointment_dispatch_enabled",
        "appointment_remark_template",
        "appointment_notice_template",
        "appointment_group_template",
        "merge_delay",
        "vertical_id",
      ]);
      for (const key of Object.keys(body)) if (!editable.has(key)) delete body[key];
    }
  });
  app.addHook("preSerialization", async (request, _reply, payload) => {
    if (!payload || typeof payload !== "object" || Buffer.isBuffer(payload)) return payload;
    const device = deviceBindings.get(request.raw);
    if (device) {
      return JSON.parse(
        JSON.stringify(payload, (key, value) =>
          key === "device_code" && value === device.account_code ? device.device_code : value,
        ),
      );
    }
    if (!request.auth) return payload;
    if (
      request.routeOptions.url === "/api/v1/agent/devices/:id" &&
      request.method === "PUT" &&
      "data_json" in payload
    ) {
      return { id: (payload as Input).id, success: true };
    }
    if (request.routeOptions.url === "/api/v1/agent/devices") {
      const data = payload as { items?: Input[] };
      const expiry = company.platform.prepare(
        "SELECT expires_on FROM enterprise_account WHERE enterprise_id=? AND account_code=?",
      );
      for (const item of data.items ?? []) {
        item.expires_on = expiry.get(company.id, String(item.device_code))?.expires_on;
        item.expired = accountExpired(item.expires_on);
        const paused = app.db
          .prepare("SELECT paused FROM agent_account_controls WHERE device_code=?")
          .get(String(item.device_code))?.paused;
        item.paused = Boolean(paused);
        item.reply_ready =
          !item.expired &&
          !item.paused &&
          Boolean(item.position_id) &&
          (item.windows_runtime as Input | undefined)?.reply_ready === true;
      }
    }
    return JSON.parse(JSON.stringify(payload, customerResponse));
  });
}

export function registerEnterpriseRoutes(
  app: FastifyInstance,
  db: DatabaseSync,
  directory?: EnterpriseDirectory,
  company?: EnterpriseContext,
) {
  registerMarket(app, db, company);
  registerTalentPool(app, db, directory);
  if (!directory) return;
  const base = "/api/v1/enterprises";
  app.get(base, admin, async () => ({ items: directory.list(), available: directory.available() }));
  app.post<{ Body: Input }>(base, admin, async (request) => directory.create(request.auth!.id, request.body ?? {}));
  app.put<{ Params: { id: string }; Body: Input }>(base + "/:id", admin, async (request) =>
    directory.update(request.auth!.id, Number(request.params.id), request.body ?? {}),
  );
  app.post<{ Params: { id: string }; Body: Input }>(base + "/:id/accounts", admin, async (request) =>
    directory.assign(request.auth!.id, Number(request.params.id), request.body ?? {}),
  );
  app.put<{ Params: { id: string; account: string }; Body: Input }>(
    base + "/:id/accounts/:account/handover",
    admin,
    async request => directory.handover(request.auth!.id, Number(request.params.id), request.params.account, request.body ?? {}),
  );
  app.put<{ Params: { id: string; code: string }; Body: { expires_on: string } }>(
    base + "/:id/accounts/:code",
    admin,
    async (request) => directory.renew(request.auth!.id, Number(request.params.id), request.params.code, request.body?.expires_on),
  );
}
