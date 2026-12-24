<template>
  <section class="talent">
    <div class="page-header">
      <h2 class="page-title">人才库</h2>
      <el-button :icon="Refresh" :loading="loading" @click="load()">刷新</el-button>
    </div>
    <el-tabs v-model="view" @tab-change="resetPage">
      <el-tab-pane label="全部人才" name="all" />
      <el-tab-pane label="资料异常" name="issues" />
    </el-tabs>
    <div class="filters">
      <el-select v-if="result.sources" v-model="source" clearable filterable placeholder="全部来源企业"
        aria-label="来源企业" @change="changeSource">
        <el-option v-for="company in result.sources" :key="company.id" :value="company.id" :label="sourceLabel(company)" />
      </el-select>
      <el-input v-model="keyword" :prefix-icon="Search" placeholder="搜索姓名或手机号" aria-label="搜索姓名或手机号"
        clearable maxlength="80" @input="search" @keydown.enter.prevent="resetPage" />
      <el-select v-model="factory" clearable filterable placeholder="全部面试工厂" aria-label="面试工厂" @change="resetPage">
        <el-option v-for="item in result.factories" :key="item" :label="item" :value="item" />
      </el-select>
      <span v-if="!error" class="count">{{ result.unavailable?.length ? '已读取' : '共' }} {{ result.total }} {{ view === 'issues' ? '条' : '人' }}</span>
    </div>
    <el-alert v-if="error" type="error" :closable="false" :title="error" />
    <el-alert v-else-if="result.unavailable?.length" type="warning" :closable="false"
      :title="result.unavailable.join('、') + ' 读取失败，汇总仅包含可用来源'" />
    <div v-if="compact" v-loading="loading" class="mobile-list">
      <p v-if="!result.items.length">{{ emptyText }}</p>
      <article v-for="(person, index) in result.items" :key="index">
        <small v-if="person.enterprise_id !== undefined">{{ sourceLabels.get(person.enterprise_id) }}</small>
        <div class="contact">
          <button class="person" @click="open(person)">{{ person.name || '查看缺名记录' }}</button>
          <span class="number">{{ person.phone || '缺手机号' }}</span>
        </div>
        <p v-if="person.issues.length" class="issues">{{ person.issues.join(' · ') }}</p>
        <div v-for="(visit,index) in person.history" :key="index" class="visit">
          {{ visit.factory || '待补工厂' }}
          <span v-if="visit.interview_date">{{ visit.interview_date }} 面试</span>
        </div>
        <small>{{ timeLabel }} {{ localTime(person.history[0]!.collected_at) }}</small>
      </article>
    </div>
    <el-table v-else v-loading="loading" :data="result.items" :empty-text="emptyText">
      <el-table-column v-if="result.sources" label="来源企业" min-width="175">
        <template #default="{row}">{{ sourceLabels.get(row.enterprise_id) }}</template>
      </el-table-column>
      <el-table-column label="姓名" min-width="120">
        <template #default="{row}">
          <button class="person" @click="open(row)">{{ row.name || '查看缺名记录' }}</button>
        </template>
      </el-table-column>
      <el-table-column v-if="view === 'issues'" label="异常原因" min-width="175">
        <template #default="{row}"><span class="issues">{{ row.issues.join(' · ') }}</span></template>
      </el-table-column>
      <el-table-column prop="phone" label="手机号" min-width="145">
        <template #default="{row}"><span class="number">{{ row.phone || '缺手机号' }}</span></template>
      </el-table-column>
      <el-table-column label="面试工厂" min-width="235">
        <template #default="{row}">
          <div v-for="(visit,index) in row.history" :key="index" class="visit">
            {{ visit.factory || '待补工厂' }}
            <span v-if="visit.interview_date">{{ visit.interview_date }} 面试</span>
          </div>
        </template>
      </el-table-column>
      <el-table-column :label="timeLabel" min-width="165">
        <template #default="{row}">{{ localTime(row.history[0].collected_at) }}</template>
      </el-table-column>
    </el-table>
    <el-pagination v-if="result.total > size" :current-page="page" :page-size="size" :total="result.total"
      :pager-count="5" :layout="compact ? 'prev, slot, next' : 'prev, pager, next'" background @current-change="goTo">
      <span>{{ page }} / {{ Math.ceil(result.total / size) }}</span>
    </el-pagination>
    <el-drawer :model-value="!!selected" :size="compact ? '100%' : '540px'" title="人才详情"
      destroy-on-close append-to-body @close="selectedKey = ''">
      <div v-if="selected" class="details">
        <small v-if="selected.enterprise_id !== undefined">{{ sourceLabels.get(selected.enterprise_id) }}</small>
        <div class="identity">
          <h3>{{ selected.name || '缺姓名' }}</h3>
          <span class="number">{{ selected.phone || '缺手机号' }}</span>
        </div>
        <p v-if="selected.issues.length" class="issues">{{ selected.issues.join(' · ') }}</p>
        <h4>来源记录 <span>{{ selected.records.length }}</span></h4>
        <article v-for="(record,index) in selected.records" :key="index">
          <header>
            <strong>{{ record.factory || '待补工厂' }}</strong>
            <span v-if="record.interview_date">{{ record.interview_date }} {{ record.interview_time }}</span>
          </header>
          <dl>
            <dt>资料来源</dt><dd>{{ record.source }} <span v-if="record.source_id">#{{ record.source_id }}</span></dd>
            <dt>{{ record.complete ? '资料收录' : '来源记录时间' }}</dt><dd>{{ localTime(record.collected_at) }}</dd>
            <dt>企微账号</dt><dd>{{ record.account_id || '待核实' }}</dd>
            <template v-if="record.session">
              <dt>原会话</dt><dd>{{ record.session }} · #{{ record.chat_id }}</dd>
            </template>
            <template v-for="field in referenceFields" :key="field.key">
              <template v-if="record.references?.[field.key]">
                <dt>{{ field.title }}</dt>
                <dd>{{ localTime(record.references[field.key]!.at) }} · 消息 #{{ record.references[field.key]!.id }}</dd>
              </template>
            </template>
          </dl>
          <h5>招聘进度</h5>
          <div v-if="record.progress.length" class="progress">
            <el-tag v-for="step in record.progress" :key="step" effect="plain" round>{{ step }}</el-tag>
          </div>
          <small v-else-if="!record.notice && !record.group">暂无可核实的进度记录</small>
          <div v-for="item in receipts(record)" :key="item.title" class="receipt">
            <span :class="item.value?.status">{{ item.title }}</span>
            <small v-if="item.value?.at">{{ localTime(item.value.at) }}</small>
            <small v-if="item.value?.message_id">回执 {{ item.value.message_id }}</small>
          </div>
        </article>
      </div>
    </el-drawer>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { Refresh, Search } from '@element-plus/icons-vue'
import http from '../api/http'

type Company = { id:number; name:string; slug:string }
type Visit = { factory:string; interview_date:string; collected_at:string | null }
type Receipt = { status:string; at?:number; message_id?:string }
type Evidence = Visit & {
  source:string; source_id:number | null; complete:boolean; interview_time:string | null
  account_id?:string; session?:string; chat_id?:number
  references?:Partial<Record<'name'|'phone',{id:number; at:string}>>
  progress:string[]; notice?:Receipt; group?:Receipt
}
type Person = { enterprise_id?:number; name:string; phone:string; history:Visit[]; records:Evidence[]; issues:string[] }
type Results = { items:Person[]; factories:string[]; total:number; sources?:Company[]; unavailable?:string[] }
const result = ref<Results>({items:[], factories:[], total:0})
const view = ref('all')
const timeLabel = computed(() => view.value === 'issues' ? '记录时间' : '最近收录时间')
const referenceFields = [{ key:'name', title:'含姓名来信' }, { key:'phone', title:'含手机来信' }] as const
const deliveryLabels:Record<string,string> = {
  queued:'待发送', claimed:'发送中', failed:'发送失败', unknown:'回执待核实',
}
function receipts(record:Evidence) {
  const confirmed = record.progress.includes('已确认面试')
  return [
    { value:record.notice, label:'私聊面试通知', success:'面试通知已发至私聊' },
    { value:record.group, label:'报名群名单', success:'名单已发至报名群' },
  ].filter(item => confirmed || item.value).map(({value,label,success}) => ({
    value, title:value?.status === 'sent' ? success : label + ' · ' + (deliveryLabels[value?.status || ''] || '暂无匹配回执'),
  }))
}
const selectedKey = ref('')
function personKey(person:Person) {
  const origin = person.records[0]!
  return JSON.stringify([person.enterprise_id, person.name, person.phone,
    origin.complete ? null : [origin.source, origin.source_id, origin.factory, origin.interview_date]])
}
function open(person:Person) { selectedKey.value = personKey(person) }
const selected = computed(() => result.value.items.find(person => personKey(person) === selectedKey.value))
const compactQuery = window.matchMedia('(max-width: 760px)')
const compact = ref(compactQuery.matches)
function resize() { compact.value = compactQuery.matches }
const keyword = ref('')
const factory = ref<string>()
const source = ref<number>()
const loading = ref(false)
const error = ref('')
const size = 30
const page = ref(1)
let pending: AbortController | undefined
let debounce: number | undefined
let refresh: number | undefined
const sourceLabel = (company:Company) => company.slug ? company.name + ' · ' + company.slug : company.name
const sourceLabels = computed(() => new Map(result.value.sources?.map(item => [item.id, sourceLabel(item)])))
const emptyText = computed(() => {
  if (error.value || result.value.unavailable?.length) return '未读取到人才记录'
  if (view.value === 'issues') return '当前范围内没有资料异常'
  if (keyword.value.trim() || factory.value) return '没有符合条件的人才'
  return '收齐姓名、手机号和面试工厂后，人员会自动出现在这里'
})
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone:'Asia/Shanghai', year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hour12:false,
})
function localTime(value:string | number | null) {
  if (!value) return '时间待核实'
  const date = new Date(typeof value === 'string' ? value.replace(' ', 'T') + 'Z' : value)
  return Number.isFinite(date.getTime()) ? dateFormat.format(date) : '时间待核实'
}

async function load(quiet = false): Promise<void> {
  window.clearTimeout(debounce)
  debounce = undefined
  pending?.abort()
  const request = new AbortController()
  pending = request
  loading.value = !quiet
  try {
    const {data} = await http.post<Results>('/api/v1/agent/talent/search', {
      enterprise_id:source.value ?? undefined, keyword:keyword.value.trim(), factory:factory.value || undefined,
      view:view.value, page:page.value, page_size:size,
    }, {signal:request.signal})
    if (request.signal.aborted) return
    if (page.value > 1 && !data.items.length) {
      page.value = 1
      return load()
    }
    error.value = ''
    result.value = data
    if (!selected.value) selectedKey.value = ''
  } catch {
    if (request.signal.aborted) return
    selectedKey.value = ''
    result.value = {items:[], factories:[], total:0}
    error.value = '人才库读取失败，请刷新重试'
  } finally {
    if (pending === request) {
      pending = undefined
      loading.value = false
    }
  }
}
function goTo(number:number) {
  selectedKey.value = ''
  page.value = number
  void load()
}
function resetPage() { goTo(1) }
function changeSource() {
  factory.value = undefined
  resetPage()
}
function search() {
  pending?.abort()
  window.clearTimeout(debounce)
  debounce = window.setTimeout(resetPage, 300)
}
function syncVisible() {
  if (!document.hidden && !pending && debounce === undefined) void load(true)
}
onMounted(() => {
  void load()
  refresh = window.setInterval(syncVisible, 30000)
  compactQuery.addEventListener('change', resize)
  document.addEventListener('visibilitychange', syncVisible)
})
onUnmounted(() => {
  pending?.abort()
  window.clearInterval(refresh)
  window.clearTimeout(debounce)
  compactQuery.removeEventListener('change', resize)
  document.removeEventListener('visibilitychange', syncVisible)
})
</script>

<style scoped>
.talent { min-width: 0; }
.person { padding: 3px 0; font: inherit; font-weight: 600; color: var(--el-color-primary); border: 0; cursor: pointer; background: none; }
.person:hover { text-decoration: underline; }
.issues { color: var(--el-color-warning-dark-2); margin: 4px 0; font-size: 13px; }
.details { overflow-wrap: anywhere; font-size: 14px; }
.details small, .details h4 span, .details dt { color: var(--el-text-color-regular); font-weight: 400; }
.identity, .details header, .progress { display: flex; gap: 8px 12px; align-items: baseline; flex-wrap: wrap; }
.identity { margin: 6px 0; font-size: 18px; }
.identity h3 { margin: 0; }
.details h4 { margin: 24px 0 10px; font-size: 16px; }
.details article { border-top: 1px solid var(--el-border-color); padding: 18px 0; }
.details header { justify-content: space-between; }
.details header strong { font-size: 16px; }
.details dl { display: grid; grid-template-columns: 90px minmax(0, 1fr); gap: 6px; line-height: 1.6; }
.details dd { margin: 0; }
.details h5 { margin: 16px 0 8px; font-size: inherit; }
.receipt { display: grid; gap: 3px; margin-top: 10px; }
.sent { color: var(--el-color-success-dark-2); }
.failed { color: var(--el-color-danger); }
.filters { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 18px; }
.filters .el-select { width: 228px; }
.filters .el-input { width: 265px; }
.count { margin-left: auto; color: var(--el-text-color-regular); font-variant-numeric: tabular-nums; }
.number { font-variant-numeric: tabular-nums; }
.visit { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 12px; padding: 3px 0; }
.visit span { color: var(--el-text-color-secondary); font-size: 12px; }
.el-alert { margin-bottom: 14px; }
.el-pagination { justify-content: end; margin-top: 20px; }
.mobile-list { background: var(--el-bg-color); border-radius: 18px; padding: 0 16px; overflow-wrap: anywhere; }
.mobile-list article, .mobile-list p { padding: 14px 0; }
.mobile-list article + article { border-top: 1px solid var(--el-border-color-light); }
.mobile-list small { color: var(--el-text-color-regular); }
.contact { display: flex; justify-content: space-between; gap: 8px; flex-wrap: wrap; margin: 4px 0; }
@media (max-width: 760px) {
  .filters .el-select, .filters .el-input { width: 100%; }
  .el-pagination { justify-content: center; }
}
</style>
