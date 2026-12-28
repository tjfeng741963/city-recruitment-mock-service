import type { DatabaseSync } from "node:sqlite";
import { insertFlowGraph, normalizeEdges, normalizeNodes, validateGraph } from "./modules/agent/agent-flow.routes.js";
import { saveSharedOpening, validateOpeningGroups, validateSharedOpening, unverifiedOpeningNumbers } from "./modules/agent/shared-opening.js";
import { assertFaqWritable } from "./modules/agent/kb-governance.js";
import { parseInterviewSchedule } from "./modules/recontact/interview-schedule.js";
import { parseRecontactParts } from "./modules/recontact/recontact.js";
import { flowLocationOptions, WORK_LOCATION_KEY } from "./shared/flow-location.js";
import { jobFacts, type Snapshot } from "./template-snapshot.js";
import { normalizeInterviewPoints } from "./shared/position-facts.js";

type LocalAsset = { name: string; reference: string };

export function applySnapshot(db: DatabaseSync, position: number, pack: Snapshot, files: Map<string, LocalAsset>) {
  const job = jobFacts(db, position)!;
  const options = flowLocationOptions(job.data);
  const point = options.find(candidate => candidate.key !== WORK_LOCATION_KEY)!;
  const work = options.find(candidate => candidate.key === WORK_LOCATION_KEY);
  function location(key?: string) {
    const result = key === WORK_LOCATION_KEY ? work : point;
    if (!result) throw new Error("请填写对应工作地点或面试点的详细地址和坐标");
    return result;
  }
  const variables: Record<string, string> = {
    "{岗位}": job.name, "{工资}": String(job.data.wage_text ?? ""), "{公司}": job.company,
    "{面试地址}": point.address, "{工作地址}": String(job.data.work_address || job.data.place || ""),
    "{福利}": String(job.data.welfare_text || ""),
    "{面试时间}": String(normalizeInterviewPoints(job.data.interview_points)[0]?.interview_time || job.data.interview_time || job.data.interview_time_text || ""),
  };
  function render(value: string, appointment = false) {
    return value.replace(/\{(?:岗位|工资|公司|面试地址|工作地址|福利|面试时间)\}/g, key => {
      if (appointment && (key === "{面试时间}" || key === "{面试地址}")) return key;
      if (!variables[key].trim()) throw new Error("目标岗位缺少 " + key);
      return variables[key];
    });
  }
  function asset(name: string) {
    const file = files.get(name);
    if (!file) throw new Error("缺少流程、问答或复聊依赖的素材");
    return file;
  }
  const graph = pack.graph;
  function part(item: typeof graph.opening[number]) {
    const base = { kind: item.kind, delay_ms: item.delay_ms, body: render(item.body),
      media_name: item.media_name ? asset(item.media_name).name : "" };
    if (base.body.length > 2000) throw new Error("替换后的消息超过 2000 字");
    if (item.kind === "location") {
      const { key, ...value } = location(item.interview_point);
      return { ...base, body: JSON.stringify(value), location: value };
    }
    if (item.kind === "favorite_location") {
      return { ...base, interview_point: location(item.interview_point).key, delay_before_ms: item.delay_before_ms };
    }
    return base;
  }
  const shared = new Set(graph.shared);
  const nodes = normalizeNodes(graph.nodes.map(node => ({
    ...node, title: render(node.title), parts: node.parts.map(part),
  })), shared);
  const edges = normalizeEdges(graph.edges.map(edge => ({
    ...edge, condition_value: render(edge.condition_value),
  })), nodes);
  validateGraph(nodes, edges, graph.entry_key);
  const layout = graph.shared.map(key => {
    const node = nodes.find(node => node.node_key === key);
    if (!node) throw new Error("共享开场节点缺失");
    return { key, count: node.parts.length };
  });
  const groups = graph.shared.map(key => nodes.find(node => node.node_key === key)!);
  const opening = groups.length ? groups.flatMap(node => node.parts) : graph.opening.map(part);
  if (groups.length) validateOpeningGroups(groups.filter(group => group.status === "enabled"));
  if (opening.length) {
    validateSharedOpening(db, position, opening);
    saveSharedOpening(db, position, opening);
  }
  for (const node of nodes.filter(node => node.status === "enabled" && !shared.has(node.node_key))) {
    const numbers = unverifiedOpeningNumbers(job.data, node.parts);
    if (numbers.length) throw new Error("节点「" + node.title + "」含未核实数字 " + numbers.join("、"));
  }
  const canvas = { entry_key: graph.entry_key, viewport: graph.viewport, opening_layout: layout };
  const flowId = db.prepare("INSERT INTO agent_flow(position_id,canvas_json,status) VALUES (?,?,'disabled')")
    .run(position, JSON.stringify(canvas)).lastInsertRowid;
  insertFlowGraph(db, Number(flowId), nodes, edges, shared);

  const addFaq = db.prepare(`INSERT INTO kb_faq(scope_level,scope_position_id,question,answer,keywords,media,priority)
    VALUES ('position',?,?,?,?,?,?)`);
  // Knowledge reads equal priorities in descending row order.
  for (const faq of [...pack.faqs].reverse()) {
    const media = faq.media.map(ref => asset(ref).reference);
    assertFaqWritable(db, { status: "enabled", scope_position_id: position, scope_level: "position", media });
    addFaq.run(position, render(faq.question), render(faq.answer), JSON.stringify(faq.keywords.map(word=>render(word))), JSON.stringify(media), faq.priority);
  }
  function messages(parts: typeof pack.rules[number]["parts"]) {
    return parseRecontactParts(db, position, parts.map(part => {
      const value = part.kind === "text" ? render(part.value) : part.kind === "location"
        ? location(part.value).key : asset(part.value).name;
      return { ...part, value };
    }));
  }
  for (const rule of pack.rules) {
    const schedule = rule.schedule && parseInterviewSchedule({
      ...rule.schedule, rounds: rule.schedule.rounds.map(round => ({ ...round, text: render(round.text) })),
    });
    const second = rule.second && { ...rule.second, parts: messages(rule.second.parts) };
    const parts = rule.parts.length ? messages(rule.parts) : [];
    if (!schedule && !parts.length && rule.enabled) throw new Error("启用的复聊缺少消息");
    db.prepare(`INSERT INTO recontact_rules(position_id,stage,enabled,wait_minutes,start_minute,end_minute,parts_json,second_round_json,schedule_json)
      VALUES (?,?,0,?,?,?,?,?,?)`).run(position, rule.stage, rule.wait_minutes, rule.start_minute, rule.end_minute,
        JSON.stringify(parts), second ? JSON.stringify(second) : null, schedule ? JSON.stringify(schedule) : null);
  }
  for (const template of pack.manual) {
    db.prepare("INSERT INTO recontact_templates(position_id,name,parts_json) VALUES (?,?,?)")
      .run(position, render(template.name), JSON.stringify(messages(template.parts)));
  }
  if (pack.reminder) {
    const message = render(pack.reminder.message);
    if (message.length > 2000) throw new Error("开场复聊超过 2000 字");
    // A live reminder requires a newly confirmed device, account and opening version.
    db.prepare(`INSERT INTO recontact_opening_rules(position_id,device_code,account_id,opening_version,enabled_at,wait_minutes,message)
      VALUES (?,'','','',0,?,?)`).run(position, pack.reminder.wait_minutes, message);
  }
  return render;
}
