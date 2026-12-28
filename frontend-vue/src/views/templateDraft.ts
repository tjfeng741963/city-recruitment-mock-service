import type { Pack } from './TemplateDetails.vue'

export interface TextField {
  key:string
  label:string
  text:string
  limit:number
  optional:boolean
  faq?:number
}
export interface Problem {
  key:string
  label:string
  warning?:boolean
  message:string
  excerpt?:string
  suggestion?:string
}
export interface PositionDraft {
  name:string
  revision:string
  cleanedFields:number
  snapshot:Pack
  draft:{persona:string; notice:string; group_format:string}
  notes:string[]
  warnings:string[]
  required:string[]
  errors:string[]
  labels:string[]
  texts:TextField[]
  index:{
    versions:Record<string,string>
    nodes:string[]
    faqs:number[]
    manual:number[]
    missing:{key:string; label:string; kind:string; faq?:number}[]
  }
}
type Asset = Pack['assets'][number]
export interface SavedDraft {
  timestamp:number
  versions?:Record<string,string>
  values:Record<string,string>
  originals:Record<string,string>
  included:number[]
  files:Asset[]
  replacements:Record<string,string>
  orphaned:Record<string,string>
  media?:{id:number;sha256:string}
}

export function storageKey(owner:string, scope:string) {
  return owner ? 'market-draft:v2:' + owner + ':' + scope : ''
}

export function readDraft(key:string):SavedDraft | undefined {
  if (!key) return
  const data = localStorage.getItem(key)
  if (!data) return
  const value = JSON.parse(data) as SavedDraft
  if (!value.values || !value.originals || !Array.isArray(value.files)) throw new Error('草稿格式异常')
  return value
}

export function changedSections(old:SavedDraft, next:PositionDraft) {
  const changes = Object.keys(next.index.versions).filter(key=>old.versions?.[key] !== next.index.versions[key])
  for (const file of old.files) {
    if (!next.snapshot.assets.some(f=>f.name===file.name && f.sha256===file.sha256 && f.kind===file.kind)) {
      changes.push('已选素材 · '+file.category+' '+file.name+' 已变化或停用')
    }
  }
  return changes
}

export function baseTexts(data:PositionDraft) {
  return {name:data.name,...data.draft,...Object.fromEntries(data.texts.map(t=>[t.key,t.text]))} as Record<string,string>
}

// Never transfer array positions to another FAQ or a different source node.
export function mergeDraft(data:PositionDraft, saved:SavedDraft) {
  const base = baseTexts(data)
  const values:Record<string,string> = {}
  const orphaned = {...saved.orphaned}
  const differences:string[] = []
  for (const [key,value] of Object.entries(saved.values)) {
    if (!Object.hasOwn(base,key)) {
      orphaned[key] = value
      continue
    }
    if (saved.originals[key] !== base[key] && value !== base[key]) {
      const field = data.texts.find(item=>item.key===key)
      const labels:Record<string,string> = {persona:'接待人设',notice:'面试通知',group_format:'报名群名单',name:'模板名称'}
      differences.push((field?.label || labels[key] || key)+' · 来源现为「'+base[key]+'」，保留你的修改「'+value+'」')
    }
    values[key] = value
  }
  const chosen = data.snapshot.faqs.flatMap((faq,i)=>{
    const id = data.index.faqs[i]
    if (faq.issue) return []
    return saved.included.includes(id) ? [i] : []
  })
  const files = saved.files.filter(item=>data.snapshot.assets.some(f=>f.name===item.name && f.sha256===item.sha256 && f.kind===item.kind))
  const replacements = Object.fromEntries(Object.entries(saved.replacements).filter(([key,name])=>
    data.index.missing.some(item=>item.key===key) && files.some(file=>file.name===name)))
  return {values,chosen,files,replacements,differences,orphaned}
}
