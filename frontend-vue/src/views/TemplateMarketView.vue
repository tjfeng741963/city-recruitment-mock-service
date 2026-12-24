<template>
  <section v-loading="loading">
    <div class="page-header">
      <h2 class="page-title">模板市场</h2>
      <div>
        <el-button v-if="canReview" :type="pendingOnly ? 'primary' : 'default'" :aria-pressed="pendingOnly" @click="pendingOnly = !pendingOnly">
          {{ pendingOnly ? '全部模板' : '待审核（' + pending.length + '）' }}
        </el-button>
        <el-button @click="load">刷新</el-button>
        <el-button v-if="canPublish" type="primary" @click="edit()">发布模板</el-button>
      </div>
    </div>
    <el-alert v-if="error" type="error" :title="error" :closable="false" />
    <el-empty v-else-if="!visibleItems.length && !loading" :description="pendingOnly ? '暂无待审核模板' : '暂无上架的招聘模板'" />
    <div class="market">
      <article v-for="item in visibleItems" :key="item.id">
        <header>
          <h3>{{ item.name }}</h3>
          <el-tag :type="item.can_install ? 'info' : 'warning'">v{{ item.version }}{{ statusLabel(item) }}</el-tag>
        </header>
        <small v-if="item.publisher">{{ item.publisher }}</small>
        <p>{{ item.content.opening }}</p>
        <div v-if="item.content.snapshot" class="sequence">{{ item.content.snapshot.graph.nodes.length }} 个节点 · {{ item.content.snapshot.faqs.length }} 条问答 · {{ item.content.snapshot.assets.length }} 份素材</div>
        <div v-else class="sequence">招聘正文 → 面试定位卡{{ item.content.media ? ' → ' + item.content.media.name : '' }}</div>
        <footer>
          <el-button type="primary" plain @click="preview(item)">{{ canReview && item.review_status === 'pending' ? '审核' : '预览' }}</el-button>
          <el-button v-if="item.can_version" link @click="edit(item)">新版本</el-button>
          <el-button v-if="item.can_manage" link :disabled="busy" @click="toggle(item)">{{ item.published ? '下架' : '上架' }}</el-button>
        </footer>
      </article>
    </div>
    <el-drawer v-model="showPreview" :show-close="!busy" :close-on-click-modal="!busy" :close-on-press-escape="!busy" :title="selected?.name + ' · v' + selected?.version" size="min(560px, 96vw)">
      <template v-if="selected">
        <dl>
          <template v-for="field in displayFields(selected.content.snapshot)" :key="field.key">
            <dt>{{ field.label }}</dt><dd>{{ selected.content[field.key] || selected.content.followup }}</dd>
          </template>
          <dt v-if="!selected.content.snapshot">开场顺序</dt>
          <dd v-if="!selected.content.snapshot">招聘正文 → 岗位面试定位卡{{ selected.content.media ? ' → ' + selected.content.media.name : '' }}</dd>
        </dl>
        <TemplateDetails v-if="selected.content.snapshot" :pack="selected.content.snapshot" :required="[]"
          :chosen="selected.content.snapshot.faqs.map((_,i)=>i)" :selected-files="selected.content.snapshot.assets.map(file=>file.name)" />
        <template v-if="reviewing">
          <div v-for="(file,i) in reviewFiles" :key="file.name">
            <p>{{ 'category' in file ? file.category : '' }} {{ file.name }}</p>
            <video v-if="file.kind === 'video' && previewUrls[i]" :key="previewUrls[i]" :src="previewUrls[i]"
              controls preload="metadata" @loadedmetadata="loaded[i] = true" @error="mediaError" />
            <img v-else-if="previewUrls[i]" :key="previewUrls[i]" :src="previewUrls[i]" :alt="file.name"
              @load="loaded[i] = true" @error="mediaError" />
            <p v-if="!loaded[i] && !issue">正在加载待审素材…</p>
          </div>
        </template>
        <el-alert v-if="selected.can_install" type="info" :closable="false" title="先复制到空白岗位，画布和复聊默认关闭。再绑定企微、选择报名群并应用通知格式。" />
        <el-form label-position="top" class="destination" v-if="selected.can_install">
          <el-form-item label="复制到招聘岗位">
            <el-select v-model="position" :disabled="busy" filterable placeholder="选择已填薪资和一个面试点的岗位">
              <el-option v-for="job in positions" :key="job.id" :value="job.id"
                :label="[job.city_name,job.position_name].filter(Boolean).join(' · ')" />
            </el-select>
          </el-form-item>
          <div v-if="checking">正在核对目标岗位和素材…</div>
          <div v-else-if="report" class="checks">
            <strong>复制前检查</strong>
            <div v-for="check in report.checks" :key="check.key" :class="{missing:!check.ok}">
              {{ check.ok ? '✓' : ['wecom','group'].includes(check.key) ? '启用前' : '待处理' }}　{{ check.detail }}
            </div>
          </div>
          <router-link to="/service-positions">前往招聘岗位填写资料</router-link>
        </el-form>
      </template>
      <template #footer>
        <el-alert v-if="issue" :title="issue" type="error" :closable="false" />
        <el-button :disabled="busy" @click="showPreview = false">关闭</el-button>
        <template v-if="reviewing">
          <el-button :disabled="busy" @click="review('returned')">退回</el-button>
          <el-button type="primary" :loading="busy" :disabled="!mediaReady || !!issue" @click="review('approved')">通过</el-button>
        </template>
        <el-button v-if="selected?.can_install" type="primary" :disabled="!position || !report?.ok || checking" :loading="busy" @click="install">使用模板</el-button>
      </template>
    </el-drawer>
    <el-drawer v-if="canPublish" v-model="editing" :title="confirming ? '预览招聘模板' : '发布招聘模板'"
      :show-close="!busy" :close-on-click-modal="!busy" :close-on-press-escape="!busy" size="min(560px, 96vw)">
      <el-form label-position="top" :disabled="busy">
        <div ref="formTop"></div>
        <el-radio-group v-if="!versioning && !confirming" v-model="source" class="source" aria-label="模板来源">
          <el-radio-button value="position">从已有岗位导入</el-radio-button>
          <el-radio-button value="manual">手动创建模板</el-radio-button>
        </el-radio-group>
        <el-form-item v-if="source === 'position' && !confirming" label="来源岗位">
          <el-select v-model="sourceId" filterable :disabled="loadingOptions" :loading="loadingOptions"
            placeholder="选择本企业岗位" no-data-text="本企业暂无启用岗位">
            <el-option v-for="job in sources" :key="job.id" :value="job.id"
              :label="[job.city_name, job.position_name, '#' + job.id].filter(Boolean).join(' · ')" />
          </el-select>
        </el-form-item>
        <el-alert v-if="importing" title="正在读取岗位配置…" :closable="false" type="info" />
        <el-alert v-if="notes.length && !confirming" title="请核对导入内容" :closable="false" type="warning">
          <div v-for="note in notes" :key="note">{{ note }}</div>
        </el-alert>
        <dl v-if="confirming">
          <dt>模板名称</dt><dd>{{ name }}</dd>
          <template v-for="field in displayFields(pack)" :key="field.key">
            <dt>{{ field.label }}</dt><dd>{{ draft[field.key] || draft.followup }}</dd>
          </template>
          <dt v-if="!pack">开场顺序</dt>
          <dd v-if="!pack">招聘正文 → 使用方的面试定位卡{{ selectedMedia ? ' → ' + selectedMedia.name : '' }}</dd>
        </dl>
        <template v-else-if="ready">
          <el-form-item label="模板名称"><el-input v-model.trim="name" maxlength="64" placeholder="同名发布将新增版本" /></el-form-item>
          <el-form-item v-for="field in displayFields(pack)" :key="field.key" :label="field.label">
            <el-input type="textarea" :autosize="{minRows:2,maxRows:6}" v-model="draft[field.key]"
              :placeholder="field.key === 'followup_second' ? '留空沿用首轮话术' : '请填写'" />
          </el-form-item>
          <el-form-item v-if="!pack" label="定位卡后发送的公共素材（可选）">
            <el-select clearable filterable v-model="mediaId" placeholder="选择已授权公开的通用素材">
              <el-option v-for="file in media" :key="file.id" :value="file.id" :label="file.name" />
            </el-select>
          </el-form-item>
        </template>
        <template v-if="pack">
          <el-alert v-if="problems.length" type="error" :closable="false" :title="problems.join(' ')" />
          <el-alert :type="risks.length ? 'warning' : 'info'" :closable="false"
            :title="risks.length ? '残留信息检查 · ' + risks.join('、') + '，请核对原文和素材后再发布' : '残留信息检查 · 请人工核对图片和视频中的厂名、地址及联系方式'" />
          <TemplateDetails :pack="pack" :editable="!confirming && !versioning" :labels="labels" v-model:chosen="chosen"
            v-model:optional="optional" :required="required" :selected-files="selectedFiles" />
        </template>
        <el-checkbox v-if="confirming || source === 'manual'" v-model="reviewed">已核对内容和素材授权，可公开给所有企业使用</el-checkbox>
      </el-form>
      <template #footer>
        <el-alert v-if="issue" :title="issue" type="error" :closable="false" />
        <el-alert v-else-if="ready && validation" :title="validation" type="warning" :closable="false" />
        <el-button v-if="confirming" :disabled="busy" @click="confirming = false">返回编辑</el-button>
        <el-button v-else :disabled="busy" @click="editing = false">取消</el-button>
        <el-button v-if="source === 'position' && !confirming" type="primary" :disabled="!ready || !!validation" @click="confirming = true">预览模板</el-button>
        <el-button v-else type="primary" :loading="busy" :disabled="!reviewed || !!validation || loadingOptions" @click="publish">{{ directPublish ? '发布并上架' : '提交审核' }}</el-button>
      </template>
    </el-drawer>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import TemplateDetails, { type Pack } from './TemplateDetails.vue'
import { ElMessage } from 'element-plus'
import { useRouter } from 'vue-router'
import http from '../api/http'
import { positionsApi, type ServicePosition } from '../api/core'

const fields = [
  {key:'persona',label:'接待人设'},
  {key:'opening',label:'开场正文（保留 {岗位} 和 {工资}）'},
  {key:'question',label:'报名问题'},
  {key:'answer',label:'报名答复'},
  {key:'notice',label:'面试通知（私聊附定位卡）'},
  {key:'group_format',label:'报名群名单格式'},
  {key:'followup',label:'面试复聊（30 分钟后）'},
  {key:'followup_second',label:'面试复聊（次日，可选）'},
] as const
const defaults = {
  persona:'你是招聘老师。依据岗位资料回答问题，确认面试后只补问缺少的姓名和手机号。',
  opening:'你好，我们正在招聘{岗位}，薪资为{工资}。下面是面试地点。',
  question:'怎么报名？',answer:'请发一下姓名和手机号，告诉我方便面试的时间。',
  notice:'{姓名}你好，请在{面试日期} {面试时间}到{面试地址}面试。',
  group_format:'{姓名} {手机号} · {岗位} · {面试日期} {面试时间}',
  followup:'你好，之前聊的岗位还考虑吗？方便的话可以安排面试。',
  followup_second:'',
}
type Template = {
  can_install:boolean; can_manage:boolean; can_version:boolean
  id:number; name:string; version:number; published:number
  publisher?:string; review_status:'pending' | 'returned' | 'approved'
  content:typeof defaults & {snapshot?:Pack;media?:{name:string;sha256:string;kind:string}}
}
type Media = {id:number; name:string; position_id:number; sha256:string}
const canPublish = ref(false)
const router = useRouter()
const base = '/api/v1/templates'
const items = ref<Template[]>([])
const canReview = ref(false)
const directPublish = ref(false)
const pendingOnly = ref(false)
const pending = computed(() => items.value.filter(item => item.review_status === 'pending'))
const visibleItems = computed(() => pendingOnly.value ? pending.value : items.value)
const positions = ref<ServicePosition[]>([])
const media = ref<Media[]>([])
const loading = ref(false)
const busy = ref(false)
const error = ref('')
const issue = ref('')
const showPreview = ref(false)
const selected = ref<Template>()
const position = ref<number>()
const editing = ref(false)
const reviewed = ref(false)
const mediaId = ref<number>()
const name = ref('')
const draft = ref({...defaults})
const source = ref<'position' | 'manual'>('position')
const versioning = ref(false)
const sources = ref<ServicePosition[]>([])
const sourceId = ref<number>()
const notes = ref<string[]>([])
const loadingOptions = ref(false)
const importing = ref(false)
const imported = ref(false)
const confirming = ref(false)
const ready = computed(() => source.value === 'manual' || imported.value)
const selectedMedia = computed(() => media.value.find(file => file.id === mediaId.value))
const formTop = ref<HTMLElement>()
const limits: Partial<Record<keyof typeof defaults, number>> = {persona: 20000, notice: 500, group_format: 200}
const pack = ref<Pack>()
const previous = ref<number>()
const chosen = ref<number[]>([])
const optional = ref<string[]>([])
const locked = ref<string[]>([])
const labels = ref<string[]>([])
const problems = ref<string[]>([])
const warnings = ref<string[]>([])
const revision = ref('')
const required = computed(() => [...locked.value,...chosen.value.flatMap(i => pack.value?.faqs[i]?.media || [])])
const selectedFiles = computed(() => [...new Set([...required.value,...optional.value])])
const risks = computed(() => {
  const text = [name.value,draft.value.persona,draft.value.notice,draft.value.group_format].join(' ')
  const items = new Set(warnings.value)
  if (/\d+\s*(元|块|\/时|\/小时)|[￥¥]\s*\d/.test(text)) items.add('疑似具体工价')
  if (/有限公司|电子厂|制造厂|加工厂/.test(text)) items.add('疑似厂名')
  if (/街道|工业园|大道|路\d+号|\d+号楼/.test(text)) items.add('疑似具体地址')
  return Array.from(items)
})
function displayFields(snapshot?:Pack) {
  return snapshot ? fields.filter(field=>['persona','notice','group_format'].includes(field.key)) : fields
}
const validation = computed(() => {
  if (!name.value) return '请填写模板名称'
  if (problems.value.length) return problems.value[0]
  for (const {key, label} of displayFields(pack.value)) {
    const text = draft.value[key]
    if (key !== 'followup_second' && !text.trim()) return '请填写' + label
    const limit = limits[key] ?? 2000
    if (text.length > limit) return label + '超过 ' + limit + ' 字，请精简'
  }
  if (!pack.value && (!draft.value.opening.includes('{岗位}') || !draft.value.opening.includes('{工资}'))) return '开场正文需保留 {岗位} 和 {工资}'
  if (!draft.value.notice.includes('{姓名}')) return '面试通知需包含 {姓名}'
  if (!draft.value.group_format.includes('{姓名}') || !draft.value.group_format.includes('{手机号}')) return '名单格式需包含 {姓名} 和 {手机号}'
  return ''
})

type PositionDraft = {
  name:string; revision:string; snapshot:Pack; draft:Pick<typeof defaults,'persona'|'notice'|'group_format'>
  notes:string[]; required:string[]; errors:string[]; labels:string[]; warnings:string[]
}
function setPack(value?:Pack, data?:PositionDraft) {
  pack.value = value
  revision.value = data?.revision ?? ''
  problems.value = data?.errors ?? []
  labels.value = data?.labels ?? []
  warnings.value = data?.warnings ?? []
  chosen.value = value?.faqs.flatMap((item,i) => item.issue ? [] : [i]) ?? []
  locked.value = data?.required ?? value?.assets.map(item=>item.name) ?? []
  optional.value = []
}
watch([name, draft, mediaId, chosen, optional, pack], () => { reviewed.value = false }, {deep:true})
watch(confirming, () => {
  reviewed.value = false
  issue.value = ''
  formTop.value?.scrollIntoView({block:'start'})
}, {flush:'post'})

watch([editing, source, sourceId], async ([open, mode, id], _, onCleanup) => {
  imported.value = importing.value = confirming.value = reviewed.value = false
  notes.value = []
  if (!open || versioning.value) return
  setPack()
  issue.value = ''
  name.value = ''
  draft.value = {...defaults}
  mediaId.value = undefined
  if (mode === 'manual' || !id) return
  const controller = new AbortController()
  const {signal} = controller
  onCleanup(() => controller.abort())
  importing.value = true
  try {
    const {data} = await http.get<PositionDraft>(base + '/import/' + id, {params:{full:1},signal})
    if (signal.aborted) return
    name.value = data.name
    draft.value = {...defaults,...data.draft}
    notes.value = data.notes
    setPack(data.snapshot,data)
    imported.value = true
  } catch {
    if (!signal.aborted) issue.value = '导入失败，请检查岗位状态和发布权限后重试'
  } finally {
    if (!signal.aborted) importing.value = false
  }
})

async function load() {
  loading.value = true
  error.value = ''
  try {
    const {data} = await http.get(base)
    canPublish.value = data.can_publish === true
    canReview.value = data.can_review === true
    directPublish.value = data.direct_publish === true
    items.value = data.items
  } catch { error.value = '模板加载失败，请刷新重试' }
  finally { loading.value = false }
}
onMounted(load)

function statusLabel(item: Template) {
  if (item.review_status === 'pending') return ' · 待审核'
  if (item.review_status === 'returned') return ' · 已退回'
  if (item.can_install) return ''
  return item.published ? ' · 暂停安装' : ' · 已下架'
}

const reviewing = computed(() => canReview.value && selected.value?.review_status === 'pending')
const reviewFiles = computed(() => {
  const content = selected.value?.content
  return content?.snapshot?.assets ?? (content?.media ? [content.media] : [])
})
const previewUrls = ref<string[]>([])
const loaded = ref<boolean[]>([])
const mediaReady = computed(()=>reviewFiles.value.every((_,i)=>loaded.value[i]))
const checking = ref(false)
const report = ref<{ok:boolean;checks:Array<{key:string;ok:boolean;detail:string}>}>()
watch([showPreview, selected, position], async ([open,item,id],_,onCleanup) => {
  report.value = undefined
  checking.value = false
  if (!open || !item?.can_install || !id) return
  issue.value = ''
  const controller = new AbortController()
  const {signal} = controller
  onCleanup(()=>controller.abort())
  checking.value = true
  try {
    const {data} = await http.post(base+'/'+item.id+'/check',{position_id:id},{signal})
    if (!signal.aborted) report.value = data
  } catch {
    if (!signal.aborted) issue.value = '检查失败，请重新选择岗位'
  } finally {
    if (!signal.aborted) checking.value = false
  }
})

function mediaError() {
  issue.value = '无法预览该素材，请重新打开核对或退回模板'
}

watch([showPreview, selected], async ([open, item], _, onCleanup) => {
  if (!open || !item) return
  const controller = new AbortController()
  const {signal} = controller
  onCleanup(() => {
    controller.abort()
    previewUrls.value.forEach(url=>URL.revokeObjectURL(url))
    previewUrls.value = []
    loaded.value = []
  })
  if (reviewing.value) {
    try {
      for (const index of reviewFiles.value.keys()) {
        const {data} = await http.get<Blob>(base+'/'+item.id+'/review-media', {params:{index},responseType:'blob',signal})
        if (signal.aborted) return
        previewUrls.value[index] = URL.createObjectURL(data)
      }
    } catch { if (!signal.aborted) mediaError() }
  } else if (item.can_install) {
    try {
      const jobs = await activePositions()
      if (!signal.aborted) positions.value = jobs
    } catch { if (!signal.aborted) issue.value = '岗位加载失败，请重新打开预览' }
  }
})

function preview(item: Template) {
  issue.value = ''
  selected.value = item
  position.value = undefined
  positions.value = []
  showPreview.value = true
}

function review(decision: 'approved' | 'returned') {
  const item = selected.value
  if (!item || !reviewing.value) return
  return submit(async () => {
    await http.put(base+'/'+item.id+'/review', {decision})
    if (selected.value?.id === item.id) showPreview.value = false
    ElMessage.success(decision === 'approved' ? '已通过并上架' : '已退回')
    await load()
  })
}

async function activePositions() {
  const jobs: ServicePosition[] = []
  for (let page = 1; ; page++) {
    const {data} = await positionsApi.list({page, page_size:1000})
    jobs.push(...data.items)
    if (!data.items.length || jobs.length >= data.total) return jobs.filter(job => job.is_active !== false)
  }
}

let editSession = 0
async function edit(item?:Template) {
  const session = ++editSession
  versioning.value = !!item
  previous.value = item?.id
  setPack(item?.content.snapshot)
  source.value = item ? 'manual' : 'position'
  sourceId.value = undefined
  sources.value = []
  loadingOptions.value = true
  issue.value = ''
  name.value = item?.name || ''
  draft.value = {...defaults, ...item?.content}
  reviewed.value = false
  mediaId.value = undefined
  media.value = []
  editing.value = true
  try {
    const [files, jobs] = await Promise.allSettled([
      http.get<{items:Media[]}>('/api/v1/media'),
      item ? Promise.resolve([]) : activePositions(),
    ])
    if (session !== editSession) return
    if (jobs.status === 'fulfilled') sources.value = jobs.value
    else issue.value = '岗位加载失败，请重新打开发布模板'
    if (files.status === 'rejected') throw files.reason
    const {data} = files.value
    media.value = data.items.filter(file => !file.position_id)
    const previous = item?.content.media
    if (previous) {
      mediaId.value = media.value.find(file => file.name === previous.name && file.sha256 === previous.sha256)?.id
      if (!mediaId.value) issue.value = '原素材已变更，请重新选择公开素材或确认仅发布话术。'
    }
  } catch { issue.value = '素材列表加载失败，请检查后再发布' }
  finally { if (session === editSession) loadingOptions.value = false }
}

async function submit(operation:()=>Promise<void>) {
  if (busy.value) return
  issue.value = ''
  busy.value = true
  try { await operation() }
  catch (err:any) {
    const data = err.response?.data
    if (showPreview.value && data?.checks) report.value = data
    issue.value = data?.detail || '操作失败，请重试'
  }
  finally { busy.value = false }
}

function publish() {
  if (!reviewed.value || validation.value || (source.value === 'position' && !confirming.value)) return
  return submit(async () => {
    const {data} = await http.post(base, {
      name: name.value,
      ...(pack.value ? {
        source_position:sourceId.value, revision:revision.value, previous_version:previous.value,
        persona:draft.value.persona, notice:draft.value.notice, group_format:draft.value.group_format,
        faq_indices:chosen.value, assets:pack.value.assets.filter(file=>selectedFiles.value.includes(file.name))
          .map(({name,category})=>({name,category})),
      } : draft.value),
      media_id: mediaId.value,
      media_sha256: selectedMedia.value?.sha256,
      reviewed: reviewed.value,
    })
    editing.value = false
    ElMessage.success(data.review_status === 'pending' ? '模板已提交审核' : '模板已发布')
    await load()
  })
}
async function toggle(item:Template) {
  await submit(async () => {
    await http.put(base+'/'+item.id,{published:!item.published})
    await load()
  })
  if (issue.value) ElMessage.error(issue.value)
}
function install() {
  if (!report.value?.ok) return
  return submit(async () => {
    const {data} = await http.post(base+'/'+selected.value?.id+'/install',{position_id:position.value})
    ElMessage.success('已复制到草稿，请绑定企微和报名群后启用')
    showPreview.value = false
    await router.push({path:'/recruitment-flow',query:{position_id:String(data.position_id),edit:selected.value?.content.snapshot ? '1' : undefined}})
  })
}
</script>

<style scoped>
.checks { margin:12px 0; line-height:1.8; font-size:14px; }
.missing { color:var(--el-color-warning-dark-2); }
.market { display:grid; grid-template-columns:repeat(auto-fill,minmax(min(340px,100%),1fr)); gap:18px; }
article { display:flex; flex-direction:column; padding:22px; background:var(--el-bg-color); border:1px solid var(--el-border-color-lighter); border-radius:12px; }
header, footer { display:flex; align-items:center; gap:10px; }
h3 { margin:0; font-size:17px; overflow-wrap:anywhere; }
p, dd { white-space:pre-wrap; overflow-wrap:anywhere; line-height:1.65; color:var(--el-text-color-regular); }
p { display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden; }
.sequence { margin-top:auto; font-size:13px; color:var(--el-text-color-secondary); overflow-wrap:anywhere; }
footer { margin-top:20px; }
small { margin-top:8px; color:var(--el-text-color-secondary); }
video, img { display:block; max-width:100%; max-height:45vh; margin:auto; }
dt { font-weight:600; }
dd { margin:6px 0 18px; }
.destination { margin-top:20px; }
.source { margin-bottom:18px; }
.el-checkbox { white-space:normal; height:auto; }
.el-alert { margin-bottom:12px; }
</style>
