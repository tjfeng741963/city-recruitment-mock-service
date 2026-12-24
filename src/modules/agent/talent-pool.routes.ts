import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { deviceConstraint, getUserScope, type UserScope } from "../../auth/user-scopes.js";
import type { EnterpriseDirectory } from "../../enterprise.js";

type Search = { enterprise_id?: number; keyword?: string; factory?: string; page?: number; page_size?: number };
type Person = { name: string; phone: string; history: string };

function readPage(db: DatabaseSync, scope: UserScope, filters: Search, offset: number, count: number) {
  const devices = deviceConstraint(scope, "device_code");
  const keyword = filters.keyword?.trim() ?? "";
  const factory = filters.factory?.trim() ?? "";
  const where = `WHERE 1=1 ${devices.sql}`;
  const values = [...devices.values];
  const factories = db.prepare(`SELECT DISTINCT factory FROM talent_registrations ${where}`).all(...values);
  const query = `FROM talent_registrations ${where}
    AND (instr(name, ?) > 0 OR instr(phone, ?) > 0) AND (?='' OR factory=?)`;
  values.push(keyword, keyword, factory, factory);
  const total = Number(db.prepare(`SELECT count(*) AS n FROM (SELECT 1 ${query} GROUP BY phone,name)`).get(...values)?.n);
  if (count === 0 || total <= offset) return { factories, total, people: [] };

  // Scope before grouping so a second device cannot contribute hidden employment history.
  const people = db.prepare(`WITH visits AS (
    SELECT name, phone, factory, interview_date, max(collected_at) AS collected_at,
      max(interview_date) OVER (PARTITION BY phone, name, factory) AS last_date
    ${query} GROUP BY phone, name, factory, interview_date
  )
  SELECT name, phone, json_group_array(json_object('factory',factory,'interview_date',interview_date,
    'collected_at',collected_at) ORDER BY collected_at DESC, interview_date DESC, factory) AS history
  FROM visits WHERE interview_date<>'' OR last_date=''
  GROUP BY phone,name ORDER BY max(collected_at) DESC, name, phone LIMIT ? OFFSET ?`)
    .all(...values, count, offset) as Person[];
  return { factories, total, people };
}

export function registerTalentPool(app: FastifyInstance, db: DatabaseSync, directory?: EnterpriseDirectory) {
  // Keep names and phone queries out of request URLs and access logs.
  app.post<{ Body: Search }>("/api/v1/agent/talent/search", {
    schema: { body: { type: "object", properties: {
      enterprise_id: { type: "integer", minimum: 0 },
      keyword: { type: "string", maxLength: 80 },
      factory: { type: "string", maxLength: 256 },
      page: { type: "integer", minimum: 1, maximum: 10000000 },
      page_size: { type: "integer", minimum: 1, maximum: 100 },
    } } },
  }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const scope = getUserScope(db, request.auth!);
    const platform = !!directory && scope.isAdmin;
    const filters = request.body;
    if (!platform && filters.enterprise_id !== undefined)
      return reply.code(403).send({ detail: "仅平台管理员可选择来源企业" });

    const local = { id: 0, name: "原内测业务库", slug: "", database: () => db };
    const sources = platform ? [...directory.talentSources(), local] : [local];
    const selected = filters.enterprise_id;
    if (selected !== undefined && !sources.some(source => source.id === selected))
      return reply.code(404).send({ detail: "来源企业不存在" });

    const size = filters.page_size ?? 30;
    const start = ((filters.page ?? 1) - 1) * size;
    const items = [];
    const factories = new Set<string>();
    const unavailable: string[] = [];
    let total = 0;
    for (const source of sources) {
      if (selected !== undefined && source.id !== selected) continue;
      try {
        const result = readPage(source.database(), scope, filters, Math.max(0, start - total), size - items.length);
        for (const row of result.factories) factories.add(String(row.factory));
        for (const row of result.people) {
          items.push({
            ...(platform && { enterprise_id: source.id }),
            name: row.name, phone: row.phone, history: JSON.parse(row.history),
          });
        }
        total += result.total;
      } catch (error) {
        if (!platform) throw error;
        unavailable.push(source.name);
      }
    }
    return {
      items, total, factories: [...factories].sort((a,b) => a.localeCompare(b, "zh-CN")),
      ...(platform && { sources: sources.map(({ id, name, slug }) => ({ id, name, slug })), unavailable }),
    };
  });
}
