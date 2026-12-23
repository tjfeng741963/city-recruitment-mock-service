import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { parsePagination } from "../../shared/pagination.js";
import { serializeCity, serializeFactory, serializeServicePosition } from "../../shared/response-serializers.js";
import { applyCityDefaultsToPosition, normalizePositionFacts } from "../../shared/position-facts.js";
import { validateInterviewExtraSlots } from "../../shared/interview-extra-slots.js";
import { prepareFavoriteTitles } from "../../shared/favorite-location.js";
import { parseDeviceData, resolveDevicePosition } from "../../shared/device-factories.js";
import { replyModeRow } from "../dify/reply-mode-transition.js";
import { canAccessCity, cityConstraint, getUserScope, type UserScope } from "../../auth/user-scopes.js";
import { checkPositionFactory } from "./position-factory.routes.js";

function mergePositionData(raw: string, body: Record<string, unknown>): Record<string, unknown> {
  const object = (value: unknown): Record<string, unknown> =>
    value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  let current: Record<string, unknown> = {};
  try { current = object(JSON.parse(raw)); } catch { /* No recoverable stored fields. */ }
  // 旧导入可能多包一层 data_json。更新表单字段时保留未展示的岗位事实和媒体，
  // 同时让新提交的字段覆盖旧值，不能让旧嵌套内容反过来盖住本次保存。
  const merged = { ...current, ...object(current.data_json), ...body, ...object(body.data_json) };
  delete merged.data_json;
  return merged;
}

function list(db: DatabaseSync, table: string, query: Record<string, unknown>, serialize: (row: Record<string, unknown>) => Record<string, unknown>, where = "", args: Array<string | number | null> = [], scopeFilter?: { sql: string; values: number[] }) {
  const { page, pageSize, offset } = parsePagination(query);
  const scopeSql = scopeFilter?.sql ?? "";
  const fullWhere = where ? `${where}${scopeSql}` : scopeSql ? ` WHERE 1=1${scopeSql}` : "";
  const values = [...args, ...(scopeFilter?.values ?? [])];
  const total = (db.prepare(`SELECT COUNT(*) AS count FROM ${table}${fullWhere}`).get(...values) as { count: number }).count;
  const rows = db.prepare(`SELECT * FROM ${table}${fullWhere} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...values, pageSize, offset) as Array<Record<string, unknown>>;
  // The target's list envelope is exactly {items, total}; echoing page/page_size
  // is a parity divergence (verified against /cities, /factories, /service-positions).
  return { items: rows.map(serialize), total };
}

export async function registerCoreRoutes(app: FastifyInstance, db: DatabaseSync) {
  const scopeFor = (auth: NonNullable<import("fastify").FastifyRequest["auth"]>) => getUserScope(db, auth);
  const denyCityWrite = (scope: UserScope, cityId: number, reply: import("fastify").FastifyReply) => canAccessCity(scope, cityId) ? null : reply.code(403).send({ detail: "无权访问该城市" });

  // 城市招聘状态推导（2026-11-17 用户定论：不给人手改，按有的来）。
  // 已确认回复来源的接待岗位启用时，对应城市为招聘中。
  // → 岗位所属城市 = 招聘中（active）；没有设备绑定的城市 = 已停止（inactive）。
  // 推导结果回写 recruitment_status——前端展示、状态筛选、数据库三者永远一致。
  const syncCityRecruitmentStatus = () => {
    const devices = db.prepare("SELECT data_json FROM agent_devices WHERE status='enabled'").all() as Array<{ data_json: string }>;
    const boundPids = new Set(devices.map(row => {
      const data = parseDeviceData(row.data_json);
      const provider = replyModeRow(db, String(data.device_code ?? ""))?.effective ?? data.reply_provider;
      return resolveDevicePosition(db, data, provider);
    }));
    const recruitingCityIds = new Set<number>();
    for (const pid of boundPids) {
      const pos = db.prepare("SELECT city_id FROM service_positions WHERE id=? AND status='enabled'").get(pid) as
        | { city_id: number | null }
        | undefined;
      if (pos?.city_id) recruitingCityIds.add(Number(pos.city_id));
    }
    for (const city of db.prepare("SELECT id FROM cities").all() as Array<{ id: number }>) {
      const next = recruitingCityIds.has(Number(city.id)) ? "active" : "inactive";
      db.prepare(
        "UPDATE cities SET recruitment_status=? WHERE id=? AND recruitment_status<>?",
      ).run(next, city.id, next);
    }
  };
  app.get<{ Querystring: Record<string, unknown> }>("/api/v1/cities", async (request) => {
    syncCityRecruitmentStatus();
    const where = request.query.status ? " WHERE recruitment_status=?" : "";
    const args = request.query.status ? [String(request.query.status)] : [];
    return list(db, "cities", request.query, serializeCity, where, args, cityConstraint(scopeFor(request.auth!), "id"));
  });
  app.get<{ Params: { id: string } }>("/api/v1/cities/:id", async (request, reply) => {
    syncCityRecruitmentStatus();
    const id = Number(request.params.id);
    const row = db.prepare("SELECT * FROM cities WHERE id=?").get(id) as Record<string, unknown> | undefined;
    if (!row || !canAccessCity(scopeFor(request.auth!), id)) return reply.code(404).send({ detail: "城市不存在" });
    return serializeCity(row);
  });
  app.post<{ Body: Record<string, unknown> }>("/api/v1/cities", async (request, reply) => {
    if (request.auth?.role !== "admin") return reply.code(403).send({ detail: "无权创建城市" });
    if (!request.body?.city_name) return reply.code(422).send({ detail: "城市名称不能为空" });
    const result = db.prepare("INSERT INTO cities(city_name,province,recruitment_status,data_json) VALUES (?,?,?,?)").run(String(request.body.city_name), String(request.body.province ?? ""), String(request.body.recruitment_status ?? "enabled"), JSON.stringify(request.body));
    return serializeCity(db.prepare("SELECT * FROM cities WHERE id=?").get(Number(result.lastInsertRowid)) as Record<string, unknown>);
  });
  app.patch<{ Params: { id: string }; Body: Record<string, unknown> }>("/api/v1/cities/:id", async (request, reply) => {
    const id = Number(request.params.id);
    const before = db.prepare("SELECT * FROM cities WHERE id=?").get(id) as Record<string, unknown> | undefined;
    if (!before || denyCityWrite(scopeFor(request.auth!), id, reply)) return reply.sent ? reply : reply.code(404).send({ detail: "城市不存在" });

    const body = request.body;
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some(key => !["city_name", "province", "districts"].includes(key))) {
      return reply.code(422).send({ detail: "这里只能保存城市名称、省份和区县" });
    }
    const { city_name, province, districts } = body;
    if (("city_name" in body && (typeof city_name !== "string" || !city_name.trim() || city_name.trim().length > 30)) ||
        ("province" in body && (typeof province !== "string" || province.trim().length > 30)) ||
        ("districts" in body && (!Array.isArray(districts) || districts.some(value => typeof value !== "string")))) {
      return reply.code(422).send({ detail: "请核对城市名称、省份和区县格式" });
    }

    const name = typeof city_name === "string" ? city_name.trim() : null;
    const provinceName = typeof province === "string" ? province.trim() : null;
    const patch: Record<string, unknown> = {};
    if (name !== null) patch.city_name = name;
    if (provinceName !== null) patch.province = provinceName;
    if (Array.isArray(districts)) patch.districts = [...new Set(districts.map(value => value.trim()).filter(Boolean))];
    if (!Object.keys(patch).length) return serializeCity(before);

    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("INSERT INTO city_history(city_id,snapshot_json) VALUES (?,?)").run(id, JSON.stringify(before));
      const updated = db.prepare(
        "UPDATE cities SET city_name=COALESCE(?,city_name),province=COALESCE(?,province),data_json=json_patch(data_json,?),updated_at=CURRENT_TIMESTAMP WHERE id=? RETURNING *",
      ).get(name, provinceName, JSON.stringify(patch), id) as Record<string, unknown>;
      db.exec("COMMIT");
      return serializeCity(updated);
    } catch (error) {
      db.exec("ROLLBACK");
      if (error instanceof Error && error.message.includes("UNIQUE constraint")) {
        return reply.code(409).send({ detail: "城市名称已存在" });
      }
      throw error;
    }
  });
  app.put<{ Params: { id: string }; Body: Record<string, unknown> }>("/api/v1/cities/:id", async (request, reply) => {
    const id = Number(request.params.id);
    const before = db.prepare("SELECT * FROM cities WHERE id=?").get(id);
    if (!before || denyCityWrite(scopeFor(request.auth!), id, reply)) return reply.sent ? reply : reply.code(404).send({ detail: "城市不存在" });
    db.prepare("INSERT INTO city_history(city_id,snapshot_json) VALUES (?,?)").run(id, JSON.stringify(before));
    const result = db.prepare("UPDATE cities SET city_name=COALESCE(?,city_name),province=COALESCE(?,province),data_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(typeof request.body?.city_name === "string" ? request.body.city_name : null, typeof request.body?.province === "string" ? request.body.province : null, JSON.stringify(request.body ?? {}), id);
    return result.changes ? serializeCity(db.prepare("SELECT * FROM cities WHERE id=?").get(id) as Record<string, unknown>) : reply.code(404).send({ detail: "城市不存在" });
  });
  // The target rejects a non-admin delete with 403 before any lookup.
  app.delete<{ Params: { id: string } }>("/api/v1/cities/:id", async (request, reply) => {
    if (request.auth?.role !== "admin") return reply.code(403).send({ detail: "无权删除该城市" });
    const id = Number(request.params.id);
    const inUse = (db.prepare("SELECT COUNT(*) c FROM factories WHERE city_id=?").get(id) as { c: number }).c;
    if (inUse > 0) {
      return reply.code(409).send({
        detail: `该城市下还有 ${inUse} 个工厂，请先删除或转移这些工厂`,
        blocking: { factories: inUse },
      });
    }
    // 外键还可能被岗位/招聘员等表拦住。直接抛会让用户看到 500，
    // 换成可读的 409——"有关联数据"和"服务器错误"是完全不同的信息。
    try {
      const result = db.prepare("DELETE FROM cities WHERE id=?").run(id);
      return result.changes ? { success: true } : reply.code(404).send({ detail: "City not found" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("FOREIGN KEY")) {
        return reply.code(409).send({ detail: "该城市仍被岗位或其他数据引用，无法删除" });
      }
      throw error;
    }
  });
  app.patch<{ Params: { id: string }; Body: { recruitment_status?: string } }>(
    "/api/v1/cities/:id/status",
    async (request, reply) => {
      // 2026-11-17 用户定论：招聘状态由设备绑定自动推导（syncCityRecruitmentStatus），
      // 不支持手动修改——设备绑定岗位的城市=招聘中，其余=已停止。
      return reply.code(422).send({
        detail: "招聘状态由设备绑定自动判定（设备绑定岗位的城市=招聘中），不支持手动修改",
      });
    },
  );
  // City-factory relations live on factories.city_id. The target 404s with
  // "City not found" for a missing or inaccessible city before listing.
  const cityExists = (id: number) => Boolean(db.prepare("SELECT id FROM cities WHERE id=?").get(id));
  app.get<{ Params: { id: string } }>("/api/v1/cities/:id/factories", async (request, reply) => {
    const cityId = Number(request.params.id);
    if (!cityExists(cityId) || !canAccessCity(scopeFor(request.auth!), cityId)) return reply.code(404).send({ detail: "City not found" });
    const rows = db.prepare("SELECT * FROM factories WHERE city_id=? ORDER BY id DESC").all(cityId) as Array<Record<string, unknown>>;
    return { items: rows.map(serializeFactory), total: rows.length };
  });
  app.put<{ Params: { id: string; factoryId: string } }>("/api/v1/cities/:id/factories/:factoryId", async (request, reply) => {
    const cityId = Number(request.params.id);
    if (!cityExists(cityId)) return reply.code(404).send({ detail: "City not found" });
    if (denyCityWrite(scopeFor(request.auth!), cityId, reply)) return reply;
    const result = db.prepare("UPDATE factories SET city_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(cityId, Number(request.params.factoryId));
    return result.changes ? { success: true } : reply.code(404).send({ detail: "City not found" });
  });
  app.delete<{ Params: { id: string; factoryId: string } }>("/api/v1/cities/:id/factories/:factoryId", async (request, reply) => {
    const cityId = Number(request.params.id);
    if (!cityExists(cityId)) return reply.code(404).send({ detail: "City not found" });
    if (denyCityWrite(scopeFor(request.auth!), cityId, reply)) return reply;
    const result = db.prepare("UPDATE factories SET city_id=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=? AND city_id=?").run(Number(request.params.factoryId), cityId);
    return result.changes ? { success: true } : reply.code(404).send({ detail: "City not found" });
  });
  // Linking a factory to a city is the same store as PUT/DELETE above: factories.city_id.
  app.post<{ Params: { id: string }; Body: { factory_id?: number } }>("/api/v1/cities/:id/factories", async (request, reply) => {
    const cityId = Number(request.params.id);
    if (!cityExists(cityId)) return reply.code(404).send({ detail: "City not found" });
    if (denyCityWrite(scopeFor(request.auth!), cityId, reply)) return reply;
    const result = db.prepare("UPDATE factories SET city_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(cityId, Number(request.body?.factory_id));
    return result.changes ? { success: true } : reply.code(404).send({ detail: "工厂不存在" });
  });
  app.get<{ Querystring: Record<string, unknown> }>("/api/v1/factories", async (request) => {
    const cityId = Number(request.query.city_id);
    const where = Number.isSafeInteger(cityId) && cityId > 0 ? " WHERE city_id=?" : "";
    const args = where ? [cityId] : [];
    return list(db, "factories", request.query, serializeFactory, where, args, cityConstraint(scopeFor(request.auth!), "city_id"));
  });
  app.get<{ Params: { id: string } }>("/api/v1/factories/:id", async (request, reply) => { const row = db.prepare("SELECT * FROM factories WHERE id=?").get(Number(request.params.id)) as (Record<string, unknown> & { city_id: number }) | undefined; return row && canAccessCity(scopeFor(request.auth!), Number(row.city_id)) ? serializeFactory(row) : reply.code(404).send({ detail: "工厂不存在" }); });
  app.post<{ Body: Record<string, unknown> }>("/api/v1/factories", async (request, reply) => { const cityId = typeof request.body?.city_id === "number" ? request.body.city_id : null; if (cityId === null || denyCityWrite(scopeFor(request.auth!), cityId, reply)) return reply.sent ? reply : reply.code(422).send({ detail: "city_id is required" }); const row = db.prepare("INSERT INTO factories(factory_name,city_id,data_json) VALUES (?,?,?) RETURNING *").get(String(request.body?.factory_name ?? request.body?.name ?? "本地工厂"), cityId, JSON.stringify(request.body ?? {})) as Record<string, unknown>; return serializeFactory(row); });
  app.put<{ Params: { id: string }; Body: Record<string, unknown> }>("/api/v1/factories/:id", async (request, reply) => { const id = Number(request.params.id); const current = db.prepare("SELECT city_id FROM factories WHERE id=?").get(id) as { city_id: number } | undefined; if (!current || denyCityWrite(scopeFor(request.auth!), Number(current.city_id), reply)) return reply.sent ? reply : reply.code(404).send({ detail: "工厂不存在" }); const cityId = typeof request.body?.city_id === "number" ? request.body.city_id : Number(current.city_id); if (denyCityWrite(scopeFor(request.auth!), cityId, reply)) return reply; const name = request.body?.factory_name ?? request.body?.name; const result = db.prepare("UPDATE factories SET factory_name=COALESCE(?,factory_name),city_id=COALESCE(?,city_id),data_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(typeof name === "string" ? name : null, typeof request.body?.city_id === "number" ? request.body.city_id : null, JSON.stringify(request.body ?? {}), id); return result.changes ? serializeFactory(db.prepare("SELECT * FROM factories WHERE id=?").get(id) as Record<string, unknown>) : reply.code(404).send({ detail: "工厂不存在" }); });
  app.delete<{ Params: { id: string } }>("/api/v1/factories/:id", async (request, reply) => {
    const id = Number(request.params.id);
    const row = db.prepare("SELECT city_id FROM factories WHERE id=?").get(id) as { city_id: number } | undefined;
    if (!row) return reply.code(404).send({ detail: "工厂不存在" });
    if (denyCityWrite(scopeFor(request.auth!), Number(row.city_id), reply)) return reply;
    // 岗位/招聘记录引用工厂时外键会拦，给可读的 409 而不是 500
    try {
      db.prepare("DELETE FROM factories WHERE id=?").run(id);
      return { success: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("FOREIGN KEY")) {
        return reply.code(409).send({ detail: "该工厂下还有岗位或关联数据，无法删除" });
      }
      throw error;
    }
  });
  app.get<{ Querystring: Record<string, unknown> }>("/api/v1/service-positions", async (request) => {
    const city = request.query.city_name;
    return list(db, "service_positions", request.query, serializeServicePosition, typeof city === "string" ? " WHERE city_id=(SELECT id FROM cities WHERE city_name=?)" : "", typeof city === "string" ? [city] : [], cityConstraint(scopeFor(request.auth!), "city_id"));
  });
  app.get<{ Params: { id: string } }>("/api/v1/service-positions/:id", async (request, reply) => { const row = db.prepare("SELECT * FROM service_positions WHERE id=?").get(Number(request.params.id)) as (Record<string, unknown> & { city_id: number }) | undefined; return row && canAccessCity(scopeFor(request.auth!), Number(row.city_id)) ? serializeServicePosition(row) : reply.code(404).send({ detail: "岗位不存在" }); });
  app.post<{ Body: Record<string, unknown> }>("/api/v1/service-positions", async (request, reply) => {
    const cityId = typeof request.body?.city_id === "number" ? request.body.city_id : null;
    if (cityId === null || denyCityWrite(scopeFor(request.auth!), cityId, reply)) return reply.sent ? reply : reply.code(422).send({ detail: "city_id is required" });
    const cityRow = db.prepare("SELECT city_name,data_json FROM cities WHERE id=?").get(cityId) as { city_name: string; data_json: string } | undefined;
    const cityData = cityRow ? JSON.parse(cityRow.data_json || "{}") as Record<string, unknown> : {};
    const positionData = normalizePositionFacts(applyCityDefaultsToPosition({ ...cityData, city_name: cityRow?.city_name ?? "" }, request.body ?? {}));
    const assignment = checkPositionFactory(db, cityId, request.body?.factory_id ?? null);
    if ("error" in assignment) return reply.code(422).send({ detail: assignment.error });
    positionData.factory_id = assignment.id;
    if (!String(positionData.store_name ?? "").trim() && assignment.name) positionData.store_name = assignment.name;
    const favoriteError = prepareFavoriteTitles(positionData);
    if (favoriteError) return reply.code(422).send({ detail: favoriteError });
    const extraSlotError = validateInterviewExtraSlots(positionData);
    if (extraSlotError) return reply.code(422).send({ detail: extraSlotError });
    const status = positionData.is_active === false ? "disabled" : "enabled";
    const row = db.prepare("INSERT INTO service_positions(position_name,factory_id,city_id,status,data_json) VALUES (?,?,?,?,?) RETURNING *")
      .get(String(positionData.position_name ?? positionData.name ?? "本地岗位"), assignment.id, cityId, status, JSON.stringify(positionData)) as Record<string, unknown>;
    return serializeServicePosition(row);
  });
  app.put<{ Params: { id: string }; Body: Record<string, unknown> }>("/api/v1/service-positions/:id", async (request, reply) => {
    const id = Number(request.params.id);
    const current = db.prepare("SELECT city_id,factory_id,data_json FROM service_positions WHERE id=?").get(id) as { city_id: number; factory_id: number | null; data_json: string } | undefined;
    if (!current || denyCityWrite(scopeFor(request.auth!), Number(current.city_id), reply)) return reply.sent ? reply : reply.code(404).send({ detail: "岗位不存在" });
    const body = request.body ?? {};
    const cityId = typeof body.city_id === "number" ? body.city_id : Number(current.city_id);
    if (denyCityWrite(scopeFor(request.auth!), cityId, reply)) return reply;
    const name = body.position_name ?? body.name;
    const positionData = normalizePositionFacts(mergePositionData(current.data_json, body));
    let factoryId = current.factory_id;
    const submittedFactoryId = Object.hasOwn(body, "factory_id") ? body.factory_id : factoryId;
    if (submittedFactoryId !== factoryId || (factoryId !== null && cityId !== current.city_id)) {
      const assignment = checkPositionFactory(db, cityId, submittedFactoryId);
      if ("error" in assignment) return reply.code(422).send({ detail: assignment.error });
      const previousFactory = db.prepare("SELECT factory_name FROM factories WHERE id=?").get(factoryId) as { factory_name: string } | undefined;
      const storeName = String(positionData.store_name ?? "").trim();
      if (!storeName || storeName === previousFactory?.factory_name) positionData.store_name = assignment.name;
      factoryId = assignment.id;
    }
    positionData.factory_id = factoryId;
    const nested = body.data_json;
    const updatesPoints = Object.hasOwn(body, "interview_points")
      || (nested !== null && typeof nested === "object" && Object.hasOwn(nested, "interview_points"));
    const favoriteError = updatesPoints ? prepareFavoriteTitles(positionData) : undefined;
    if (favoriteError) return reply.code(422).send({ detail: favoriteError });
    const extraSlotError = validateInterviewExtraSlots(positionData);
    if (extraSlotError) return reply.code(422).send({ detail: extraSlotError });
    const status = typeof body.is_active === "boolean" ? (body.is_active ? "enabled" : "disabled")
      : typeof body.status === "string" ? body.status : null;
    const result = db.prepare("UPDATE service_positions SET position_name=COALESCE(?,position_name),factory_id=?,city_id=COALESCE(?,city_id),status=COALESCE(?,status),data_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(
      typeof name === "string" ? name : null,
      factoryId,
      typeof body.city_id === "number" ? body.city_id : null,
      status, JSON.stringify(positionData), id,
    );
    return result.changes ? serializeServicePosition(db.prepare("SELECT * FROM service_positions WHERE id=?").get(id) as Record<string, unknown>) : reply.code(404).send({ detail: "岗位不存在" });
  });
  app.delete<{ Params: { id: string } }>("/api/v1/service-positions/:id", async (request, reply) => { const id = Number(request.params.id); const row = db.prepare("SELECT city_id FROM service_positions WHERE id=?").get(id) as { city_id: number } | undefined; if (!row) return reply.code(404).send({ detail: "岗位不存在" }); if (denyCityWrite(scopeFor(request.auth!), Number(row.city_id), reply)) return reply; db.prepare("DELETE FROM service_positions WHERE id=?").run(id); return { success: true }; });
  app.put<{ Params: { id: string } }>("/api/v1/service-positions/:id/toggle-featured", async (request, reply) => { const id = Number(request.params.id); const current = db.prepare("SELECT city_id FROM service_positions WHERE id=?").get(id) as { city_id: number } | undefined; if (!current || denyCityWrite(scopeFor(request.auth!), Number(current.city_id), reply)) return reply.sent ? reply : reply.code(404).send({ detail: "岗位不存在" }); const result = db.prepare("UPDATE service_positions SET featured=1-featured,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(id); return result.changes ? serializeServicePosition(db.prepare("SELECT * FROM service_positions WHERE id=?").get(id) as Record<string, unknown>) : reply.code(404).send({ detail: "岗位不存在" }); });
  // Target 404s when the parent position is missing and counts the real total.
  app.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>("/api/v1/service-positions/:id/holidays", async (request, reply) => {
    const positionId = Number(request.params.id);
    const position = db.prepare("SELECT city_id FROM service_positions WHERE id=?").get(positionId) as { city_id: number } | undefined;
    if (!position || !canAccessCity(scopeFor(request.auth!), Number(position.city_id))) return reply.code(404).send({ detail: "Service position not found" });
    const rows = db.prepare("SELECT * FROM service_position_holidays WHERE position_id=? ORDER BY holiday_date").all(positionId);
    return { items: rows, total: rows.length };
  });
  app.post<{ Params: { id: string }; Body: Record<string, unknown> }>("/api/v1/service-positions/:id/holidays", async (request, reply) => { const positionId = Number(request.params.id); const position = db.prepare("SELECT city_id FROM service_positions WHERE id=?").get(positionId) as { city_id: number } | undefined; if (!position || !canAccessCity(scopeFor(request.auth!), Number(position.city_id))) return reply.code(404).send({ detail: "Service position not found" }); return db.prepare("INSERT INTO service_position_holidays(position_id,holiday_date,label,is_active,data_json) VALUES (?,?,?,?,?) RETURNING *").get(positionId, String(request.body?.holiday_date ?? request.body?.date ?? ""), String(request.body?.label ?? ""), request.body?.is_active === false ? 0 : 1, JSON.stringify(request.body ?? {})); });
  app.put<{ Params: { id: string; holidayId: string }; Body: Record<string, unknown> }>("/api/v1/service-positions/:id/holidays/:holidayId", async (request, reply) => { const position = db.prepare("SELECT city_id FROM service_positions WHERE id=?").get(Number(request.params.id)) as { city_id: number } | undefined; if (!position || !canAccessCity(scopeFor(request.auth!), Number(position.city_id))) return reply.code(404).send({ detail: "Service position not found" }); const result = db.prepare("UPDATE service_position_holidays SET holiday_date=COALESCE(?,holiday_date),label=COALESCE(?,label),is_active=COALESCE(?,is_active),data_json=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND position_id=?").run(typeof request.body?.holiday_date === "string" ? request.body.holiday_date : null, typeof request.body?.label === "string" ? request.body.label : null, typeof request.body?.is_active === "boolean" ? (request.body.is_active ? 1 : 0) : null, JSON.stringify(request.body ?? {}), Number(request.params.holidayId), Number(request.params.id)); return result.changes ? db.prepare("SELECT * FROM service_position_holidays WHERE id=?").get(Number(request.params.holidayId)) : reply.code(404).send({ detail: "假期记录不存在" }); });
  app.delete<{ Params: { id: string; holidayId: string } }>("/api/v1/service-positions/:id/holidays/:holidayId", async (request, reply) => {
    const position = db.prepare("SELECT city_id FROM service_positions WHERE id=?").get(Number(request.params.id)) as { city_id: number } | undefined;
    if (!position || !canAccessCity(scopeFor(request.auth!), Number(position.city_id))) return reply.code(404).send({ detail: "Service position not found" });
    const result = db.prepare("DELETE FROM service_position_holidays WHERE id=? AND position_id=?").run(Number(request.params.holidayId), Number(request.params.id));
    return result.changes ? { success: true } : reply.code(404).send({ detail: "Service position not found" });
  });
}
