import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { canAccessDevice, getUserScope } from "../../auth/user-scopes.js";
import { appointmentCommandValid } from "../agent/appointment-dispatch.js";
import { readReplyQueue, requestReplyControl } from "./client-reply-queue.js";
import { MANUAL_ATTACHMENT_ABANDONED, MANUAL_ATTACHMENT_NOT_DISPATCHED, manualAttachmentCurrent } from "./conversation-attachments.js";

/**
 * 设备队列可见（Phase 2）。
 * 口径说明（避免前端与运营误读）：
 * - `counts` 是**全量统计**，不受 `status/kind/since` 影响：标签页要同时显示四类总数，
 *   所以它和按条件过滤后的 `total` 不要求相加。
 * - `since` 按 `created_at`（**入队时间**）过滤，不是失败时间。因此「今天失败」页签
 *   只覆盖「今天入队且当前失败」的指令，昨天入队、今天才失败的不会出现。
 */

type QueueQuery = { status?: string; kind?: string; page?: string; page_size?: string; since?: string };
type ListRoute = { Params: { code: string }; Querystring: QueueQuery };
type RetryRoute = { Params: { code: string; id: string }; Body: Record<string, unknown> };

const STATUSES = ["queued", "claimed", "failed", "unknown"] as const;
const KINDS = ["message", "recontact", "appointment_remark", "appointment_notice", "appointment_location",
  "set_remark", "refresh_login_qr", "group-notify"] as const;
const DEFAULT_PAGE_SIZE = 50;
// 契约要求 status 优先级 claimed > queued > unknown > failed，同状态按入队时间倒序。
const STATUS_ORDER = "CASE c.status WHEN 'claimed' THEN 0 WHEN 'queued' THEN 1 WHEN 'unknown' THEN 2 ELSE 3 END";

const pick = <T extends string>(value: unknown, allowed: readonly T[]): T | "" =>
  typeof value === "string" && (allowed as readonly string[]).includes(value) ? value as T : "";

const integer = (value: unknown, fallback: number, min: number, max: number): number => {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
};

/** 前 60 个字符，超出补省略号；契约禁止返回全文。按码点截取，避免把 emoji 的代理对劈成半个。 */
const preview = (content: string): string => {
  const chars = Array.from(content);
  return chars.length > 60 ? `${chars.slice(0, 60).join("")}…` : content;
};

/**
 * 客户端把「回车后没回读到唯一新消息」也报成 failed —— 这种情况下消息**可能已经发出去了**，
 * 只看 status === 'failed' 就允许重试，等于给客户再发一遍。所以还要看 error 文案：
 * 命中下面这些「疑似已发出」的关键词时，一律拒绝重试，要求人工先去会话里核对。
 * （为什么不能只信 status：failed 只代表客户端没拿到确定结果，不代表没发出去。）
 */
const MAYBE_SENT_KEYWORDS = ["未回读到", "请核对", "已贴", "结果未知"];
const maybeAlreadySent = (error: string): boolean =>
  MAYBE_SENT_KEYWORDS.some(keyword => error.includes(keyword));

export function registerQueueRoutes(app: FastifyInstance, db: DatabaseSync) {
  const canManage = (request: FastifyRequest<ListRoute | RetryRoute>) => {
    const user = request.auth;
    return user && (user.role === "admin" || user.role === "recruiter")
      && canAccessDevice(getUserScope(db, user), request.params.code);
  };
  // 租户校验必须 fail-closed：
  // 设备删除只删 agent_devices、不删 bridge_commands，遗留指令会变成孤儿。
  // 只要 agent_devices 里已经没有这台设备（或两边都取不到租户），就当作无权访问，
  // 否则任意租户的 admin 都能读到孤儿队列并重排。
  // bridge_devices 仅作为「设备仍存在但 agent_devices 租户为空」时的租户兜底来源。
  const sameTenant = (request: FastifyRequest<ListRoute | RetryRoute>): boolean => {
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

  app.get<ListRoute>("/api/v1/agent/devices/:code/reply-queue", async (request, reply) => {
    if (!canManage(request) || !sameTenant(request)) return reply.code(403).send({ detail: "无权管理该企微账号" });
    return readReplyQueue(db,request.params.code);
  });
  app.post<RetryRoute>("/api/v1/agent/devices/:code/reply-queue/control", async (request, reply) => {
    if (!canManage(request) || !sameTenant(request)) return reply.code(403).send({ detail: "无权管理该企微账号" });
    try {return requestReplyControl(db,request.params.code,request.auth!.id,request.body??{});}
    catch(error) {return reply.code(409).send({detail:error instanceof Error?error.message:"队列操作未提交"});}
  });

  app.get<ListRoute>("/api/v1/agent/devices/:code/queue", async (request, reply) => {
    if (!canManage(request)) return reply.code(403).send({ detail: "无权管理该企微账号" });
    if (!sameTenant(request)) return reply.code(403).send({ detail: "无权管理该企微账号" });
    const code = request.params.code;
    const status = pick(request.query.status, STATUSES);
    const kind = pick(request.query.kind, KINDS);
    const page = integer(request.query.page, 1, 1, 10000);
    const pageSize = integer(request.query.page_size, DEFAULT_PAGE_SIZE, 1, 100);
    // 「今天失败」页签需要按时间切；不传则不过滤。counts 仍然全量，口径见契约 §1。
    const since = integer(request.query.since, 0, 0, Number.MAX_SAFE_INTEGER);

    // counts 不受 status/kind 过滤影响：前端标签页要同时显示四类总数。
    const counts: Record<string, number> = { queued: 0, claimed: 0, failed: 0, unknown: 0 };
    for (const row of db.prepare(`SELECT status,COUNT(*) AS n FROM bridge_commands
      WHERE device_code=? AND status IN ('queued','claimed','failed','unknown') GROUP BY status`).all(code) as Array<{ status: string; n: number }>) {
      counts[row.status] = row.n;
    }

    // 默认「全部」也必须限定在四类可见状态内：succeeded 不在 counts 口径里，
    // 前端也没有对应映射，混进列表会让 total 与标签数对不上。
    const filters = ["c.device_code=?", "c.status IN ('queued','claimed','failed','unknown')"];
    const values: Array<string | number> = [code];
    if (status) { filters.push("c.status=?"); values.push(status); }
    if (kind) { filters.push("c.kind=?"); values.push(kind); }
    if (since > 0) { filters.push("c.created_at>=?"); values.push(since); }
    const where = `WHERE ${filters.join(" AND ")}`;
    const total = db.prepare(`SELECT COUNT(*) AS n FROM bridge_commands c ${where}`).get(...values)!.n;
    // retry_count 目前没有这一列；有就透传，没有固定返回 0（契约 §1）。
    const hasRetryCount = (db.prepare("PRAGMA table_info(bridge_commands)").all() as Array<{ name: string }>)
      .some(column => column.name === "retry_count");
    const items = db.prepare(`SELECT c.id,c.kind,c.status,c.customer_id,c.contact_id,c.content,
        c.created_at,c.lease_until,c.error,${hasRetryCount ? "c.retry_count" : "0"} AS retry_count,
        COALESCE(NULLIF((SELECT nickname FROM agent_conversations
          WHERE device_code=c.device_code AND customer_id=c.customer_id),''), c.contact_id) AS nickname
      FROM bridge_commands c ${where}
      ORDER BY ${STATUS_ORDER},c.created_at DESC LIMIT ? OFFSET ?`)
      .all(...values, pageSize, (page - 1) * pageSize)
      .map(row => ({
        id: row.id,
        kind: row.kind,
        status: row.status,
        customer_id: row.customer_id,
        nickname: row.nickname,
        contact_id: row.contact_id,
        content_preview: preview(String(row.content ?? "")),
        created_at: Number(row.created_at),
        lease_until: Number(row.lease_until),
        retry_count: Number(row.retry_count),
        error: String(row.error ?? ""),
      }));
    return { total, counts, items };
  });

  app.post<RetryRoute>("/api/v1/agent/devices/:code/queue/:id/retry", async (request, reply) => {
    if (!canManage(request)) return reply.code(403).send({ detail: "无权管理该企微账号" });
    if (!sameTenant(request)) return reply.code(403).send({ detail: "无权管理该企微账号" });
    const { code, id } = request.params;
    const command = db.prepare("SELECT kind,status,error,idempotency_key,lease_token,lease_until,receipt_at FROM bridge_commands WHERE id=? AND device_code=?")
      .get(id, code);
    if (!command) return reply.code(404).send({ detail: "指令不存在" });
    if (db.prepare("SELECT 1 FROM device_reception_blocks WHERE device_code=? AND reason='identity_conflict'").get(code)) {
      return reply.code(409).send({ detail: "企微身份冲突，请切回原账号再重试" });
    }
    // unknown 也可能已经发出去了，与 queued/claimed 一样只提示不可重试。
    if (command.status !== "failed") return reply.code(409).send({ detail: "只有失败的指令可以重试" });
    // failed 不等于「一定没发出去」：客户端把「未回读到唯一新消息」这类结果未知的情况也报 failed。
    if (maybeAlreadySent(String(command.error ?? ""))) {
      return reply.code(409).send({ detail: "该指令可能已经发出，请先到会话里核对实际落点，不要重试" });
    }
    if ((command.kind === "appointment_remark" || command.kind === "appointment_notice" || command.kind === "appointment_location")
      && !appointmentCommandValid(db, code, id)) {
      return reply.code(409).send({ detail: "预约任务已失效，不能重试" });
    }
    if (command.kind === "manual_attachment") {
      const notClaimed = command.error === MANUAL_ATTACHMENT_ABANDONED && command.lease_token === "" && command.lease_until === 0;
      const notDispatched = command.error === MANUAL_ATTACHMENT_NOT_DISPATCHED && Boolean(command.lease_token);
      if (!command.receipt_at || !(notClaimed || notDispatched)) {
        return reply.code(409).send({ detail: "无法确认该素材未发送，不能重试" });
      }
      if (!manualAttachmentCurrent(db, code, id)) {
        return reply.code(409).send({ detail: "收件账号、素材或前一条文字的回执已变化，不能重试" });
      }
      db.exec("BEGIN IMMEDIATE");
      try {
        const updated = db.prepare(`UPDATE bridge_commands SET status='queued',lease_token='',lease_until=0,
          receipt_at=NULL,error='',retry_at=? WHERE id=? AND device_code=? AND status='failed'`).run(Date.now(), id, code);
        if (updated.changes) {
          const key = String(command.idempotency_key);
          db.prepare("UPDATE agent_messages SET status='queued' WHERE device_code=? AND source_event_id=? AND status='failed'")
            .run(code, key + ":outbound");
          db.prepare("UPDATE message_deliveries SET status='queued',last_error=NULL,updated_at=CURRENT_TIMESTAMP WHERE event_id=? AND status='failed'")
            .run(key);
        }
        db.exec("COMMIT");
        return updated.changes ? { ok: true, id } : reply.code(409).send({ detail: "只有失败的指令可以重试" });
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }
    // 保留 created_at 保证重试后仍排在原位置；status 条件挡住并发重复点击；
    // 再带 device_code 做纵深防御，避免 id 撞库时改到别的设备。
    const updated = db.prepare(`UPDATE bridge_commands SET status='queued',lease_token='',lease_until=0,
      receipt_at=NULL,error='' WHERE id=? AND device_code=? AND status='failed'`).run(id, code);
    if (!updated.changes) return reply.code(409).send({ detail: "只有失败的指令可以重试" });
    return { ok: true, id };
  });

  app.get<ListRoute>("/api/v1/agent/devices/:code/pending", async (request, reply) => {
    if (!canManage(request)) return reply.code(403).send({ detail: "无权管理该企微账号" });
    if (!sameTenant(request)) return reply.code(403).send({ detail: "无权管理该企微账号" });
    const rows = db.prepare(`SELECT conv_id,nickname,preview,queued_at,error,captured_at
      FROM device_pending_snapshot WHERE device_code=? ORDER BY queued_at DESC,rowid LIMIT 20`)
      .all(request.params.code) as Array<{ conv_id: string; nickname: string; preview: string; queued_at: number; error: string; captured_at: number }>;
    return {
      items: rows.map(row => ({
        conv_id: row.conv_id, nickname: row.nickname, preview: row.preview,
        queued_at: Number(row.queued_at), error: row.error,
      })),
      captured_at: rows.length ? Number(rows[0].captured_at) : 0,
    };
  });
}
