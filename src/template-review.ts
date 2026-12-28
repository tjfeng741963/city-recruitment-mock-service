import type { DatabaseSync } from "node:sqlite";
import { validGroupTemplate, validNoticeTemplate } from "./modules/agent/appointment-dispatch.js";
import { fullImport, jobFacts, openingSequence, redactor, residuals, selectSnapshot } from "./template-snapshot.js";
import { publicText } from "./template-import.js";

type Source = NonNullable<ReturnType<typeof fullImport>>;
type Body = Record<string, unknown>;
type Problem = { key: string; label: string; message: string; warning?: boolean; suggestion?: string; excerpt?: string };
type Binding = { key:string; label:string; text:string; limit:number; optional:boolean; faq?:number; set:(value:string)=>void };

/** Keys are derived from the original records. Only these text slots may be overridden. */
export function editableTexts(source: Source) {
  const { graph, faqs, rules, manual, reminder } = source.snapshot;
  const fields: Binding[] = [];
  const add = (key:string, label:string, text:string, set:Binding["set"], limit=2000, optional=false, faq?:number) =>
    fields.push({key, label, text, limit, optional, faq, set});
  const parts = (prefix:string, label:string, messages:typeof graph.opening | typeof manual[number]["parts"]) => {
    messages.forEach((part,i) => {
      if (part.kind !== "text") return;
      const key = prefix + "." + i;
      const title = label + " · 消息 " + (i+1);
      if ("body" in part) add(key, title, part.body, value => part.body = value);
      else add(key, title, part.value, value => part.value = value);
    });
  };
  const nodeId = (key:string) => source.index.nodes[graph.nodes.findIndex(n => n.node_key === key)] ?? key;
  parts("opening","独立开场",graph.opening);
  graph.nodes.forEach((node,i) => {
    const prefix = "node." + nodeId(node.node_key);
    const opening = graph.shared.length ? graph.shared.includes(node.node_key) : !graph.opening.length && graph.entry_key===node.node_key;
    const title = (opening ? "开场节点 " : "流程节点 ") + (i+1);
    add(prefix + ".title",title + " · 标题",node.title,v => node.title = v,100,true);
    parts(prefix,title,node.parts);
  });
  graph.edges.forEach((edge,i) => {
    if (edge.trigger !== "keyword" && !edge.condition_value) return;
    add("edge." + nodeId(edge.from_key) + "." + nodeId(edge.to_key) + "." + i,
      "连线 " + (i+1) + " · 条件",edge.condition_value,v => edge.condition_value = v,500,edge.trigger !== "keyword");
  });
  faqs.forEach((faq,i) => {
    const prefix = "faq." + source.index.faqs[i];
    const label = "问答 " + (i+1);
    add(prefix+".question",label+" · 问题",faq.question,v=>faq.question=v,2000,false,i);
    add(prefix+".answer",label+" · 答复",faq.answer,v=>faq.answer=v,20000,false,i);
    faq.keywords.forEach((word,j) => add(prefix+".keyword."+j,label+" · 关键词 "+(j+1),word,v=>faq.keywords[j]=v,500,false,i));
  });
  if (reminder) add("reminder","开场复聊",reminder.message,v=>reminder.message=v);
  rules.forEach(rule => {
    const prefix = "rule." + rule.stage;
    const label = (rule.stage === "work_location" ? "上班地点" : "面试邀约") + "复聊";
    rule.schedule?.rounds.forEach((round,i) => add(prefix+".round."+i,label+" · 第"+(i+1)+"轮",round.text,v=>round.text=v));
    parts(prefix+".first",label+" · 首轮",rule.parts);
    if (rule.second) parts(prefix+".second",label+" · 第二轮",rule.second.parts);
  });
  manual.forEach((item,i) => {
    const prefix = "manual." + source.index.manual[i];
    const label = "手动复聊 " + (i+1);
    add(prefix+".name",label+" · 名称",item.name,v=>item.name=v,100);
    parts(prefix,label,item.parts);
  });
  return fields;
}

export function importResponse(source:Source) {
  return { ...source, texts: editableTexts(source).map(({set,...field})=>field) };
}

const variables = /\{(?:公司|岗位|工资|福利|面试地址|工作地址|面试时间)\}/g;
export function noticeText(value:string) {
  // Appointment time and address are resolved at dispatch, not when installing a template.
  return value.replace(/\{(?:公司|岗位|工资|福利|工作地址)\}/g, "岗位资料");
}

function replaceMissing(source:Source, replacements:Body, selected:unknown) {
  const {graph,rules,manual,assets,faqs} = source.snapshot;
  const needed = source.index.missing.filter(item=>item.faq===undefined || (Array.isArray(selected) && selected.includes(item.faq)));
  function replace(name:string) {
    const missing = needed.find(item => item.key === name);
    if (!missing) return name;
    return assets.find(file=>(!missing.kind || file.kind === missing.kind) && file.name === replacements[name])?.name ?? name;
  }
  for (const part of [...graph.opening,...graph.nodes.flatMap(node=>node.parts)]) {
    if (part.media_name) part.media_name = replace(part.media_name);
  }
  for (const part of [...rules.flatMap(rule=>[...rule.parts,...rule.second?.parts ?? []]),...manual.flatMap(item=>item.parts)]) {
    if (part.kind === "image" || part.kind === "video") part.value = replace(part.value);
  }
  for (const faq of faqs) faq.media = faq.media.map(replace);
  source.required = [...new Set([...source.required,...needed.map(item=>replace(item.key))])];
  return needed.filter(item=>replace(item.key) === item.key);
}

function dictionary(value:unknown):Body {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Body : {};
}

export function inspectImport(db:DatabaseSync, body:Body) {
  const id = Number(body.source_position);
  const legacy = typeof body.revision === "string" && /^[0-9a-f]{64}$/.test(body.revision);
  const original = Number.isSafeInteger(id) && id > 0 ? fullImport(db,id,legacy) : undefined;
  const conflict = (detail:string) => ({ status:409, detail, code:"source_changed" });
  if (!original || (original.revision !== body.revision && !(legacy && original.previousRevision===body.revision)))
    return conflict("来源配置已更新，请查看差异并保留修改。");
  const source = legacy ? fullImport(db,id)! : original;
  const clean = redactor(db,jobFacts(db,id)!);
  const issues:Problem[] = [];
  function inspect(key:string,label:string,raw:unknown,limit:number,optional=false) {
    const text = typeof raw === "string" ? raw.trim() : "";
    const problem = (message:string, suggestion?:string, excerpt?:string) => issues.push({key,label,message,suggestion,excerpt});
    if (!text && !optional) {
      const defaults:Record<string,string> = {
        name:"工厂普工招聘（自到厂）",
        persona:source.draft.persona,
        notice:"{姓名}您好，请在{面试日期} {面试时间}到{面试地址}面试。",
        group_format:"【已约面试】{公司} {岗位} {面试日期} {面试时间} {姓名} {手机号}",
      };
      return problem("请填写" + label,defaults[key]);
    }
    if (text.length > limit) return problem("请精简至 " + limit + " 字以内");
    const suggested = clean(text);
    if (key === "name" && text === "工厂普工招聘（自到厂）") return;
    if (key === "name" && /[{}]/.test(suggested + text))
      return problem("请使用通用模板名称","工厂普工招聘（自到厂）",text);
    if (suggested !== text || publicText(text,limit) !== text) {
      let start=0, end=0;
      while (start<text.length && text[start]===suggested[start]) start++;
      while (end<text.length-start && text.at(-1-end)===suggested.at(-1-end)) end++;
      return problem("含来源岗位信息或联系方式，请改用变量",suggested,text.slice(start,text.length-end).slice(0,100));
    }
    if (key === "notice" || key === "group_format") {
      const valid = key==="notice" ? validNoticeTemplate : validGroupTemplate;
      const required = key==="notice" ? ["{姓名}"] : ["{姓名}","{手机号}"];
      const missing = required.filter(token=>!text.includes(token));
      const fixed = [...missing,text].join(" ");
      if (!valid(noticeText(fixed))) {
        const invalid = text.match(/\{[^{}]*\}/g)?.find(token=>!valid(noticeText("{姓名}"+token)));
        return problem("请检查无效变量或控制字符",undefined,invalid);
      }
      if (missing.length) return problem("需要 "+missing.join(" 和 "),fixed);
    }
    if (!["name","notice","group_format"].includes(key)) {
      const invalid = text.replace(variables,"").match(/\{[^{}]*\}|[{}]/);
      if (invalid) return problem("无法替换此变量，请修改",undefined,invalid[0]);
    }
    for (const sentence of text.split(/[。！？\n；]/)) {
      const risks = residuals(sentence);
      if (risks.length) issues.push({key,label,message:risks.join("、"),warning:true,excerpt:sentence.trim()});
    }
  }
  inspect("name","模板名称",body.name,64);
  inspect("persona","接待人设",body.persona,20000);
  inspect("notice","面试通知",body.notice,500);
  inspect("group_format","报名群名单格式",body.group_format,200);
  const edits = dictionary(body.edits);
  const fields = editableTexts(source);
  const keys = new Set(fields.map(field=>field.key));
  if (Object.keys(edits).some(key=>!keys.has(key))) return conflict("部分文字所在的节点已更新，请核对差异。");
  for (const field of fields) {
    if (field.faq !== undefined && !(Array.isArray(body.faq_indices) && body.faq_indices.includes(field.faq))) continue;
    const value = Object.hasOwn(edits,field.key) ? edits[field.key] : field.text;
    inspect(field.key,field.label,value,field.limit,field.optional);
    if (typeof value === "string") field.set(value.trim());
  }
  for (const missing of replaceMissing(source,dictionary(body.replacements),body.faq_indices)) {
    issues.push({key:missing.key,label:missing.label,message:missing.kind ? "请选择同类型的可用通用素材" : "请重新选择通用素材或取消勾选该问答"});
  }
  if (source.errors.length) issues.push({key:"flow",label:"话术流程",message:source.errors.join(" ")});
  const opening = openingSequence(source.snapshot.graph).filter(p=>p.kind==="text").map(p=>p.body).join("\n");
  const missing = ["{岗位}","{工资}"].filter(token=>!opening.includes(token));
  if (missing.length) {
    const first = fields.find(field=>(field.label.startsWith("开场节点") && !field.optional) || field.key.startsWith("opening."));
    const cleaned = first && clean(edits[first.key] ?? first.text);
    const append = missing.filter(token=>!cleaned?.includes(token));
    issues.push({key:first?.key ?? "flow",label:first?.label ?? "开场正文",message:"请保留 "+missing.join("、"),
      suggestion:cleaned ? [cleaned,...append].join("\n") : undefined});
  }
  const assets = Array.isArray(body.assets) ? body.assets.map(choice=>{
    const file = legacy ? original.snapshot.assets.find(item=>item.name===choice?.name) : choice;
    const match = legacy ? source.snapshot.assets[original.snapshot.assets.indexOf(file)] : source.snapshot.assets.find(item=>item.name===choice?.name);
    if (!file || !match || match.sha256!==file.sha256) return null;
    return {name:match.name,category:choice.category};
  }) : [];
  if (assets.includes(null)) return conflict("已选素材失效或已更换，请核对素材。");
  const snapshot = selectSnapshot(source.snapshot,{...body,assets},source.required);
  if (!snapshot && !issues.some(i=>!i.warning)) issues.push({key:"media",label:"问答和素材",message:"请检查已选问答和必选素材"});
  const blocker = issues.find(item=>!item.warning);
  return { status:blocker ? 422 : 200, issues, detail:blocker ? blocker.label+" · "+blocker.message : "", snapshot };
}
