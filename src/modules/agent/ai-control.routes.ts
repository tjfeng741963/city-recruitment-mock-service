import { activationIssues } from "../../template-checks.js";
import { devicePositionId } from "../../shared/device-factories.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { canAccessDevice, getUserScope } from "../../auth/user-scopes.js";
import { catchupPendingCount } from "../messaging/device-bridge.routes.js";
import { pauseAutomaticRecontacts } from "../recontact/recontact.js";

type Route = { Params: { code: string }; Body: Record<string, unknown> };

type ControlRow = {
  paused: number;
  paused_at: number | null;
  resumed_at: number | null;
  updated_by: string;
  updated_at: number;
};

const DEFAULT_CONTROL: ControlRow = {
  paused: 0,
  paused_at: null,
  resumed_at: null,
  updated_by: "",
  updated_at: 0,
};

const present = (row: ControlRow) => ({
  paused: row.paused === 1,
  paused_at: row.paused_at ?? null,
  resumed_at: row.resumed_at ?? null,
  updated_by: row.updated_by,
  updated_at: Number(row.updated_at),
});

/**
 * 账号级 AI 急停。字段名与口径见 `过程文件/方案-20261202/契约-AI急停.md`，
 * 前端和客户端都按这里的结构读取，不能改。
 */
export function registerAiControlRoutes(app: FastifyInstance, db: DatabaseSync) {
  const canManage = (request: FastifyRequest<Route>) => {
    const user = request.auth;
    return user && (user.role === "admin" || user.role === "recruiter")
      && canAccessDevice(getUserScope(db, user), request.params.code);
  };
  // 与 queue.routes.ts 同一套 fail-closed 口径：设备行不存在或两边都取不到租户，
  // 一律视为无权访问，避免跨租户读到/改写别人的急停状态。
  const sameTenant = (request: FastifyRequest<Route>): boolean => {
    const tenant = db.prepare("SELECT tenant_id FROM users WHERE id=?").get(request.auth!.id)?.tenant_id;
    const row = db.prepare(`SELECT
      (SELECT COUNT(*) FROM agent_devices WHERE json_extract(data_json,'$.device_code')=?) AS device_exists,
      COALESCE(
        (SELECT tenant_id FROM agent_devices WHERE json_extract(data_json,'$.device_code')=?),
        (SELECT tenant_id FROM bridge_devices WHERE device_code=?)
      ) AS tenant_id`).get(request.params.code, request.params.code, request.params.code) as
      { device_exists: number; tenant_id: number | null | undefined };
    if (!row.device_exists) return false;
    return row.tenant_id !== undefined && row.tenant_id !== null && row.tenant_id === tenant;
  };
  const read = (code: string): ControlRow =>
    (db.prepare("SELECT paused,paused_at,resumed_at,updated_by,updated_at FROM agent_account_controls WHERE device_code=?")
      .get(code) as ControlRow | undefined) ?? DEFAULT_CONTROL;

  app.get<Route>("/api/v1/agent/devices/:code/ai-control", async (request, reply) => {
    if (!canManage(request)) return reply.code(403).send({ detail: "无权管理该企微账号" });
    if (!sameTenant(request)) return reply.code(403).send({ detail: "无权管理该企微账号" });
    return present(read(request.params.code));
  });

  app.put<Route>("/api/v1/agent/devices/:code/ai-control", async (request, reply) => {
    if (!canManage(request)) return reply.code(403).send({ detail: "无权管理该企微账号" });
    if (!sameTenant(request)) return reply.code(403).send({ detail: "无权管理该企微账号" });
    const paused = request.body?.paused;
    if (typeof paused !== "boolean") return reply.code(422).send({ detail: "请提供 paused 布尔值" });

    const code = request.params.code;
    const user = request.auth!;
    const tenant = db.prepare("SELECT tenant_id FROM users WHERE id=?").get(user.id)?.tenant_id ?? 1;
    const existing = read(code);
    if (!paused && existing.paused) {
      const issues = activationIssues(db, devicePositionId(db, code), code);
      if (issues.length) return reply.code(422).send({ detail: issues.map(item => item.detail).join("。"), checks: issues });
    }
    const now = Date.now();
    // 恢复急停时带出「还有几个客户没回」：前端拿它提示运营。必须用**恢复前**的
    // paused_at 作为 since——写库会把 paused_at 清空，之后再算就永远是 0。
    // 暂停中（paused=true）不返回该字段，避免前端误以为还有待办。
    // 与 GET /catchup 的 total 共用 catchupPendingCount，两处口径必须一致。
    const pendingCatchup = paused || !existing.paused_at ? 0 : catchupPendingCount(db, code, existing.paused_at);
    // 重复置 true 不覆盖原 paused_at：catchup 的 since 依赖第一次暂停的时间，
    // 被刷新会把暂停期间早已看过的消息重新算进来。只有 false→true 才重新计时。
    const pausedAt = paused ? (existing.paused_at ?? now) : null;
    const resumedAt = paused ? (existing.resumed_at ?? null) : now;
    db.prepare(`INSERT INTO agent_account_controls
        (device_code,tenant_id,paused,paused_at,resumed_at,updated_by,updated_at)
      VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(device_code) DO UPDATE SET
        tenant_id=excluded.tenant_id,
        paused=excluded.paused,
        paused_at=excluded.paused_at,
        resumed_at=excluded.resumed_at,
        updated_by=excluded.updated_by,
        updated_at=excluded.updated_at`)
      .run(code, tenant, Number(paused), pausedAt, resumedAt, user.username, now);
    if (paused) pauseAutomaticRecontacts(db,code);
    const view = present(read(code));
    return paused ? view : { ...view, pending_catchup: pendingCatchup };
  });
}
