import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { canAccessRecruiter, getUserScope } from "../../auth/user-scopes.js";
import { authorizeProfileRequest } from "./profile.routes.js";

/**
 * 未知问题（知识库没答上来的原话）。
 *
 * 三条链路：
 * 1. 8090 的对话流程未命中知识库 → POST /api/v1/agent/unknown-questions
 *    （服务间调用，X-Profile-Token；同一句问法按 question 归一化后累加 occurrence_count）
 * 2. 知识库页列表 → GET /api/v1/unknown-questions（列表/筛选在 resource.routes 里）
 * 3. 运营点「已处理」→ POST /api/v1/unknown-questions/:id/resolve
 * 4. 运营点「转知识库」→ POST /api/v1/unknown-questions/:id/convert
 *    （拿运营填的答案去 8090 建一条 script 话术，成功才标 resolved；
 *     写法与 resolve 一致：同 scope 校验、幂等返回成功不报 409）
 *
 * 本期只做占位：不接 LLM 生成回答，也不做自动合并相似问法。
 */

/** 归一化：折叠空白、去掉结尾标点。「体检要花钱吗？」和「体检要花钱吗」算一条。 */
export function normalizeQuestion(text: unknown): string {
  const raw = typeof text === "string" ? text : "";
  return raw.replace(/\s+/g, " ").trim().replace(/[?？。.!！~ ]+$/u, "");
}

/** 8090 知识库条目的默认标题：问题去掉标点再截 30 字，运营没填标题时兜底。 */
export function defaultKbTitle(question: unknown): string {
  const raw = typeof question === "string" ? question : "";
  const stripped = raw.replace(/[\p{P}\p{S}\p{C}\s]+/gu, "");
  const base = stripped || raw.trim();
  return base.slice(0, 30);
}

/** convert 到 8090 的超时：运营在弹窗里等，太长会以为按钮坏了。 */
const BRAIN_TIMEOUT_MS = 5000;

function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

/**
 * 分类 / 岗位编号：不传表示不限定；传了就必须是正整数。
 * 返回 undefined 表示传了脏值——静默丢掉会让运营以为分类生效了。
 */
function optionalRef(value: unknown): number | null | undefined {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

interface UnknownQuestionRow {
  id: number;
  question: string;
  status: string;
  device_code: string;
  customer_id: string;
  occurrence_count: number;
  data_json: string;
  created_at: string;
  updated_at: string;
  [key: string]: string | number;
}

export async function registerUnknownQuestionRoutes(app: FastifyInstance, db: DatabaseSync) {
  // 8090 的 flow 调这里记一条（同问题累加次数）。鉴权与档案推送同一把钥匙。
  app.post<{ Body: { question?: unknown; device_code?: unknown; customer_id?: unknown; external_conversation_id?: unknown } }>(
    "/api/v1/agent/unknown-questions",
    async (request, reply) => {
      if (!authorizeProfileRequest(request)) return reply.code(403).send({ detail: "Not authenticated" });

      const body = request.body ?? {};
      const question = normalizeQuestion(body.question);
      if (!question) return reply.code(422).send({ detail: "question is required" });
      const deviceCode = asText(body.device_code).trim();
      const customerId = asText(body.customer_id).trim() || asText(body.external_conversation_id).trim();

      // 同一设备 + 同一句问法只留一行：运营补一次话术就都解决了
      const existing = db.prepare("SELECT * FROM unknown_questions WHERE question=? AND device_code=? ORDER BY id DESC LIMIT 1")
        .get(question, deviceCode) as UnknownQuestionRow | undefined;

      if (existing) {
        db.prepare("UPDATE unknown_questions SET occurrence_count=occurrence_count+1,customer_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?")
          .run(customerId || existing.customer_id, existing.id);
        const row = db.prepare("SELECT * FROM unknown_questions WHERE id=?").get(existing.id) as UnknownQuestionRow;
        return { id: row.id, question: row.question, occurrence_count: Number(row.occurrence_count), status: row.status };
      }

      const inserted = db.prepare("INSERT INTO unknown_questions(question,status,device_code,customer_id,occurrence_count,data_json) VALUES (?,'pending',?,?,1,?)")
        .run(question, deviceCode, customerId, JSON.stringify({ source: "flow", device_code: deviceCode, customer_id: customerId }));
      const row = db.prepare("SELECT * FROM unknown_questions WHERE id=?").get(Number(inserted.lastInsertRowid)) as UnknownQuestionRow;
      return { id: row.id, question: row.question, occurrence_count: Number(row.occurrence_count), status: row.status };
    },
  );

  // 运营点「已处理」。幂等：已经是 resolved 也返回成功，不报 409 折磨前端。
  app.post<{ Params: { id: string } }>("/api/v1/unknown-questions/:id/resolve", async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id)) return reply.code(404).send({ detail: "未知问题不存在" });

    const row = db.prepare("SELECT * FROM unknown_questions WHERE id=?").get(id) as UnknownQuestionRow | undefined;
    if (!row) return reply.code(404).send({ detail: "未知问题不存在" });

    const scope = getUserScope(db, request.auth!);
    let data: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(row.data_json || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
    } catch {
      data = {};
    }
    if (!scope.isAdmin && !canAccessRecruiter(scope, String(data.recruiter_id ?? ""))) {
      return reply.code(404).send({ detail: "未知问题不存在" });
    }

    if (row.status !== "resolved") {
      db.prepare("UPDATE unknown_questions SET status='resolved',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(id);
    }
    return { success: true, id, status: "resolved" };
  });

  // 运营点「转知识库」：答案拿到 8090 建一条 script 话术，建成功才标 resolved。
  // 幂等与 resolve 一致：已是 resolved 直接返回成功，不再重复调 8090。
  app.post<{ Params: { id: string }; Body: { answer?: unknown; title?: unknown; vertical_id?: unknown; scope_position_id?: unknown } }>(
    "/api/v1/unknown-questions/:id/convert",
    async (request, reply) => {
      const id = Number(request.params.id);
      if (!Number.isSafeInteger(id)) return reply.code(404).send({ detail: "未知问题不存在" });

      const answer = typeof request.body?.answer === "string" ? request.body.answer.trim() : "";
      if (!answer) return reply.code(422).send({ detail: "Answer cannot be empty" });

      const row = db.prepare("SELECT * FROM unknown_questions WHERE id=?").get(id) as UnknownQuestionRow | undefined;
      if (!row) return reply.code(404).send({ detail: "未知问题不存在" });

      const scope = getUserScope(db, request.auth!);
      let data: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(row.data_json || "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
      } catch {
        data = {};
      }
      if (!scope.isAdmin && !canAccessRecruiter(scope, String(data.recruiter_id ?? ""))) {
        return reply.code(404).send({ detail: "未知问题不存在" });
      }

      if (row.status === "resolved") return { success: true, id, status: "resolved" };

      // 分类（可选岗位）随条目一起交给回复服务：它的话术校验要求明确归属，
      // 接收后不回显、不落库，只透传给 8090 的 kb/entries。
      const verticalId = optionalRef(request.body?.vertical_id);
      if (verticalId === undefined) return reply.code(422).send({ detail: "分类编号无效，请重新选择分类" });
      const scopePositionId = optionalRef(request.body?.scope_position_id);
      if (scopePositionId === undefined) return reply.code(422).send({ detail: "岗位编号无效，请重新选择岗位" });
      if (verticalId && !db.prepare("SELECT id FROM vertical WHERE tenant_id=1 AND id=? AND status<>'deleted'").get(verticalId)) {
        return reply.code(422).send({ detail: "分类不存在，请重新选择分类" });
      }
      if (scopePositionId && !db.prepare("SELECT id FROM service_positions WHERE id=?").get(scopePositionId)) {
        return reply.code(422).send({ detail: "岗位不存在，请重新选择岗位" });
      }
      // 回复服务的入库校验认的是工厂归属（factory_name），不认品类编号：
      // 选了岗位就顺着岗位把厂名带过去，带工价/厂规的答案才不会被打回。
      const factoryName = scopePositionId
        ? String((db.prepare(`SELECT f.factory_name AS name FROM service_positions p
            LEFT JOIN factories f ON f.id=p.factory_id WHERE p.id=?`).get(scopePositionId) as { name?: string } | undefined)?.name ?? "").trim()
        : "";

      const customTitle = typeof request.body?.title === "string" ? request.body.title.trim() : "";
      const title = customTitle || defaultKbTitle(row.question);
      const brainUrl = (process.env.REA_BRAIN_URL ?? "http://127.0.0.1:8090").replace(/\/+$/, "");
      const token = process.env.REA_PROFILE_TOKEN ?? "";

      try {
        const response = await fetch(`${brainUrl}/api/v1/kb/entries`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Profile-Token": token },
          body: JSON.stringify({
            kind: "script", title, body: answer, status: "enabled",
            ...(verticalId ? { vertical_id: verticalId } : {}),
            ...(scopePositionId ? { scope_position_id: scopePositionId } : {}),
            ...(factoryName ? { factory_name: factoryName } : {}),
          }),
          signal: AbortSignal.timeout(BRAIN_TIMEOUT_MS),
        });
        if (response.status === 422) {
          const reason = await response.json().catch(() => ({})) as { detail?: unknown };
          const detail = typeof reason.detail === "string" ? reason.detail.trim() : "";
          return reply.code(422).send({
            detail: detail
              ? `${detail}；请选择分类后重试，或把答案改成不带工资、厂规的通用话术。`
              : "知识库内容未通过校验：请选择分类后重试。",
          });
        }
        if (response.status !== 201) {
          return reply.code(502).send({ detail: `知识库服务返回 ${response.status}，条目未创建` });
        }
      } catch (error) {
        // 8090 挂了/超时：明确报错，不标 resolved，运营可以重试
        const reason = error instanceof Error ? error.message : String(error);
        return reply.code(502).send({ detail: `知识库服务不可达：${reason}` });
      }

      db.prepare("UPDATE unknown_questions SET status='resolved',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status<>'resolved'").run(id);
      return { success: true, id, status: "resolved", title, kb_title: title };
    },
  );
}
