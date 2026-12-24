import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { deviceConstraint, getUserScope, type UserScope } from "../../auth/user-scopes.js";
import type { EnterpriseDirectory } from "../../enterprise.js";
import { isDirectRecipient } from "../messaging/recipient-binding.js";
import { talentEvidence, type TalentRow } from "./talent-evidence.js";

type Search = {
  enterprise_id?: number; view?: "all" | "issues"; keyword?: string; factory?: string;
  page?: number; page_size?: number;
};

// Only an exact, current snapshot can carry live interview and delivery state.
// Incomplete sources remain separate, even when they share a name or a draft.
function scopedRecords(db: DatabaseSync, scope: UserScope) {
  const devices = deviceConstraint(scope, "device_code");
  return db.prepare(`WITH inputs AS MATERIALIZED (
    SELECT * FROM talent_sources WHERE (valid_name OR phone<>'' OR confirmed OR interview_date<>''
      OR (kind='candidate_events' AND outcome IN ('invited','checked_in'))) ${devices.sql}
  ), records AS (
    SELECT r.name,r.phone,r.factory,r.interview_date,r.device_code,r.collected_at,r.source_key,
      i.kind,i.source_row,i.position_id,i.session,i.account,i.conversation_row,i.interview_time,
      i.confirmed,i.outcome,i.command_id,1 valid_name,1 valid_phone,1 valid_factory
    FROM (SELECT * FROM talent_registrations WHERE 1=1 ${devices.sql}) r
    LEFT JOIN inputs i USING (source_key,device_code,name,phone,factory,interview_date)
    UNION ALL
    SELECT name,phone,factory,interview_date,device_code,collected_at,source_key,kind,source_row,
      position_id,session,account,conversation_row,interview_time,confirmed,outcome,command_id,
      valid_name,valid_phone,valid_factory FROM inputs
      WHERE NOT (valid_name AND valid_phone AND valid_factory)
  )
  SELECT r.*,c.account_id,c.customer_id,c.id chat_id,c.tenant_id
  FROM records r LEFT JOIN agent_conversations c ON c.id=(
    SELECT min(x.id) FROM agent_conversations x
    WHERE x.device_code=r.device_code AND r.device_code<>'' AND x.external_conversation_id=r.session
      AND (r.conversation_row IS NULL OR x.id=r.conversation_row)
      AND (r.account='' OR x.account_id=r.account)
    HAVING count(*)=1
  ) ORDER BY r.collected_at DESC,r.interview_date DESC,r.factory,r.source_key,r.kind`)
    .all(...devices.values, ...devices.values) as TalentRow[];
}

function conflicts(rows: TalentRow[]) {
  const names = new Map<string, string>();
  const phones = new Map<string, string>();
  for (const row of rows) {
    if (!row.valid_name || !row.valid_phone) continue;
    const { name, phone } = row;
    names.set(name, names.has(name) && names.get(name) !== phone ? "" : phone);
    phones.set(phone, phones.has(phone) && phones.get(phone) !== name ? "" : name);
  }
  return (row: TalentRow) => {
    const issues: string[] = [];
    if (!row.valid_name) issues.push("缺姓名");
    if (!row.valid_phone) issues.push(row.phone ? "手机号无效" : "缺手机号");
    if (!row.valid_factory) issues.push("缺面试工厂");
    if (row.valid_name && row.valid_phone) {
      if (phones.get(row.phone) === "") issues.push("同手机号多个姓名");
      if (names.get(row.name) === "") issues.push("同名不同手机号");
    }
    if (!row.device_code || (row.kind && !row.chat_id)) {
      issues.push("企微账号待核实");
    }
    return issues;
  };
}

function summarize(db: DatabaseSync, rows: TalentRow[], issues: string[]) {
  const { name, phone } = rows[0];
  const dated = new Set(rows.filter(row => row.interview_date).map(row => row.factory));
  const seen = new Set<string>();
  const history = [];
  for (const { factory, interview_date, collected_at } of rows) {
    const visit = JSON.stringify([factory, interview_date]);
    if (seen.has(visit) || (!interview_date && dated.has(factory))) continue;
    seen.add(visit);
    history.push({factory, interview_date, collected_at});
  }
  return { name, phone, history, issues, records: rows.map(row => talentEvidence(db, row)) };
}

function readPage(db: DatabaseSync, scope: UserScope, filters: Search, offset: number, count: number) {
  const keyword = filters.keyword?.trim() ?? "";
  const factory = filters.factory?.trim() ?? "";
  const rows = scopedRecords(db, scope);
  const issuesFor = conflicts(rows);
  const grouped = new Map<string, {rows: TalentRow[]; issues: Set<string>}>();
  const factories = new Set<string>();
  for (const row of rows) {
    if (!isDirectRecipient(row.account_id, row.session)) row.chat_id = null;
    const complete = row.valid_name && row.valid_phone && row.valid_factory;
    if (!complete && filters.view !== "issues") continue;
    if (row.valid_factory) factories.add(row.factory);
    if (factory && row.factory !== factory) continue;
    if (!row.name.includes(keyword) && !row.phone.includes(keyword)) continue;
    const key = complete ? JSON.stringify([row.name,row.phone]) : String(grouped.size);
    const group = grouped.get(key) ?? {rows: [], issues: new Set<string>()};
    group.rows.push(row);
    for (const issue of issuesFor(row)) group.issues.add(issue);
    grouped.set(key, group);
  }
  const visible = [...grouped.values()].filter(group => filters.view !== "issues" || group.issues.size);
  visible.sort((a, b) => {
    const first = a.rows[0], second = b.rows[0];
    return (second.collected_at || "").localeCompare(first.collected_at || "")
      || first.name.localeCompare(second.name,"zh-CN") || first.phone.localeCompare(second.phone);
  });
  const people = visible.slice(offset, offset + count).map(group => summarize(db, group.rows, [...group.issues]));
  return { factories, total: visible.length, people };
}

export function registerTalentPool(app: FastifyInstance, db: DatabaseSync, directory?: EnterpriseDirectory) {
  // Keep names and phone queries out of request URLs and access logs.
  app.post<{ Body: Search }>("/api/v1/agent/talent/search", {
    schema: { body: { type: "object", properties: {
      view: { type: "string", enum: ["all", "issues"] },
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
        for (const item of result.factories) factories.add(item);
        for (const row of result.people) {
          items.push({
            ...(platform && { enterprise_id: source.id }),
            ...row,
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
