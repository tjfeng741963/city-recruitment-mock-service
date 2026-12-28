import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { archiveNoticeCompany } from "./modules/agent/archive-notify.js";
import { readFlow } from "./modules/agent/agent-flow.routes.js";
import { listOf } from "./modules/agent/kb-governance.js";
import { sharedOpeningParts } from "./modules/agent/shared-opening.js";
import { parseInterviewSchedule } from "./modules/recontact/interview-schedule.js";
import { parseDeviceData } from "./shared/device-factories.js";
import { WORK_LOCATION_KEY, flowLocationOptions } from "./shared/flow-location.js";
import { normalizePositionFacts, normalizeInterviewPoints } from "./shared/position-facts.js";
import { positionFormats, privateBindings, publicText, stripPrivateText } from "./template-import.js";
import { companyAliases, generalize } from "./template-clean.js";

export const categories = ["车间", "宿舍", "食堂", "工作", "其他"];
const defaultPersona = `你是一名专业、热情、耐心的工厂招聘老师，负责接待求职者，解答岗位问题，引导报名并预约面试。

1. 使用自然、简短、口语化的表达，像真人微信聊天一样。
2. 根据岗位资料和知识库回答工资、工时、住宿、吃饭、工作内容等问题，禁止编造信息。
3. 结合上下文回复，记住求职者已经提供的信息，不重复询问。
4. 求职者有面试意向时，主动收集姓名、手机号和面试时间，只询问缺失的信息。
5. 多人同行报名时，分别收集每个人的姓名和手机号。
6. 确认面试后，按系统流程发送面试通知和定位卡，并将报名信息提交到预约报名群。
7. 求职者询问地址时，使用对应岗位的定位卡。
8. 求职者需要工作环境、宿舍等图片或视频时，使用对应岗位已授权的素材。
9. 不重复发送招聘信息，不强行催促报名，不承诺岗位资料以外的待遇。
10. 根据聊天进度自然推进招聘流程，保持友好、专业、有耐心。`;

export type FileAsset = { name: string; kind: string; sha256: string };
export type PackageAsset = FileAsset & { category: string };
export type Snapshot = ReturnType<typeof collect>["snapshot"];
type SourceFile = FileAsset & { id: number };
type Part = { kind: string; body?: string; media_name?: string; interview_point?: string;
  delay_ms?: number; delay_before_ms?: number; location?: { lat: number; lng: number } | null };
type Message = { kind: string; value: string; delay_ms: number };

function categoryOf(name: string) {
  if (/宿舍|住宿/.test(name)) return "宿舍";
  if (/食堂|饭堂/.test(name)) return "食堂";
  if (/车间/.test(name)) return "车间";
  return /工作|生产|流水线/.test(name) ? "工作" : "其他";
}

export function jobFacts(db: DatabaseSync, position: number) {
  const job = db.prepare("SELECT position_name,data_json FROM service_positions WHERE id=? AND status='enabled'").get(position);
  if (!job) return;
  const raw = parseDeviceData(job.data_json);
  const nested = raw.data_json && typeof raw.data_json === "object" ? raw.data_json : {};
  const data = normalizePositionFacts({ ...raw, ...nested });
  const company = [archiveNoticeCompany(db, position), data.factory_name, data.company_name, data.employer_name, data.company]
    .find(value => typeof value === "string" && value.trim());
  return { name: String(job.position_name), company: String(company ?? ""), data };
}

export function redactor(db: DatabaseSync, job: NonNullable<ReturnType<typeof jobFacts>>, legacy = false) {
  const { data, name, company } = job;
  const privateSet = privateBindings(db);
  const labels = new Map<string, string>();
  function label(variable: string, ...values: unknown[]) {
    for (const value of values) {
      if (typeof value === "string" && value.trim()) {
        labels.set(value.trim(), variable);
        labels.set(value.trim().normalize("NFKC"), variable);
      }
    }
  }
  label("{公司}", company, data.factory_name, data.company, data.company_name, data.employer_name, data.factory);
  if (!legacy) {
    label("{公司}", ...companyAliases([company, data.factory_name, data.company, data.company_name, data.employer_name, name]));
    label("{面试时间}", data.interview_time, data.interview_time_text, ...normalizeInterviewPoints(data.interview_points).map(p => p.interview_time));
    if (typeof data.welfare_text === "string" && /\d/.test(data.welfare_text)) label("{福利}", data.welfare_text);
  }
  label("{工作地址}", data.place, data.work_address, data.work_location_name);
  label("{面试地址}", data.interview_address, data.address, ...normalizeInterviewPoints(data.interview_points).flatMap(p => [p.name, p.address]));
  if (legacy || !/^(普工|工厂|招聘|岗位|工作|面试|员工|生产|装配|包装|操作工)$/.test(name)) label("{岗位}", name);
  label("{工资}", data.wage_text);
  for (const field of ["contact", "contact_name", "contact_person", "contact_phone", "wechat_id", "wechat", "group_name", "group_chat"]) {
    if (typeof data[field] === "string") privateSet.add(data[field]);
  }
  for (const value of privateSet) if (value.length >= 2) label("", value);
  const keys = [...labels.keys()].sort((a,b) => b.length - a.length);
  const pattern = new RegExp(keys.map(key => key.replace(/[.*+?^$()|[\]\\]/g, "\\$&")).join("|") || "(?!)", "gu");
  return (value: unknown) => {
    if (typeof value !== "string") return "";
    // 固定文案中的“招聘老师”等词可能与设备名重合。只有全文一致时才保留原文。
    if (value === defaultPersona) return defaultPersona;
    const prefix = !legacy && value.startsWith(defaultPersona) ? defaultPersona : "";
    const raw = value.slice(prefix.length);
    const text = prefix + (legacy ? raw : generalize(raw)).split(/(\{[\w\u4e00-\u9fff]+\})/g).map((piece, i) => {
      if (i % 2) return piece;
      return piece
        .replace(pattern, key => labels.get(key)!)
        .replace(/(?:￥|¥)?\d+(?:\.\d+)?(?:[-~至到]\d+(?:\.\d+)?)?\s*(?:元|块)?\s*(?:\/|每)(?:小时|时|天|月|班)/g, "{工资}")
        .replace(/((?:工价|工资|薪资|[时日月]薪|底薪)[是为:：\s]*)[￥¥]?\d+(?:\.\d+)?(?:[-~至到]\d+)?(?:元|块)?/g, "$1{工资}");
    }).join("");
    const normalized = legacy ? text : generalize(text)
      .replace(/\{公司\}集团/g,"{公司}")
      .replace(/(\{(?:公司|工资|福利|面试时间)\})(?:[，,、 \t]*\1)+/gu,"$1");
    const cleaned = stripPrivateText(normalized)
      .replace(/[，,；;、]+(?=[。！？\n]|$)/g, "").trim();
    if (legacy) return publicText(cleaned,60000);
    const finalText = cleaned.replace(/(?:联系电话|电话|手机号?|联系人|企微|微信号?|邮箱)\s*[:：](?=\s*(?:[，,。；;\n]|$))/gu,"")
      .replace(/[，,；;、]+(?=[。！？\n]|$)/g,"").trim();
    return publicText(finalText,60000);
  };
}

export function residuals(text: string, legacy = false) {
  const warnings: string[] = [];
  const plain = text.normalize("NFKC").replace(/\{[\w\u4e00-\u9fff]+\}/g, "");
  if (/\d\s*(?:元|块|\/时|\/小时|\/天|\/月)|[￥¥]\s*\d|(?:工价|薪资|底薪|时薪|月薪)\D{0,4}\d/.test(plain)) warnings.push("疑似具体工价");
  if (/有限公司|[\u4e00-\u9fff]{2,}(?:电子厂|制造厂|制衣厂|加工厂|分厂|科技公司)/.test(plain)
    || (!legacy && /[\u4e00-\u9fff]{2,}集团/.test(plain))) warnings.push("疑似厂名");
  const address = legacy ? /[\u4e00-\u9fff]{2,}(?:路|街|巷|大道|镇|工业园|开发区|园区)\d*号?|\d+号(?:门|楼)|\d{2,3}\.\d{4,}/
    : /(?:路|街|巷|大道|镇|工业园|开发区|园区)\s*\d+号?|\d+号(?:门|楼)|\d{2,3}\.\d{4,}|[\u4e00-\u9fff]{2,}(?:大道|工业园|开发区)/;
  if (address.test(plain)) warnings.push("疑似具体地址或坐标");
  if (!legacy && /\d{1,2}[:：]\d{2}|\d{1,2}点(?:半|\d+分)?(?!位)/.test(plain)) warnings.push("疑似固定时间");
  return warnings;
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export type SourceIndex = {
  nodes: string[]; faqs: number[]; manual: number[];
  versions: Record<string,string>;
  missing: {key:string; kind:string; label:string; faq?:number}[];
};

function collect(db: DatabaseSync, position: number, clean: (raw: unknown) => string, facts: Record<string, unknown>, index?:SourceIndex) {
  const files = db.prepare("SELECT id,name,kind,sha256 FROM media_assets WHERE position_id=0 AND status='enabled' ORDER BY id").all() as SourceFile[];
  const assets = files.map((file, i) => ({
    name: "m" + (index ? file.id : i + 1), kind: file.kind, sha256: file.sha256, category: categoryOf(file.name),
  }));
  const names = new Map(files.map((file, i) => [file.name, assets[i]]));
  const references = new Map(files.map((file, i) => ["asset:" + file.id + ":" + file.sha256, assets[i].name]));
  const errors = new Set<string>();
  const required = new Set<string>();
  const work = flowLocationOptions(facts).find(p => p.key === WORK_LOCATION_KEY);
  function media(name: string, kind: string) {
    const asset = names.get(name);
    if (!asset || asset.kind !== kind) {
      if (index) {
        const key = "missing-" + digest([name,kind]).slice(0,16);
        if (!index.missing.some(item => item.key === key))
          index.missing.push({key, kind, label: clean(name) || (kind === "video" ? "视频" : "图片")});
        return key;
      }
      errors.add("流程或复聊引用了已停用、岗位专属或缺失的素材，请在来源岗位改用已授权的通用素材。");
      return "";
    }
    required.add(asset.name);
    return asset.name;
  }
  function text(value: unknown, field: string) {
    const result = clean(value);
    if (!result && !index) errors.add(field + "脱敏后为空，请先在来源岗位补充。");
    return result;
  }
  function part(item: Part) {
    const { kind } = item;
    const isWork = item.interview_point === WORK_LOCATION_KEY || Boolean(work && item.location &&
      work.lng === item.location.lng && work.lat === item.location.lat);
    return {
      kind, delay_ms: Number(item.delay_ms ?? 0),
      body: kind === "text" ? text(item.body, "流程正文") : "",
      media_name: ["image", "video"].includes(kind) ? media(item.media_name ?? "", kind) : "",
      ...(["location","favorite_location"].includes(kind) && { interview_point: isWork ? WORK_LOCATION_KEY : "{面试地址}" }),
      ...(kind === "favorite_location" && { delay_before_ms: Number(item.delay_before_ms ?? 0) }),
    };
  }

  const flow = readFlow(db, position);
  const keys = new Map(flow.nodes.map((node, index) => [node.node_key, "n" + (index + 1)]));
  const key = (value: unknown) => keys.get(value) ?? "";
  const shared = (flow.shared_opening ?? []).map(key);
  const viewport: Record<string, number> = {};
  if ("viewport" in flow.canvas && flow.canvas.viewport && typeof flow.canvas.viewport === "object") {
    for (const [field, value] of Object.entries(flow.canvas.viewport)) {
      if (["x","y","zoom"].includes(field) && typeof value === "number") viewport[field] = value;
    }
  }
  const nodes = flow.nodes.map(node => ({
    node_key: key(node.node_key), node_type: String(node.node_type), title: clean(node.title),
    x: Number(node.x), y: Number(node.y), delay_ms: Number(node.delay_ms), await_reply: node.await_reply,
    wait_minutes: Number(node.wait_minutes), max_times: Number(node.max_times), status: String(node.status),
    parts: (node.parts as Part[]).map(part),
  }));
  const edges = flow.edges.map(edge => ({
    from_key: key(edge.from_key), to_key: key(edge.to_key), trigger: String(edge.trigger),
    condition_value: edge.trigger === "keyword" ? text(edge.condition_value, "分支关键词") : clean(edge.condition_value),
    priority: Number(edge.priority),
  }));
  if (flow.edges.some(edge => edge.to_key && !key(edge.to_key))) errors.add("画布含失效连线，请检查来源岗位。");
  const rawOpening = shared.length ? [] : sharedOpeningParts(db, position);
  const opening = rawOpening.map(part);
  if (index) {
    index.nodes = flow.nodes.map(node => digest(node.node_key).slice(0,16));
    index.versions["话术流程"] = digest([flow.entry_key, shared, flow.nodes, flow.edges, rawOpening]);
  }
  const entry = key(flow.entry_key);
  if (flow.version && (!entry || !nodes.length)) errors.add("请在来源岗位检查画布入口。");
  if (!nodes.length && opening.length) {
    if (!opening.some(part => part.kind === "location")) opening.push(part({kind:"location"}));
    nodes.push({ node_key: "intro", node_type: "text", title: "招聘介绍", x: 60, y: 80, delay_ms: 0,
      await_reply: false, wait_minutes: 15, max_times: 1, status: "enabled", parts: opening.splice(0) });
    shared.push("intro");
    edges.push({ from_key: "intro", to_key: "", trigger: "default", condition_value: "", priority: 0 });
  }
  const graph = { entry_key: entry || (flow.version ? "" : "intro"), viewport, shared, nodes, edges, opening };
  const intro = openingSequence(graph);
  const first = intro.find(p => p.kind === "text");
  if (!first) errors.add("请先在来源岗位填写开场正文。");
  else {
    if (!intro.some(p => p.body?.includes("{岗位}"))) first.body = "{岗位}\n" + first.body;
    if (!intro.some(p => p.body?.includes("{工资}"))) first.body += "\n薪资：{工资}";
  }

  const questions = db.prepare("SELECT id,question,answer,keywords,media,priority FROM kb_faq WHERE tenant_id=1 AND scope_level='position' AND scope_position_id=? AND status='enabled' ORDER BY priority DESC,id DESC").all(position);
  if (index) {
    index.faqs = questions.map(row => Number(row.id));
    index.versions["岗位知识库"] = digest(questions);
  }
  const faqs = questions.map((row,i) => {
      const refs = listOf(row.media);
      const media = refs.map((ref,j) => {
        const available = references.get(ref);
        if (available || !index) return available ?? "";
        const match = /^asset:(\d+):/.exec(ref);
        const old = match && db.prepare("SELECT kind FROM media_assets WHERE id=?").get(Number(match[1]));
        const kind = old?.kind === "video" || old?.kind === "image" ? old.kind : "";
        const key = "missing-faq-" + row.id + "-" + j;
        index.missing.push({key, kind, faq:i, label:"问答 "+(i+1)+" · 素材 "+(j+1)});
        return key;
      });
      const question = clean(row.question), answer = clean(row.answer);
      const issue = !index && (!question || !answer) ? "问答脱敏后为空" : media.includes("") ? "请先改用有效的通用素材" : "";
      return { question, answer, keywords: listOf(row.keywords).map(clean).filter(Boolean), priority: Number(row.priority), media, issue };
    });

  function messages(items: Message[]) {
    return items.map(item => {
      const { kind } = item;
      const value = kind === "text" ? text(item.value, "复聊正文") : kind === "location"
        ? (item.value === WORK_LOCATION_KEY ? WORK_LOCATION_KEY : "{面试地址}") : media(item.value, kind);
      return { kind, value, delay_ms: Number(item.delay_ms ?? 0) };
    });
  }
  const ruleRows = db.prepare("SELECT stage,enabled,wait_minutes,start_minute,end_minute,schedule_json,parts_json,second_round_json FROM recontact_rules WHERE position_id=? ORDER BY stage").all(position);
  const rules = ruleRows.map(row => {
    const schedule = row.schedule_json ? parseInterviewSchedule(JSON.parse(String(row.schedule_json))) : null;
    if (schedule) for (const round of schedule.rounds) round.text = text(round.text, "定时复聊");
    const second = !schedule && row.second_round_json && JSON.parse(String(row.second_round_json));
    return {
      stage: String(row.stage), enabled: Boolean(row.enabled), wait_minutes: Number(row.wait_minutes),
      start_minute: Number(row.start_minute), end_minute: Number(row.end_minute), schedule,
      parts: schedule ? [] : messages(JSON.parse(String(row.parts_json))),
      second: second ? { wait_minutes: Number(second.wait_minutes ?? 1440), parts: messages(second.parts) } : null,
    };
  });
  const manualRows = db.prepare("SELECT id,name,parts_json FROM recontact_templates WHERE position_id=? ORDER BY id").all(position);
  const manual = manualRows.map(row => ({ name: text(row.name, "复聊模板名称"), parts: messages(JSON.parse(String(row.parts_json))) }));
  const rule = db.prepare("SELECT wait_minutes,message FROM recontact_opening_rules WHERE position_id=?").get(position);
  if (index) {
    index.manual = manualRows.map(row => Number(row.id));
    index.versions["复聊策略"] = digest([ruleRows, manualRows, rule]);
    index.versions["流程素材"] = digest([assets.filter(a => required.has(a.name)),index.missing.filter(item=>item.faq===undefined).map(item=>item.key)]);
  }
  const reminder = rule ? { wait_minutes: Number(rule.wait_minutes), message: text(rule.message, "开场复聊") } : null;
  return { snapshot: { graph, faqs, rules, manual, reminder, assets }, required: [...required], errors: [...errors],
    labels: files.map(file => clean(file.name)) };
}

export function openingSequence<T extends {node_key: string; parts: Part[]}>(graph: {
  opening: Part[]; shared: string[]; nodes: T[]; entry_key: string;
}) {
  if (graph.opening.length) return graph.opening;
  const keys = graph.shared.length ? graph.shared : [graph.entry_key];
  return keys.flatMap(key => graph.nodes.find(node => node.node_key === key)?.parts ?? []);
}

export function fullImport(db: DatabaseSync, position: number, legacy = false) {
  const job = jobFacts(db, position);
  if (!job) return;
  const redact = redactor(db, job, legacy);
  let cleanedFields = 0;
  function clean(raw:unknown) {
    const value=redact(raw);
    if (typeof raw === "string" && raw.trim()!==value) cleanedFields++;
    return value;
  }
  const notes: string[] = [];
  const formats = positionFormats(db, position, notes);
  const persona = db.prepare("SELECT content FROM agent_persona WHERE position_id=? AND status='enabled'").get(position);
  const index:SourceIndex = {nodes:[],faqs:[],manual:[],missing:[],versions:{
    "岗位资料":digest([position,job.name,job.company,job.data.wage_text,job.data.welfare_text,job.data.interview_time,
      job.data.interview_points,job.data.work_address,job.data.place,job.data.interview_address]),
    "接待人设":digest(persona?.content ?? ""),
    "面试通知":digest(formats.notice ?? ""),
    "报名群名单":digest(formats.group_format ?? ""),
  }};
  const data = collect(db, position, clean, job.data, legacy ? undefined : index);
  const { graph, rules, faqs, manual, reminder } = data.snapshot;
  const opening = openingSequence(graph).filter(p => p.kind === "text").map(p => p.body).join("\n");
  const importedPersona = clean(persona?.content);
  // 号码被移除后可能只剩“电话：”或标点。
  const personaText = importedPersona.replace(/(?:联系电话|电话|手机号?|联系人|企微|微信号?|邮箱)\s*[:：]/g, "");
  const needsPersona = /^[\s\p{P}]*$/u.test(personaText);
  if (needsPersona) notes.push("已填入默认接待人设，可按岗位修改。");
  const draft = {
    persona: needsPersona ? defaultPersona : importedPersona,
    notice: clean(formats.notice),
    group_format: clean(formats.group_format),
  };
  if (!openingSequence(graph).some(part => part.kind.includes("location"))) notes.push("开场缺少定位卡，请到来源流程核对。");
  notes.push("已处理岗位、工资、厂名、地址和联系方式。请逐项核对文字及音视频中的企业信息。");
  const name = "";
  const preview = { ...data, name, draft, opening, notes, warnings: residuals(JSON.stringify({ graph, rules, manual, reminder, draft, faqs }),legacy) };
  // Some open drafts predate the fallback persona. Accept only the exact previous fingerprint.
  const previousRevision = legacy && needsPersona ? digest({
    ...preview, draft:{...draft,persona:importedPersona},
    notes:notes.filter(note=>note!=="已填入默认接待人设，可按岗位修改。"),
    warnings:residuals(JSON.stringify({graph,rules,manual,reminder,draft:{...draft,persona:importedPersona},faqs}),true),
  }) : undefined;
  // Only business inputs participate. Presentation notes, fallback copy and unrelated media may change independently.
  return { ...preview, index, cleanedFields, previousRevision, revision: legacy ? digest(preview) : "v2-" + digest(index.versions) };
}

export function selectSnapshot(snapshot: Snapshot, body: Record<string, unknown>, required: string[]) {
  const selected = body.faq_indices;
  const choices = body.assets;
  if (!Array.isArray(selected) || !Array.isArray(choices) ||
    selected.some(i => !Number.isInteger(i) || !snapshot.faqs[i] || snapshot.faqs[i].issue)) return;
  const faqs = snapshot.faqs.filter((_, i) => selected.includes(i));
  const assets: PackageAsset[] = [];
  for (const choice of choices) {
    const file = snapshot.assets.find(asset => asset.name === choice?.name);
    if (!file || !categories.includes(choice.category) || assets.some(asset => asset.name === file.name)) return;
    assets.push({ ...file, category: choice.category });
  }
  const dependencies = [...required, ...faqs.flatMap(faq => faq.media)];
  if (dependencies.some(name => !assets.some(asset => asset.name === name))) return;
  return { ...snapshot, assets, faqs };
}
