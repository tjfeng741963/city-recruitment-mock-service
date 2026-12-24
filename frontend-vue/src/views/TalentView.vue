<template>
  <section class="talent">
    <div class="page-header">
      <h2 class="page-title">人才库</h2>
      <el-button :icon="Refresh" :loading="loading" @click="load()">刷新</el-button>
    </div>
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
      <span v-if="!error" class="count">{{ result.unavailable?.length ? '已读取' : '共' }} {{ result.total }} 人</span>
    </div>
    <el-alert v-if="error" type="error" :closable="false" :title="error" />
    <el-alert v-else-if="result.unavailable?.length" type="warning" :closable="false"
      :title="result.unavailable.join('、') + ' 读取失败，汇总仅包含可用来源'" />
    <div v-if="compact" v-loading="loading" class="mobile-list">
      <p v-if="!result.items.length">{{ emptyText }}</p>
      <article v-for="person in result.items" :key="JSON.stringify([person.enterprise_id, person.name, person.phone])">
        <small v-if="person.enterprise_id !== undefined">{{ sourceLabels.get(person.enterprise_id) }}</small>
        <div class="contact"><strong>{{ person.name }}</strong><span class="number">{{ person.phone }}</span></div>
        <div v-for="(visit,index) in person.history" :key="index" class="visit">
          {{ visit.factory }}
          <span v-if="visit.interview_date">{{ visit.interview_date }} 面试</span>
        </div>
        <small>最近收录 {{ localTime(person.history[0]!.collected_at) }}</small>
      </article>
    </div>
    <el-table v-else v-loading="loading" :data="result.items" :empty-text="emptyText">
      <el-table-column v-if="result.sources" label="来源企业" min-width="175">
        <template #default="{row}">{{ sourceLabels.get(row.enterprise_id) }}</template>
      </el-table-column>
      <el-table-column prop="name" label="姓名" min-width="120" />
      <el-table-column prop="phone" label="手机号" min-width="145">
        <template #default="{row}"><span class="number">{{ row.phone }}</span></template>
      </el-table-column>
      <el-table-column label="面试工厂" min-width="235">
        <template #default="{row}">
          <div v-for="(visit,index) in row.history" :key="index" class="visit">
            {{ visit.factory }}
            <span v-if="visit.interview_date">{{ visit.interview_date }} 面试</span>
          </div>
        </template>
      </el-table-column>
      <el-table-column label="最近收录时间" min-width="165">
        <template #default="{row}">{{ localTime(row.history[0].collected_at) }}</template>
      </el-table-column>
    </el-table>
    <el-pagination v-if="result.total > size" :current-page="page" :page-size="size" :total="result.total"
      :pager-count="5" :layout="compact ? 'prev, slot, next' : 'prev, pager, next'" background @current-change="goTo">
      <span>{{ page }} / {{ Math.ceil(result.total / size) }}</span>
    </el-pagination>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { Refresh, Search } from '@element-plus/icons-vue'
import http from '../api/http'

type Company = { id:number; name:string; slug:string }
type Visit = { factory:string; interview_date:string; collected_at:string }
type Person = { enterprise_id?:number; name:string; phone:string; history:Visit[] }
type Results = { items:Person[]; factories:string[]; total:number; sources?:Company[]; unavailable?:string[] }
const result = ref<Results>({items:[], factories:[], total:0})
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
  if (keyword.value.trim() || factory.value) return '没有符合条件的人才'
  return '收齐姓名、手机号和面试工厂后，人员会自动出现在这里'
})
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone:'Asia/Shanghai', year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hour12:false,
})
function localTime(value:string) {
  return dateFormat.format(new Date(value.replace(' ', 'T') + 'Z'))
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
      page:page.value, page_size:size,
    }, {signal:request.signal})
    if (request.signal.aborted) return
    if (page.value > 1 && !data.items.length) {
      page.value = 1
      return load()
    }
    error.value = ''
    result.value = data
  } catch {
    if (request.signal.aborted) return
    result.value = {items:[], factories:[], total:0, sources:result.value.sources}
    error.value = '人才库读取失败，请刷新重试'
  } finally {
    if (pending === request) {
      pending = undefined
      loading.value = false
    }
  }
}
function goTo(number:number) {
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
