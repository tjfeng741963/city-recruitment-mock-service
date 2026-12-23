import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance, FastifyRequest } from "fastify";
import jwt from "jsonwebtoken";
import { withTransaction, writeAdminAudit } from "./auth/admin-users.js";
import { AuthService } from "./auth/auth.service.js";
import { hashPassword } from "./db/seed.js";
import { config } from "./config.js";
import { readReplyQueue } from "./modules/agent/client-reply-queue.js";
import { accountPaused } from "./modules/agent/reply-owner.js";
import { DeviceBridgeStore } from "./modules/messaging/device-bridge.js";
import { devicePositionId } from "./shared/device-factories.js";
import { difyDashboard } from "./modules/dify/dify-context.js";
import { enterpriseContext, type EnterpriseContext } from "./enterprise-context.js";

type Company = { id: number; name: string; slug: string; directory: string; active: number; can_publish_templates: number };
type Workspace = { app: FastifyInstance; context: EnterpriseContext; auth: AuthService };
type Account = { enterprise_id: number; device_code: string; account_code: string; expires_on: string };
export const deviceBindings = new WeakMap<FastifyRequest["raw"], Account>();

export const today = () => new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
export function accountExpired(value: unknown) {
  return typeof value !== "string" || (value !== "" && value < today());
}

function validDate(value: unknown): value is string {
  if (value === "") return true;
  return (
    typeof value === "string" &&
    /^\d{4}-\d\d-\d\d$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value &&
    value >= today()
  );
}
function requireInput(condition: unknown, detail: string, statusCode = 422): asserts condition {
  if (!condition) throw Object.assign(new Error(detail), { statusCode });
}
function field(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

const availableAccounts = `SELECT b.device_code,b.token_hash,d.id,d.device_name AS name FROM bridge_devices b JOIN agent_devices d
      ON json_extract(d.data_json,'$.device_code')=b.device_code
      WHERE b.account_id='' AND d.status='enabled'
        AND (SELECT count(*) FROM agent_devices WHERE data_json->>'device_code'=b.device_code)=1
        AND coalesce(json_array_length(d.data_json,'$.factory_ids'),0)=0
        AND coalesce(json_extract(d.data_json,'$.group_chat'),'')=''
        AND NOT EXISTS (SELECT 1 FROM device_scripts WHERE device_code=b.device_code)
        AND json_extract(d.data_json,'$.observe_only')=1
        AND coalesce(json_extract(d.data_json,'$.position_id'),0)=0
        AND coalesce(json_extract(d.data_json,'$.agent_position_id'),0)=0
        AND NOT EXISTS (SELECT 1 FROM agent_conversations WHERE device_code=b.device_code)
        AND NOT EXISTS (SELECT 1 FROM agent_messages WHERE device_code=b.device_code)
        AND NOT EXISTS (SELECT 1 FROM bridge_commands WHERE device_code=b.device_code AND (kind<>'refresh_login_qr' OR status IN ('queued','claimed')))
        AND NOT EXISTS (SELECT 1 FROM enterprise_account WHERE device_code=b.device_code)
        AND NOT EXISTS (SELECT 1 FROM bridge_contacts WHERE device_code=b.device_code)
        AND NOT EXISTS (SELECT 1 FROM cloud_agent_assignments WHERE device_code=b.device_code OR machine_code=b.device_code)`;

export class EnterpriseDirectory {
  private readonly spaces = new Map<number, Workspace>();
  private readonly directory: string;
  private readonly memory: boolean;

  constructor(
    private readonly platform: DatabaseSync,
    private readonly build: (context: EnterpriseContext) => FastifyInstance,
  ) {
    const file = process.env.REA_DATABASE_PATH ?? config.databasePath ?? "data/app.sqlite";
    this.memory = file === ":memory:";
    this.directory = this.memory
      ? mkdtempSync(path.join(tmpdir(), "yuanyi-"))
      : path.join(path.dirname(path.resolve(file)), "enterprises");
  }

  private company(id: number) {
    return this.platform.prepare("SELECT * FROM enterprise WHERE id=?").get(id) as Company | undefined;
  }

  private open(company: Company, initializing = false) {
    const root = path.join(this.directory, company.directory);
    requireInput(/^[a-f0-9-]{36}$/.test(company.directory), "企业目录无效", 503);
    if (!initializing) {
      requireInput(existsSync(path.join(root, "business.sqlite")), "企业数据库暂不可用", 503);
    }
    const existing = this.spaces.get(company.id);
    if (existing) return existing;
    const context = { platform: this.platform, id: company.id, name: company.name, slug: company.slug, root };
    const app = enterpriseContext.run(context, () => this.build(context));
    const space = { app, context, auth: new AuthService(app.db, config.jwtSecret, context) };
    this.spaces.set(company.id, space);
    return space;
  }

  create(actor: number, body: Record<string, unknown>) {
    const name = field(body.name);
    const slug = field(body.slug).toLowerCase();
    const username = field(body.username);
    const password = typeof body.password === "string" ? body.password : "";
    requireInput(
      name && name.length <= 64 && /^[a-z0-9][a-z0-9-]{1,31}$/.test(slug),
      "请填写企业名称和 2 至 32 位企业代码",
    );
    requireInput(
      username &&
        !username.includes("/") &&
        username.length <= 64 &&
        password.length >= 8 &&
        password.length <= 128,
      "请填写管理员用户名和 8 至 128 位密码",
    );
    requireInput(!this.platform.prepare("SELECT 1 FROM enterprise WHERE slug=?").get(slug), "企业代码已使用", 409);
    requireInput(
      !this.platform.prepare("SELECT 1 FROM users WHERE username=?").get(slug + "/" + username),
      "登录名已存在，请更换企业代码或管理员用户名",
      409,
    );
    const publish = body.can_publish_templates === undefined ? false : body.can_publish_templates;
    requireInput(typeof publish === "boolean", "请指定模板发布权限");
    const directory = randomUUID();
    const passwordHash = hashPassword(password);
    this.platform.exec("BEGIN IMMEDIATE");
    let id = 0;
    try {
      id = Number(
        this.platform
          .prepare("INSERT INTO enterprise(name,slug,directory,can_publish_templates) VALUES (?,?,?,?)")
          .run(name, slug, directory, Number(publish)).lastInsertRowid,
      );
      const space = this.open(this.company(id)!, true);
      // Legacy schema migrations populate demo recruitment scripts. A new space starts empty.
      space.app.db.exec(`DELETE FROM kb_faq;
        DELETE FROM kb_template_item;
        DELETE FROM kb_template;
        DELETE FROM flow_template;
        DELETE FROM flow_edges;
        DELETE FROM flow_nodes;`);
      space.app.db.prepare("UPDATE tenant SET name=?,slug=? WHERE id=1").run(name, slug);
      space.app.db
        .prepare("INSERT INTO users(username,password_hash,role) VALUES (?,?,'admin')")
        .run(username, passwordHash);
      writeAdminAudit(this.platform, actor, "enterprise.created", "enterprise", String(id), { slug, can_publish_templates: publish });
      this.platform.exec("COMMIT");
      return { id, name, slug, login: slug + "/" + username };
    } catch (error) {
      this.platform.exec("ROLLBACK");
      void this.spaces.get(id)?.app.close();
      this.spaces.delete(id);
      throw error;
    }
  }

  login(username: string, password: string, primary: AuthService) {
    const delimiter = username.indexOf("/");
    if (delimiter < 1 || this.platform.prepare("SELECT 1 FROM users WHERE username=?").get(username)) {
      return primary.login(username, password);
    }
    const slug = username.slice(0, delimiter).toLowerCase();
    const company = this.platform.prepare("SELECT * FROM enterprise WHERE slug=? AND active=1").get(slug) as
      Company | undefined;
    if (!company) throw new Error("企业账号无效");
    return this.open(company).auth.login(username.slice(delimiter + 1), password);
  }

  // Authenticated users, event streams and client requests all select the same business database.
  // The original handler still checks the user scope or the precise device credential.
  async route(request: FastifyRequest, token: string) {
    if (!token) return;
    let id: number | undefined;
    let account: Account | undefined;
    if (token.includes(".")) {
      try {
        const payload = jwt.verify(token, config.jwtSecret) as jwt.JwtPayload;
        id = payload.enterprise;
      } catch {
        return;
      }
    } else {
      const digest = createHash("sha256").update(token).digest("hex");
      account = this.platform
        .prepare(
          "SELECT enterprise_id, device_code, account_code, expires_on FROM enterprise_account WHERE token_hash=?",
        )
        .get(digest) as Account | undefined;
      id = account?.enterprise_id;
    }
    if (id === undefined) return;
    const company = this.company(id);
    requireInput(company?.active, "企业服务已暂停", 403);
    if (account && accountExpired(account.expires_on)) {
      const route = request.routeOptions.url;
      const reporting =
        route === "/api/v1/bridge/devices/:code/receipts" ||
        route === "/api/v1/bridge/devices/:code/outbound" ||
        route === "/api/v1/agent/execution-traces/:trace_id/delivery";
      requireInput(reporting, "账号已到期，请联系管理员续费", 403);
    }
    const workspace = this.open(company);
    if (account) deviceBindings.set(request.raw, account);
    await workspace.app.ready();
    return workspace;
  }

  available() {
    return this.platform.prepare("SELECT device_code,name FROM (" + availableAccounts + ")").all();
  }

  list() {
    const companies = this.platform.prepare("SELECT * FROM enterprise ORDER BY id DESC").all() as Company[];
    return companies.map((company) => {
      const { id, name, slug, active } = company;
      const accounts = this.platform
        .prepare("SELECT device_code,account_code,expires_on FROM enterprise_account WHERE enterprise_id=?")
        .all(id);
      const base = { id, name, slug, active: Boolean(active), can_publish_templates: Boolean(company.can_publish_templates) };
      try {
        const db = this.open(company).app.db;
        const usage = db.prepare(`SELECT sum(total_tokens) AS tokens, sum(requests) AS requests, sum(missing) AS missing
          FROM agent_token_usage WHERE day>=date('now','+8 hours','start of month')`).get();
        const codes = accounts.map(account => String(account.account_code));
        const dify = codes.length ? difyDashboard(db, codes) : { failed: 0, abnormal: 0 };
        const now = Date.now();
        const commands = db.prepare(`SELECT
          count(*) FILTER (WHERE status='queued' OR (status='claimed' AND lease_until>?)) pending,
          count(*) FILTER (WHERE status='failed') failed,
          count(*) FILTER (WHERE status='unknown' OR (status='claimed' AND lease_until<=?)) uncertain
          FROM bridge_commands WHERE device_code IN (SELECT value FROM json_each(?))
          AND status IN ('queued','claimed','failed','unknown')`).get(now, now, JSON.stringify(codes));
        const service = { ...commands, dify_failed: dify.failed, ai_abnormal: dify.abnormal, replies: 0, incomplete: 0 };
        const bridge = new DeviceBridgeStore(db);
        const details = accounts.map(account => {
          const code = String(account.account_code);
          const state = bridge.status(code);
          const health = bridge.runtimeHealth(code);
          const device = db.prepare("SELECT device_name AS name,status FROM agent_devices WHERE data_json->>'device_code'=?")
            .get(code);
          const queue = readReplyQueue(db, code, now);
          if (queue.stale || queue.truncated) service.incomplete++;
          if (!queue.stale) service.replies += queue.items.filter(item => item.state !== "paused" && !db.prepare(
            "SELECT 1 FROM agent_conversations WHERE device_code=? AND account_id=? AND customer_id=? AND takeover=1"
          ).get(code, queue.account_id, item.customer_id)).length;
          const paused = !active || accountExpired(account.expires_on) || device?.status !== "enabled" || accountPaused(db, code);
          const connection = state?.heartbeat_at ? state.state : "unseen";
          const reception = paused ? "paused" : connection !== "online" || !devicePositionId(db, code) ? "unavailable"
            : !health?.connected ? "unknown" : health.reply_ready && health.wecom_available ? "ready" : "unavailable";
          return { ...account, name: device?.name, state: state?.state, heartbeat_at: state?.heartbeat_at,
            client_commit: state?.client_commit, connection, reception };
        });
        return { ...base, available: true, usage, service, accounts: details };
      } catch {
        // Keep the platform directory usable without leaking database errors or reporting false zeros.
        return { ...base, available: false, usage: null, service: null, accounts };
      }
    });
  }

  update(actor: number, id: number, body: Record<string, unknown>) {
    const { active, can_publish_templates: publish } = body;
    requireInput(active !== undefined || publish !== undefined, "请选择要更新的企业设置");
    requireInput(active === undefined || typeof active === "boolean", "请指定启停状态");
    requireInput(publish === undefined || typeof publish === "boolean", "请指定模板发布权限");
    const result = withTransaction(this.platform, () => {
      const row = this.platform
        .prepare(`UPDATE enterprise SET active=coalesce(?,active),
          can_publish_templates=coalesce(?,can_publish_templates) WHERE id=?
          RETURNING active,can_publish_templates`)
        .get(active === undefined ? null : Number(active), publish === undefined ? null : Number(publish), id);
      requireInput(row, "企业不存在", 404);
      writeAdminAudit(this.platform, actor, "enterprise.updated", "enterprise", String(id), { active, can_publish_templates: publish });
      return row;
    });
    if (active === false) this.spaces.get(id)?.app.events.closeAll();
    return { active: Boolean(result.active), can_publish_templates: Boolean(result.can_publish_templates) };
  }

  renew(actor: number, id: number, code: string, expires: string) {
    requireInput(validDate(expires), "请填写有效到期日");
    withTransaction(this.platform, () => {
      const result = this.platform
        .prepare("UPDATE enterprise_account SET expires_on=? WHERE enterprise_id=? AND device_code=?")
        .run(expires, id, code);
      requireInput(result.changes, "企业账号不存在", 404);
      writeAdminAudit(this.platform, actor, "enterprise.renewed", "enterprise", String(id), { device_code: code, expires_on: expires });
    });
    return { expires_on: expires };
  }

  assign(actor: number, id: number, body: Record<string, unknown>) {
    const code = field(body.device_code);
    const name = field(body.name);
    const expires = body.expires_on === undefined ? "" : body.expires_on;
    requireInput(validDate(expires) && name && name.length <= 64, "请检查微信账号名称或到期日");
    const company = this.company(id);
    requireInput(company?.active, "企业不存在或已暂停", 409);
    const workspace = this.open(company);
    // Only transfer unused, already paired accounts. Historical chats belong to their original owner.
    const source = this.platform.prepare(availableAccounts + " AND b.device_code=?").get(code);
    requireInput(
      source && /^[a-f0-9]{64}$/.test(String(source.token_hash)),
      "仅可分配已配对且无历史业务的空闲账号",
      409,
    );
    requireInput(
      !this.platform
        .prepare("SELECT 1 FROM enterprise_account WHERE device_code=? OR token_hash=?")
        .get(code, source.token_hash),
      "该账号已分配",
      409,
    );
    const accountCode = "wx-" + randomUUID();
    const data = JSON.stringify({ device_code: accountCode, name, observe_only: true, reply_provider: "agent" });
    // The directory and account must commit together, including on retry after a process restart.
    this.platform
      .prepare("ATTACH DATABASE ? AS business")
      .run(path.join(workspace.context.root, "business.sqlite"));
    try {
      this.platform.exec("BEGIN IMMEDIATE");
      this.platform
        .prepare("INSERT INTO business.agent_devices(device_name,data_json) VALUES (?,?)")
        .run(name, data);
      this.platform
        .prepare("INSERT INTO business.bridge_devices(device_code,token_hash) VALUES (?,?)")
        .run(accountCode, source.token_hash);
      const now = Date.now();
      this.platform
        .prepare(
          "INSERT INTO business.agent_account_controls(device_code,paused,paused_at,updated_at) VALUES (?,1,?,?)",
        )
        .run(accountCode, now, now);
      this.platform
        .prepare(
          "INSERT INTO enterprise_account(device_code,account_code,enterprise_id,token_hash,expires_on) VALUES (?,?,?,?,?)",
        )
        .run(code, accountCode, id, source.token_hash, expires);
      this.platform.prepare("DELETE FROM device_login_qr WHERE device_code=?").run(code);
      this.platform.prepare("DELETE FROM windows_runtime_health WHERE device_code=?").run(code);
      this.platform
        .prepare("DELETE FROM user_scope_assignments WHERE scope_type='device' AND scope_id=?")
        .run(code);
      this.platform
        .prepare("DELETE FROM bridge_commands WHERE device_code=? AND kind='refresh_login_qr'")
        .run(code);
      this.platform.prepare("DELETE FROM bridge_devices WHERE device_code=?").run(code);
      this.platform.prepare("DELETE FROM agent_devices WHERE id=?").run(source.id);
      writeAdminAudit(this.platform, actor, "enterprise.assigned", "enterprise", String(id), { device_code: code, expires_on: expires });
      this.platform.exec("COMMIT");
    } catch (error) {
      if (this.platform.isTransaction) this.platform.exec("ROLLBACK");
      throw error;
    } finally {
      this.platform.exec("DETACH DATABASE business");
    }
    return { device_code: code, expires_on: expires };
  }

  async close() {
    await Promise.all([...this.spaces.values()].map((space) => space.app.close()));
    this.spaces.clear();
    if (this.memory) rmSync(this.directory, { recursive: true, force: true });
  }
}
