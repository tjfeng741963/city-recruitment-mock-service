import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { canAccessDevice, getUserScope } from "../../auth/user-scopes.js";
import type { DeviceBridgeStore } from "../messaging/device-bridge.js";
import { directRecipientPeer } from "../messaging/recipient-binding.js";

type Account = { tenant_id: number; account_id: string; state: string; heartbeat_at: number };
type Contact = { conversation_id: string; nickname: string };
type Route = { Params: { code: string }; Body: Record<string, unknown>; Querystring: { page?: string; q?: string } };
const PAGE_SIZE = 50;

function currentAccount(db: DatabaseSync, code: string) {
  return db.prepare(`SELECT b.tenant_id,b.account_id,b.state,b.heartbeat_at FROM bridge_devices b
    JOIN agent_devices d ON d.tenant_id=b.tenant_id AND json_extract(d.data_json,'$.device_code')=b.device_code
    WHERE b.device_code=?`).get(code) as Account | undefined;
}

function baseline(db: DatabaseSync, account: Account) {
  return db.prepare("SELECT received_at FROM old_customer_baselines WHERE tenant_id=? AND account_id=?")
    .get(account.tenant_id, account.account_id);
}

/**
 * 老客户策略：AI 该不该回这条会话。
 *
 * 匹配曾经只按 `S:<当前账号>_<对方>` 精确查，换号（迁移 081）时如果把老客户行
 * 写在旧账号名下，或者客户端上报的会话键是 `S:<对方>_<账号>` 的写法，就会查不到
 * ——标了不生效等于没做。所以这里：
 *   ① 两种会话键写法都试；
 *   ② 再按「对方 id」兜一层，命中同一租户下该客户的任意历史账号记录；
 *   ③ 同一条命中多条时优先当前账号，其次 paused（安全侧）。
 */
export function oldCustomerPolicy(db: DatabaseSync, code: string, session: string): "paused" | "allowed" | undefined {
  const account = db.prepare("SELECT tenant_id,account_id FROM bridge_devices WHERE device_code=?").get(code) as
    { tenant_id: number; account_id: string } | undefined;
  if (typeof account?.account_id !== "string" || !account.account_id) return;
  const peer = directRecipientPeer(account.account_id, session);
  if (!peer) return;
  const escaped = peer.replace(/[\\%_]/g, (ch) => `\\${ch}`);
  const row = db.prepare(`SELECT allowed FROM old_customer_members
    WHERE tenant_id=? AND (conversation_id IN (?,?)
      OR conversation_id LIKE ? ESCAPE '\\' OR conversation_id LIKE ? ESCAPE '\\')
    ORDER BY (account_id=?) DESC, allowed ASC LIMIT 1`)
    .get(
      account.tenant_id,
      `S:${account.account_id}_${peer}`,
      `S:${peer}_${account.account_id}`,
      `S:%\\_${escaped}`,
      `S:${escaped}\\_%`,
      account.account_id,
    ) as { allowed: number } | undefined;
  return row ? row.allowed === 1 ? "allowed" : "paused" : undefined;
}

export const oldCustomerPaused = { ok: false, code: "old_customer_paused", error: "该老客户已暂停 AI 回复" } as const;

export function registerOldCustomerRoutes(app: FastifyInstance, db: DatabaseSync, bridge: DeviceBridgeStore) {
  const canManage = (request: FastifyRequest<Route>) => {
    const user = request.auth;
    return user && (user.role === "admin" || user.role === "recruiter")
      && canAccessDevice(getUserScope(db, user), request.params.code);
  };
  const consoleAccount = (request: FastifyRequest<Route>) => {
    const account = currentAccount(db, request.params.code);
    const tenant = db.prepare("SELECT tenant_id FROM users WHERE id=?").get(request.auth!.id)?.tenant_id;
    return account?.tenant_id === tenant ? account : undefined;
  };
  const path = "/api/v1/agent/devices/:code/old-customers";
  app.get<Route>(path, async (request, reply) => {
    if (!canManage(request)) return reply.code(403).send({ detail: "无权管理该企微账号" });
    const account = consoleAccount(request);
    const saved = account?.account_id ? baseline(db, account) : undefined;
    if (!account || !saved) return { state: "waiting", total: 0, matched: 0, items: [] };
    const rawPage = Number(request.query.page ?? 1);
    const page = Number.isSafeInteger(rawPage) && rawPage > 0 && rawPage <= 10000 ? rawPage : 1;
    const q = typeof request.query.q === "string" ? request.query.q.trim().slice(0, 80) : "";
    const keys = [account.tenant_id, account.account_id] as const;
    const scope = "FROM old_customer_members WHERE tenant_id=? AND account_id=?";
    const search = " AND instr(lower(nickname),lower(?))>0";
    const total = db.prepare(`SELECT COUNT(*) n ${scope}`).get(...keys)!.n;
    const matched = q ? db.prepare(`SELECT COUNT(*) n ${scope}${search}`).get(...keys, q)!.n : total;
    const items = db.prepare(`SELECT id,nickname,allowed,
      (SELECT CASE WHEN COUNT(*)=1 THEN MIN(c.customer_id) END FROM agent_conversations c
        WHERE c.device_code=? AND c.tenant_id=old_customer_members.tenant_id
          AND c.external_conversation_id IN (old_customer_members.conversation_id,
            'S:' || substr(old_customer_members.conversation_id,length(old_customer_members.account_id)+4) || '_' || old_customer_members.account_id)
          AND (c.account_id='' OR c.account_id=old_customer_members.account_id)
      ) AS customer_id
      ${scope}${q ? search : ""} ORDER BY nickname,id LIMIT ? OFFSET ?`)
      .all(request.params.code, ...keys, ...(q ? [q] : []), PAGE_SIZE, (page - 1) * PAGE_SIZE)
      .map(row => ({ ...row, allowed: row.allowed === 1 }));
    return { state: "saved", account_id: account.account_id, synced_at: saved.received_at, total, matched, page_size: PAGE_SIZE, items };
  });
  app.put<Route>(path, async (request, reply) => {
    if (!canManage(request)) return reply.code(403).send({ detail: "无权管理该企微账号" });
    const { ids, account_id, allowed } = request.body ?? {};
    if (typeof allowed !== "boolean" || !Array.isArray(ids) || ids.length < 1 || ids.length > PAGE_SIZE
      || !ids.every(id => Number.isSafeInteger(id) && id > 0)) {
      return reply.code(422).send({ detail: "请选择本页老客户和回复状态" });
    }
    const account = consoleAccount(request);
    if (!account?.account_id || account.account_id !== account_id || !baseline(db, account)) {
      return reply.code(409).send({ detail: "企微登录账号已变化，请刷新名单" });
    }
    const selected = [...new Set(ids)] as number[];
    const where = `WHERE tenant_id=? AND account_id=? AND id IN (${selected.map(() => "?").join(",")})`;
    const keys = [account.tenant_id, account.account_id, ...selected] as const;
    if (db.prepare(`SELECT COUNT(*) AS n FROM old_customer_members ${where}`).get(...keys)!.n !== selected.length) {
      return reply.code(409).send({ detail: "老客户名单已变化，请刷新" });
    }
    db.prepare(`UPDATE old_customer_members SET allowed=? ${where}`).run(Number(allowed), ...keys);
    return { ok: true, updated: selected.length };
  });
  // 换号记录（迁移 081）：给前端一个只读的「这台机器什么时候换过账号」。
  // 与老客户名单同一套权限：admin/recruiter + 设备范围 + 租户 fail-closed。
  app.get<Route>("/api/v1/agent/devices/:code/account-switch", async (request, reply) => {
    if (!canManage(request)) return reply.code(403).send({ detail: "无权管理该企微账号" });
    const account = consoleAccount(request);
    if (!account) return reply.code(403).send({ detail: "无权管理该企微账号" });
    const state = db.prepare("SELECT account_id,switched_at,baseline_until FROM device_account_state WHERE device_code=?")
      .get(request.params.code) as { account_id: string; switched_at: number; baseline_until: number } | undefined;
    if (!state) return { account_id: "", switched_at: 0, baselined: 0, in_baseline_window: false };
    const baselined = Number(db.prepare("SELECT COUNT(*) AS n FROM old_customer_members WHERE tenant_id=? AND account_id=?")
      .get(account.tenant_id, state.account_id)!.n);
    return {
      account_id: state.account_id,
      switched_at: Number(state.switched_at) || 0,
      baselined,
      in_baseline_window: Number(state.baseline_until) > Date.now(),
    };
  });
  app.post<Route>("/api/v1/bridge/devices/:code/old-customers", { bodyLimit: 4 * 1024 * 1024 }, async (request, reply) => {
    const code = request.params.code;
    const token = (request.headers.authorization ?? "").replace(/^Bearer /, "");
    if (!bridge.authenticate(code, token)) return reply.code(401).send({ detail: "Invalid device token" });
    if (!bridge.enabled(code)) return reply.code(403).send({ detail: "设备已停用" });
    const account = currentAccount(db, code);
    const body = request.body ?? {};
    if (!account?.account_id || body.account_id !== account.account_id || account.state !== "online" || Date.now() - account.heartbeat_at > 60_000) {
      return reply.code(409).send({ detail: "老客户名单必须来自当前在线的企微账号" });
    }
    if (body.complete !== true || !Array.isArray(body.contacts) || body.contacts.length > 20000) {
      return reply.code(422).send({ detail: "需要完整的外部私聊名单" });
    }
    const contacts: Contact[] = [];
    const seen = new Set<string>();
    for (const item of body.contacts) {
      const contact = item as Partial<Contact> | null;
      const id = contact?.conversation_id;
      const name = contact?.nickname;
      const peer = typeof id === "string" ? directRecipientPeer(account.account_id, id) : "";
      if (typeof id !== "string" || id !== id.trim() || id.length > 120 || !peer
        || typeof name !== "string" || !name.trim() || name.length > 200) {
        return reply.code(422).send({ detail: "名单包含无效或不属于当前账号的私聊" });
      }
      if (seen.has(peer)) continue;
      seen.add(peer);
      contacts.push({ conversation_id: `S:${account.account_id}_${peer}`, nickname: name.trim() });
    }
    // 换号时服务端已经按「换号那一刻已有的会话」建过基线（迁移 081），
    // 那份名单只覆盖有聊天记录的客户。客户端换号后会重新上报账号里的完整私聊
    // 名单，如果这里直接返回 created:false，账号里从没聊过的老关系就漏标了，
    // 会被 AI 当成新客。所以换号生成的基线允许被这份完整名单补齐。
    const saved = baseline(db, account);
    const switchedAt = Number((db.prepare("SELECT switched_at FROM device_account_state WHERE device_code=?").get(code) as
      { switched_at?: number } | undefined)?.switched_at ?? 0);
    const fromSwitch = Boolean(saved && switchedAt > 0 && Number(saved.received_at) === switchedAt);
    if (saved && !fromSwitch) return { ok: true, created: false };
    db.exec("BEGIN IMMEDIATE");
    try {
      const inserted = db.prepare("INSERT OR IGNORE INTO old_customer_baselines(tenant_id,account_id,received_at) VALUES (?,?,?)")
        .run(account.tenant_id, account.account_id, Date.now());
      if (inserted.changes || fromSwitch) {
        const add = db.prepare("INSERT OR IGNORE INTO old_customer_members(tenant_id,account_id,conversation_id,nickname) VALUES (?,?,?,?)");
        for (const contact of contacts) add.run(account.tenant_id, account.account_id, contact.conversation_id, contact.nickname);
        if (fromSwitch) {
          db.prepare("UPDATE old_customer_baselines SET received_at=? WHERE tenant_id=? AND account_id=?")
            .run(Date.now(), account.tenant_id, account.account_id);
        }
      }
      db.exec("COMMIT");
      return { ok: true, created: Boolean(inserted.changes) };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}
