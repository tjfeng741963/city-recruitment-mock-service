import Fastify, { LogController, type FastifyInstance, type FastifyError, type FastifyServerOptions } from "fastify";
import fastifyStatic from "@fastify/static";
import { createServer } from "node:http";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { EnterpriseDirectory } from "./enterprise.js";
import { enterpriseContext, usePlatformModels, type EnterpriseContext } from "./enterprise-context.js";
import { registerEnterpriseRoutes, protectBusinessRoutes } from "./enterprise.routes.js";
import { config } from "./config.js";
import { openDatabase } from "./db/connection.js";
import { migrateDatabase } from "./db/migrate.js";
import { seedDatabase } from "./db/seed.js";
import { AuthService } from "./auth/auth.service.js";
import { registerAuthRoutes } from "./auth/auth.routes.js";
import { AUTH_INVALID, AUTH_MISSING } from "./auth/rbac.js";
import { collectValidationErrors, matchContract } from "./shared/request-contracts.js";
import { registerCoreRoutes } from "./modules/core/core.routes.js";
import { registerPositionFactoryRoutes } from "./modules/core/position-factory.routes.js";
import { registerGenericRoutes } from "./modules/generic/generic.routes.js";
import { registerResourceRoutes } from "./modules/resources/resource.routes.js";
import { registerFileRoutes } from "./modules/files/file.routes.js";
import { registerRecruitmentHomeRoutes } from "./modules/agent/recruitment-home.routes.js";
import { registerAgentRoutes } from "./modules/agent/agent.routes.js";
import { registerRecontactRoutes } from "./modules/recontact/recontact.routes.js";
import { registerOldCustomerRoutes } from "./modules/agent/old-customers.js";
import { registerQueueRoutes } from "./modules/agent/queue.routes.js";
import { registerAiControlRoutes } from "./modules/agent/ai-control.routes.js";
import { registerCloudAgentAssignment } from "./modules/agent/cloud-agent-assignment.js";
import { registerRelationRoutes } from "./modules/relations/relations.routes.js";
import { registerPermissionRoutes } from "./modules/permissions/permission.routes.js";
import { registerDeviceBridgeRoutes } from "./modules/messaging/device-bridge.routes.js";
import { registerStreamRoutes } from "./modules/agent/stream.routes.js";
import { registerProfileRoutes } from "./modules/agent/profile.routes.js";
import { registerJobRoutes } from "./modules/agent/profile.routes.js";
import { registerKbV3Routes } from "./modules/agent/kb-v3.routes.js";
import { registerKbPublishRoutes } from "./modules/agent/kb-publish.routes.js";
import { registerUnknownQuestionRoutes } from "./modules/agent/unknown-questions.routes.js";
import { registerPositionScriptRoutes } from "./modules/agent/position-scripts.routes.js";
import { registerLocationCardRoutes } from "./modules/agent/location-card.routes.js";
import { registerPositionMapRoutes } from "./modules/core/position-map.routes.js";
import { registerAgentPersonaRoutes } from "./modules/agent/agent-persona.routes.js";
import { registerAgentChatRoutes } from "./modules/agent/agent-chat.routes.js";
import { registerAgentModelSettings } from "./modules/agent/agent-model-settings.js";
import { registerReplyProviderRoutes } from "./modules/dify/dify-reply.js";
import { registerApiDebugRoutes } from "./modules/agent/api-debug.routes.js";
import { registerAgentFlowRoutes } from "./modules/agent/agent-flow.routes.js";
import { EventBus, createStreamNotifier } from "./modules/messaging/stream-events.js";

declare module "fastify" {
  interface FastifyInstance { db: DatabaseSync; events: EventBus }
  interface FastifyRequest { authToken: string }
}

/**
 * Endpoints the target serves without authentication.
 * Verified 2026-10-21 against http://47.107.245.246:8080 — these returned 200
 * with real payloads while every other contract returned 403.
 */
const DEVICE_TOKEN_ROUTES = new Set(["heartbeat", "claim", "receipts", "inbound", "outbound"].map(action => `POST /api/v1/bridge/devices/:code/${action}`)
  .concat([
    "GET /api/v1/bridge/devices/:code/config",
    "POST /api/v1/bridge/devices/:code/reply-mode",
    "POST /api/v1/bridge/devices/:code/recipient-binding",
    "POST /api/v1/bridge/devices/:code/recontact-check",
    "POST /api/v1/bridge/devices/:code/reply-queue/sync",
    "POST /api/v1/bridge/devices/:code/appointment-check",
    "POST /api/v1/bridge/devices/:code/cloud-assignment",
    // 登录二维码：设备用自己的桥接令牌上传/清除，路由内 authenticate() 校验，
    // 不走用户 JWT（客户端没有登录态）。网页读取走用户鉴权的 /api/v1/agent/... 那侧。
    "POST /api/v1/bridge/devices/:code/login-qr",
    "DELETE /api/v1/bridge/devices/:code/login-qr",
    "POST /api/v1/bridge/devices/:code/groups",
    "POST /api/v1/bridge/devices/:code/old-customers",
    // 媒体下载由设备 token 或 X-Profile-Token 鉴权（路由内校验），
    // 因此这里的 Bearer 不能当用户 JWT 解析，否则设备 token 会被判 401。
    "GET /api/v1/agent/media/:name",
    // 位置卡上报：客户端用设备令牌传剪贴板字节，路由内自校验（迁移 061）。
    "POST /api/v1/agent/location-card",
    "POST /api/v1/agent/location-favorites/sync",
    "GET /api/v1/agent/flow",
    "GET /api/v1/agent/state",
    "POST /api/v1/agent/state",
    "POST /api/v1/agent/config-sync",
    // 开场清单与回执也是设备调的：设备令牌在路由内校验（与媒体下载同一套）。
    "GET /api/v1/agent/opening",
    // 开场「每个用户一次」的权威状态，客户端每次首次接触前问一次。
    "GET /api/v1/agent/opening/state",
    "POST /api/v1/agent/opening/log",
    // Agent 对话：客户端（设备令牌）与调试台（管理员 JWT）都要能调。
    // 路由内校验「管理员或设备令牌二选一」。
    "POST /api/v1/agent/chat",
    "POST /api/v1/agent/faq-media/validate",
    "POST /api/v1/agent/execution-traces/:trace_id/delivery",
    "GET /api/v1/agent/execution-traces/:trace_id/appointment-delivery",
    "POST /api/v1/agent/execution-traces",
    // 登录验证码：设备轮询取走前端提交的短信码（路由内校验设备令牌或管理员）。
    "GET /api/v1/agent/devices/:code/verify-code",
  ]));
const PUBLIC_ROUTES = new Set([
  "POST /api/v1/auth/login",
  "GET /api/v1/agent/reminder-config",
  "GET /api/v1/agent/followup-config",
  "GET /api/v1/agent/report/account-summary",
  // 设备自注册：客户端首次启动没有 JWT，凭共享密钥换 token（方案 A）。
  // 路由自己校验 X-Register-Key，未配置 REA_REGISTER_KEY 时返回 503。
  "POST /api/v1/bridge/devices/:code/register",
  // 8090 服务间按城市查岗位（X-Profile-Token 自校验）。
  "GET /api/v1/agent/jobs",
  // 8090 服务间取城市清单，用于识别客户说的地名（X-Profile-Token 自校验）。
  "GET /api/v1/agent/cities",
  ...DEVICE_TOKEN_ROUTES,
  "GET /api/v1/channels/wecom-kf/callback",
  "POST /api/v1/channels/wecom-kf/callback",
  // Device-called endpoints: device_code is a required query parameter, not a
  // secret. The target answers 422 when it is absent and 404 for an unknown
  // conversation even when the value is fake, with or without a bearer token.
  "PUT /api/v1/agent/conversations/:id/restart",
  "PUT /api/v1/agent/conversations/:id/reset-disqualified",
  // 候选人档案：8090 服务间调用没有用户 JWT，改为路由内校验 X-Profile-Token
  // （与 REA_PROFILE_TOKEN 常数时间比较）；带合法 Bearer 时仍按用户 token 放行。
  "POST /api/v1/agent/profile",
  "GET /api/v1/agent/profile",
  // 8090 的知识库未命中记账：同样用 X-Profile-Token 鉴权（路由内校验）
  "POST /api/v1/agent/unknown-questions",
  // EventSource cannot set headers: the JWT is a query parameter and the route
  // authenticates itself (401/403 instead of the header preHandler's 403).
  "GET /api/v1/agent/stream",
]);

interface RoutePattern { method: string; regex: RegExp }

/** Convert a Fastify route pattern ("/api/v1/cities/:id") into a path matcher. */
function toRegex(routeUrl: string): RegExp {
  const body = routeUrl
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, "[^/]+");
  return new RegExp(`^${body}/?$`);
}

/**
 * 查询串里的凭据不能进日志：SSE 用 ?token= 传 JWT，调试台可能带 api_key。
 * 只保留参数名，值统一替换成 ***。
 */
export function redactUrl(url: string): string {
  return url.replace(/([?&](?:token|access_token|api_key|key)=)[^&]*/gi, "$1***");
}

/**
 * 请求日志只留高信号的两类：服务端错误（>=500）和慢请求（>=2s）。
 * 4xx 是正常业务（未登录 403、校验 422、设备组的 409），设备心跳每 15 秒
 * 一次、扫描每 20 秒一次，全记会把有用信息淹掉，也会让 30MB 的轮转翻得飞快。
 */
export function shouldLogRequest(statusCode: number, elapsedMs: number): boolean {
  return statusCode >= 500 || elapsedMs >= 2000;
}

export function buildServer(options: { logger?: FastifyServerOptions["logger"] } = {}): FastifyInstance {
  return createApplication(options);
}

function createApplication(options: { logger?: FastifyServerOptions["logger"] }, company?: EnterpriseContext): FastifyInstance {
  const app = Fastify({
    logger: options.logger ?? false,
    // 关掉逐条请求日志，改由 onResponse 只记录 5xx 与慢请求。
    logController: new LogController({ disableRequestLogging: true }),
  });
  const db = openDatabase(company
    ? path.join(company.root, "business.sqlite")
    : process.env.REA_DATABASE_PATH ?? config.databasePath);
  migrateDatabase(db);
  if (company) usePlatformModels(db, company.platform);
  else seedDatabase(db);
  const directory = company ? undefined : new EnterpriseDirectory(db, context => createApplication(options, context));
  // 回填必须在种子之后：迁移在种子前跑，那时 cities/factories 还是空的。
  // 幂等（NOT EXISTS），每次启动重跑不会产生重复行。
  // This deployment uses one app process per SQLite database. Keep bridge command
  // leases intact; retrying a recovered delivery reuses its durable command id.
  db.prepare("UPDATE message_deliveries SET status='failed',last_error='Application restarted before delivery was finalized' WHERE status='sending'").run();
  const auth = new AuthService(db, config.jwtSecret, company);
  // One bus per app instance so tests that build several servers stay isolated.
  const events = new EventBus();
  const notifier = createStreamNotifier(db, events);
  app.decorate("db", db);
  app.decorate("events", events);
  app.decorateRequest("authToken", "");

  if (directory) {
    app.addHook("onRequest", async (request, reply) => {
      const route = request.routeOptions.url;
      if (!route?.startsWith("/api/") || route === "/api/v1/auth/login") return;
      const bearer = request.headers.authorization?.match(/^Bearer (.+)$/)?.[1]?.trim();
      const stream = route === "/api/v1/agent/stream" && (request.query as { token?: string }).token;
      const token = typeof stream === "string" ? stream.trim() : bearer;
      if (route.startsWith("/api/v1/bridge/devices/") && (route.endsWith("/register") || route.endsWith("/pair"))) {
        const code = (request.params as {code:string}).code;
        if (db.prepare("SELECT 1 FROM enterprise_account WHERE device_code=?").get(code)) {
          return reply.code(409).send({detail:"账号已分配给企业"});
        }
      }
      if (!token) return;
      const space = await directory.route(request, token);
      if (!space) return;
      reply.hijack();
      enterpriseContext.run(space.context, () => space.app.routing(request.raw, reply.raw));
    });
    app.addHook("preClose", () => directory.close());
  } else if (company) {
    protectBusinessRoutes(app, company, DEVICE_TOKEN_ROUTES);
  }

  // Collect every registered API route so the not-found handler can tell a
  // wrong method (405) apart from an unknown path (404), as the target does.
  // 同一份收集结果也给接口调试台用：新增路由不用改前端，页面自动多一行。
  const routePatterns: RoutePattern[] = [];
  const routeCatalog: Array<{ method: string; url: string }> = [];
  app.addHook("onRoute", (route) => {
    if (!route.url.startsWith("/api/")) return;
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      routePatterns.push({ method, regex: toRegex(route.url) });
      if (method !== "HEAD" && method !== "OPTIONS") {
        routeCatalog.push({ method, url: route.url });
      }
    }
  });

  // Fastify validates route schemas with Ajv and reports 400. The target reports
  // 422 with Pydantic's {type, loc, msg} list, so remap validation failures here.
  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error.validation) return reply.code(422).send({ detail: pydanticErrors(error) });
    const statusCode = error.statusCode ?? 500;
    // 500 曾经完全无痕：容器日志只有 4 行启动信息。这里把堆栈落到 stderr，
    // 4xx 是正常业务（未登录/校验失败），不记。
    if (statusCode >= 500) {
      request.log.error({ err: error, url: redactUrl(request.url) }, "request failed");
    }
    return reply.code(statusCode).send({ detail: company && statusCode >= 500 ? "企业服务暂时不可用" : error.message });
  });

  // 2026-12-15：单连接 SQLite 的事务泄漏会把服务端写死——01:10 起
  // 「cannot start a transaction within a transaction」一直持续到 09:05，队列同步
  // 全部超时。这里加两道自愈：请求进来时若还开着事务先回滚；请求结束时若
  // handler 没关事务，记下是哪个 URL 漏的再回滚。
  const txState = db as unknown as { isTransaction?: boolean };
  app.addHook("onRequest", (request, _reply, done) => {
    if (txState.isTransaction) {
      request.log.error(
        { url: redactUrl(request.url), method: request.method },
        "stale transaction leaked by an earlier request; rolled back",
      );
      try { db.exec("ROLLBACK"); } catch { /* 已经结束 */ }
    }
    done();
  });

  // 只记录 5xx 与慢请求；4xx 与正常 200 不落日志，避免把 30MB 的轮转挤爆。
  app.addHook("onResponse", (request, reply, done) => {
    if (txState.isTransaction) {
      request.log.error(
        { url: redactUrl(request.url), method: request.method },
        "handler left a transaction open; rolled back",
      );
      try { db.exec("ROLLBACK"); } catch { /* 已经结束 */ }
    }
    const elapsed = reply.elapsedTime;
    if (shouldLogRequest(reply.statusCode, elapsed)) {
      request.log.warn(
        {
          method: request.method,
          url: redactUrl(request.url),
          status: reply.statusCode,
          ms: Math.round(elapsed),
        },
        "request slow or failed",
      );
    }
    done();
  });

  app.register(fastifyStatic, { root: config.frontendDir(), wildcard: false });
  // 上传文件访问：/uploads/<文件>。与前端静态目录分开（前端在 frontendDir），
  // 因为上传目录在可写卷上（线上 /data/uploads），且需要跨重启保留。
  // @fastify/static 要求 root 必须已存在，否则启动即抛错，所以先建目录。
  mkdirSync(config.uploadsDir(), { recursive: true });
  app.register(fastifyStatic, {
    root: config.uploadsDir(),
    prefix: "/uploads/",
    decorateReply: false,
    setHeaders(response) {
      // Uploaded documents must never execute with the settings page's origin.
      response.setHeader("Content-Security-Policy", "sandbox");
      response.setHeader("X-Content-Type-Options", "nosniff");
    },
  });
  // 开发调试站：独立页面（自己的布局与路由），不挂在后台 Vue 里。
  // 直接读文件返回，不走 SPA fallback——它和后台是两套前端。
  app.get("/dev", async (_request, reply) => {
    const file = path.join(config.frontendDir(), "dev.html");
    return reply.type("text/html; charset=utf-8").send(readFileSync(file));
  });
  app.get<{ Querystring: { device_code?: string; position_id?: string } }>("/dify-connection", async (request, reply) => {
    const query = new URLSearchParams({ test_engine: "dify" });
    for (const field of ["device_code", "position_id"] as const) {
      const value = request.query[field];
      if (typeof value === "string" && value) query.set(field, value);
    }
    return reply.redirect("/recruitment-flow?" + query.toString());
  });

  registerAuthRoutes(app, auth, directory ? (name, password) => directory.login(name, password, auth) : undefined);
  registerEnterpriseRoutes(app, db, directory, company);
  registerCoreRoutes(app, db);
  // knowledge 的旧契约先由兼容层接管（读写 kb_faq，AI 实际回复用的表），
  // 这样 registerResourceRoutes 里的 knowledge 会跳过，不会重复注册。
  // 关掉兼容层（REA_KB_COMPAT=off）就回落到旧表 knowledge_items。
  registerResourceRoutes(app, db);
  registerFileRoutes(app, db);
  const { clearLoginVerification } = registerAgentRoutes(app, db, notifier);
  registerRecontactRoutes(app, db);
  const bridgeStore = registerDeviceBridgeRoutes(app, db, notifier, clearLoginVerification);
  registerOldCustomerRoutes(app, db, bridgeStore);
  registerQueueRoutes(app, db);
  registerRecruitmentHomeRoutes(app, db);
  registerAiControlRoutes(app, db);
  registerCloudAgentAssignment(app, db, bridgeStore);
  // 掉线清扫（契约：掉线提醒）：每 30s 把 60s 无心跳的“在线”设备翻成 offline，
  // 扫到几台推几台（reason='heartbeat_timeout'）。推送节流在 notifier 里做，
  // 重复扫描 rowcount=0 时 sweepStale 返回空列表，天然不重推。
  const sweepTimer = setInterval(() => {
    for (const code of bridgeStore.sweepStale()) notifier.deviceUpdated(code, "offline", "heartbeat_timeout");
  }, 30_000);
  sweepTimer.unref();
  app.addHook("onClose", () => clearInterval(sweepTimer));
  registerStreamRoutes(app, db, events, auth);
  registerProfileRoutes(app, db);
  registerJobRoutes(app, db);
  // 知识库 v3 配置接口：品类 / 位置树 / 招工方 / 场景问答 / 模板包
  registerKbV3Routes(app, db);
  registerKbPublishRoutes(app, db);
  // 未知问题「转知识库」：拿运营填的答案去 8090 建 script 话术，带上分类/岗位。
  // 列表与删除仍由 registerResourceRoutes 提供，这里只补记账、已处理与转知识库三条。
  registerUnknownQuestionRoutes(app, db);
  // 岗位话术 + 媒体资源库（迁移 030/031）：后台配置 + 设备端媒体下载
  registerPositionScriptRoutes(app, db);
  // 企微原生位置卡（迁移 061）：客户端上报剪贴板字节，后台按面试点绑定
  registerLocationCardRoutes(app, db);
  registerPositionMapRoutes(app, db);
  // 岗位人设 + 开场条目（迁移 038）：一个岗位一份人设、一组有序开场
  registerAgentPersonaRoutes(app, db);
  // Agent 会话 + 调试台：开场清单、开场回执、一轮对话（人设 + 事实 + 历史）
  registerAgentChatRoutes(app, db);
  if (!company) registerAgentModelSettings(app, db);
  registerReplyProviderRoutes(app, db);
  // 接口调试台的后端：把 onRoute 收集到的真实路由原样吐出来
  registerAgentFlowRoutes(app, db);
  if (!company) registerApiDebugRoutes(app, routeCatalog);
  registerPositionFactoryRoutes(app, db);
  registerRelationRoutes(app, db);
  registerPermissionRoutes(app);
  registerGenericRoutes(app);

  // preHandler runs only after routing and schema validation, matching the
  // target's order: unknown paths fall through to 404, wrong methods to 405,
  // malformed bodies to 422, and only then does authentication answer 403/401.
  // Match against registered route patterns because the public list carries
  // ":id" placeholders ("PUT /api/v1/agent/conversations/:id/restart").
  const publicPatterns = new Set<string>();
  for (const entry of PUBLIC_ROUTES) {
    const [method, routeUrl] = entry.split(" ");
    publicPatterns.add(`${method} ${toRegex(routeUrl).source}`);
  }
  const isPublic = (method: string, pathname: string) =>
    [...publicPatterns].some((entry) => {
      const [entryMethod, source] = entry.split(" ");
      return entryMethod === method && new RegExp(source).test(pathname);
    });

  app.addHook("preHandler", async (request, reply) => {
    const pathname = request.url.split("?")[0];
    if (!pathname.startsWith("/api/")) return;
    const isMultipart = (request.headers["content-type"] ?? "").includes("multipart/form-data");
    const contract = matchContract(request.method, pathname);

    // Public routes still validate their body — the target answers 422 to an
    // anonymous POST /auth/login with `{}`, before any credential check.
    if (isPublic(request.method, pathname)) {
      if (contract) {
        const issues = collectValidationErrors(contract, request.body, request.query, isMultipart);
        if (issues.length) return reply.code(422).send({ detail: issues });
      }
    // These four routes authenticate their own per-device tokens, never user JWTs.
    if (DEVICE_TOKEN_ROUTES.has(`${request.method} ${request.routeOptions.url}`)) {
      // 设备令牌不是用户 JWT，不能在这里 401 掉——路由内自校验。
      // 但管理员 JWT（调试台）也要解析出来给路由用：解析失败不拦。
      const deviceOptional = request.headers.authorization;
      if (deviceOptional?.startsWith("Bearer ")) {
        try {
          request.auth = auth.me(deviceOptional.slice("Bearer ".length));
          request.authToken = deviceOptional.slice("Bearer ".length);
        } catch {
          // 设备令牌或匿名：request.auth 留空，由路由内 isValidDeviceToken 校验
        }
      }
      return;
    }
      // Device endpoints are callable anonymously, but a supplied bearer token
      // still identifies the operator and must participate in scope checks.
      // Keep the login endpoint credential-agnostic.
      const optionalHeader = request.headers.authorization;
      if (optionalHeader?.startsWith("Bearer ") && pathname !== "/api/v1/auth/login") {
        try {
          request.auth = auth.me(optionalHeader.slice("Bearer ".length));
          request.authToken = optionalHeader.slice("Bearer ".length);
        } catch {
          return reply.code(401).send(AUTH_INVALID);
        }
      }
      return;
    }

    const header = request.headers.authorization;
    if (!header?.startsWith("Bearer ")) return reply.code(403).send(AUTH_MISSING);
    try { request.auth = auth.me(header.slice("Bearer ".length)); }
    catch { return reply.code(401).send(AUTH_INVALID); }
    request.authToken = header.slice("Bearer ".length);

    // Authenticated routes validate after auth, matching the target's order.
    if (contract) {
      const issues = collectValidationErrors(contract, request.body, request.query, isMultipart);
      if (issues.length) return reply.code(422).send({ detail: issues });
    }
  });

  app.setNotFoundHandler((request, reply) => {
    const pathname = request.url.split("?")[0];
    if (pathname.startsWith("/api/")) {
      const pathExists = routePatterns.some((r) => r.regex.test(pathname));
      return pathExists
        ? reply.code(405).send({ detail: "Method Not Allowed" })
        : reply.code(404).send({ detail: "Not Found" });
    }
    return reply.sendFile("index.html");
  });

  // End open SSE responses before the HTTP server stops, otherwise shutdown
  // waits for every EventSource tab to hang up on its own. This must be
  // `preClose`: Fastify's own onClose hook calls server.close() (which waits
  // for live sockets) before user onClose hooks registered here would run.
  app.addHook("preClose", () => { events.closeAll(); });
  const agentSettingsPort = Number(process.env.REA_AGENT_SETTINGS_PORT ?? 0);
  if (!company && agentSettingsPort > 0) {
    // Compose only publishes this listener to the production host's loopback.
    const settingsServer = createServer((request, response) => app.routing(request, response));
    app.addHook("onListen", () => {
      settingsServer.on("error", error => console.error("Agent settings listener:", error.message));
      settingsServer.listen(agentSettingsPort, config.host);
    });
    app.addHook("onClose", () => {
      if (!settingsServer.listening) return;
      return new Promise<void>((resolve, reject) => {
        settingsServer.close(error => error ? reject(error) : resolve());
        settingsServer.closeAllConnections();
      });
    });
  }
  app.addHook("onClose", () => db.close());
  return app;
}

/** Pydantic's `loc` prefix per request part; Fastify calls them differently. */
const LOC_PREFIX: Record<string, string> = { querystring: "query", params: "path", body: "body" };

/** Map Ajv validation failures onto Pydantic's error list shape. */
function pydanticErrors(error: FastifyError) {
  const prefix = LOC_PREFIX[error.validationContext ?? "body"] ?? "body";
  return (error.validation ?? []).map((item) => {
    const loc = [prefix, ...item.instancePath.split("/").filter(Boolean)];
    if (item.keyword === "required") {
      const missing = item.params.missingProperty as string;
      return { type: "missing", loc: [...loc, missing], msg: "Field required", input: null };
    }
    if (item.keyword === "type") {
      const expected = item.params.type as string;
      return { type: `${expected}_type`, loc, msg: `Input should be a valid ${expected}` };
    }
    return { type: item.keyword, loc, msg: item.message ?? "Invalid value" };
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // 只有真正起服务时才开日志：131 个测试文件会反复 buildServer()，
  // 测试里开 pino 会把输出淹没，也会拖慢用例。
  const app = buildServer({
    logger: {
      level: process.env.REA_LOG_LEVEL ?? "info",
      // 万一以后打开逐条请求日志，也不能把 Bearer / Cookie 打出去。
      redact: {
        paths: ["req.headers.authorization", "req.headers.cookie", "*.token"],
        censor: "***",
      },
    },
  });
  app.listen({ host: config.host, port: config.port }).then(() => {
    app.log.info(
      {
        port: config.port,
        host: config.host,
        frontendDir: config.frontendDir(),
        channel: process.env.REA_MESSAGE_CHANNEL_PROVIDER ?? "mock",
      },
      "local site listening",
    );
  });
}
