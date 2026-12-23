<template>
  <main class="workbench" aria-labelledby="workbench-title">
    <header class="workbench-header">
      <div class="heading">
        <h1 id="workbench-title">招聘工作台</h1>
        <p>{{ auth.user?.enterprise?.name || '永城招聘' }}</p>
      </div>
      <div class="controls">
        <label for="workbench-account">企微账号</label>
        <select id="workbench-account" v-model="account" @change="load(true)">
          <option value="">全部账号</option>
          <option v-for="item in accounts" :key="item.code" :value="item.code">{{ item.name || item.code }}</option>
        </select>
        <el-button :loading="loading" @click="load()">刷新</el-button>
      </div>
    </header>

    <div v-if="error" class="callout" role="alert">工作台暂无法读取 <el-button link type="primary" @click="load()">重试</el-button></div>
    <div v-else-if="!data" class="callout" role="status">正在加载工作台…</div>
    <template v-else>
      <div class="summary-meta"><span>{{ data.date }} · 北京时间</span><span>更新于 {{ clock(data.updated_at) }}</span></div>
      <dl class="metrics">
        <div><dt>今日新增咨询</dt><dd>{{ data.new_today }}</dd></div>
        <div>
          <dt>当前待回复</dt>
          <dd>{{ data.incomplete && !data.pending ? '—' : data.pending + (data.incomplete ? '+' : '') }}</dd>
          <small v-if="data.incomplete">{{ data.incomplete }} 个账号数据未同步或不完整</small>
        </div>
        <div><dt>今天面试 · 已确认登记</dt><dd>{{ data.interviews_today }}</dd></div>
        <div><dt>当前待转群</dt><dd>{{ data.group }}</dd></div>
      </dl>

      <div class="columns">
        <section class="panel">
          <header class="panel-header">
            <h2>接待待处理</h2>
            <router-link :to="{ name: 'conversations', query: account ? { device_code: account } : {} }">对话管理</router-link>
          </header>
          <p v-if="!data.tasks.length" class="empty">{{ data.incomplete ? '部分账号暂无法核对待处理记录。' : '当前没有待处理记录。' }}</p>
          <ul v-else class="records">
            <li v-for="task in data.tasks" :key="task.id">
              <div class="record-main">
                <strong>{{ task.name || '客户待核对' }}</strong>
                <span>{{ accountNames.get(task.device_code) || task.device_code }} · {{ task.at ? dateTime(task.at) : '未记录时间' }}</span>
              </div>
              <span class="badge" :class="{ attention: task.warning }">{{ task.label }}</span>
              <router-link :to="taskLink(task)">{{ task.registration ? '查看登记' : task.customer_id ? '查看对话' : '查看队列' }}</router-link>
            </li>
          </ul>
        </section>

        <section class="panel">
          <header class="panel-header">
            <h2>近期面试</h2>
            <router-link :to="archiveLink()">面试登记</router-link>
          </header>
          <p v-if="!data.slots.length" class="empty">未来 14 天暂无已确认面试或临时加场。</p>
          <ul v-else class="records">
            <li v-for="slot in data.slots" :key="[slot.position_id, slot.date, slot.start, slot.point].join('|')" class="slot">
              <div class="record-main">
                <strong>{{ shortDate(slot.date) }} {{ slot.start }}{{ slot.end ? '–' + slot.end : '' }}</strong>
                <span>{{ slot.position }}<template v-if="slot.point"> · {{ slot.point }}</template></span>
              </div>
              <div class="slot-actions">
                <router-link :to="archiveLink(slot)">已确认 {{ slot.count }} 条</router-link>
                <router-link v-if="slot.extra" :to="{ name: 'service-positions', query: { position_id: slot.position_id, interview: '1' } }">临时加场</router-link>
              </div>
            </li>
          </ul>
        </section>
      </div>

      <section class="panel reports">
        <header class="panel-header">
          <h2>近 7 天招聘进展</h2>
          <router-link :to="{ name: 'device-report' }">设备报表与系统状态</router-link>
        </header>
        <div v-if="data.trend.length" class="trend">
          <div v-for="day in data.trend" :key="day.date" class="trend-day" :title="shortDate(day.date) + ' · 新增咨询 ' + day.total + ' · 其中已邀约 ' + day.invited">
            <span>{{ day.total }} / {{ day.invited }}</span>
            <div class="track"><i :style="{ width: (day.total / trendMax * 100) + '%' }" /></div>
            <small>{{ shortDate(day.date) }}</small>
          </div>
        </div>
        <p class="empty">{{ data.trend.length ? '新增咨询 / 其中已邀约' : '暂无咨询趋势。' }}</p>
      </section>
    </template>
  </main>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import http from '../api/http'
import { useAuthStore } from '../stores/auth'

type Task = {
  id: string; device_code: string; name: string; label: string; at: number;
  customer_id?: number; registration?: string; warning?: boolean;
}
type Slot = { date: string; start: string; end: string; position: string; position_id: number; point: string; count: number; extra: boolean }
type Account = { code: string; name: string }
type Home = {
  date: string; updated_at: string; accounts: Account[];
  new_today: number; pending: number; interviews_today: number; group: number; incomplete: number;
  tasks: Task[]; slots: Slot[]; trend: { date: string; total: number; invited: number }[];
}

const auth = useAuthStore()
const route = useRoute()
const router = useRouter()
const account = ref(typeof route.query.device_code === 'string' ? route.query.device_code : '')
const data = ref<Home>()
const accounts = ref<Account[]>([])
const loading = ref(false)
const error = ref(false)
const accountNames = computed(() => new Map(accounts.value.map(item => [item.code, item.name])))
const trendMax = computed(() => Math.max(1, ...(data.value?.trend.map(day => day.total) || [])))
const clockFormat = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const fullFormat = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const clock = (value: string) => clockFormat.format(new Date(value))
const dateTime = (value: number) => fullFormat.format(new Date(value))
const shortDate = (value: string) => value.slice(5).replace('-', '/')
let version = 0
let poll: ReturnType<typeof setInterval>

async function load(change = false) {
  const request = ++version
  const code = account.value
  if (change) {
    data.value = undefined
    void router.replace({ name: 'dashboard', query: code ? { device_code: code } : {} })
  }
  error.value = false
  loading.value = true
  try {
    const response = await http.get<Home>('/api/v1/agent/recruitment-home', { params: code ? { device_code: code } : {} })
    if (request !== version) return
    data.value = response.data
    accounts.value = response.data.accounts
  } catch {
    if (request === version) error.value = true
  } finally {
    if (request === version) loading.value = false
  }
}

function archiveLink(slot?: Slot, registration?: string, device = account.value) {
  return { name: 'archive', query: { device_code: device || undefined, registration,
    interview_date: slot?.date, position_id: slot?.position_id || undefined,
    interview_time: slot?.start, interview_end: slot?.end || undefined, interview_point: slot?.point || undefined,
    confirmed: slot ? '1' : undefined } }
}

function taskLink(task: Task) {
  if (task.registration) return archiveLink(undefined, task.registration, task.device_code)
  return { name: 'conversations', query: { device_code: task.device_code,
    customer_id: task.customer_id, queue: task.customer_id ? undefined : '1' } }
}

onMounted(() => {
  void load()
  poll = setInterval(() => { if (!loading.value && !document.hidden) void load() }, 30_000)
})
onUnmounted(() => { ++version; clearInterval(poll) })
</script>

<style scoped>
.workbench { --line: #dce3eb; --ink: #182841; --muted: #536478; --accent: #254d9a; color: var(--ink); max-width: 1440px; margin: 0 auto; }
.workbench-header, .panel-header, .summary-meta, .controls { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
.workbench-header { margin-bottom: 24px; flex-wrap: wrap; }
.heading h1 { margin: 0 0 5px; font-size: clamp(24px, 3vw, 34px); line-height: 1.22; letter-spacing: -.035em; }
.heading p, .summary-meta, .record-main span, .empty { color: var(--muted); }
.heading p { margin: 0; font-size: 14px; }
.controls { flex-wrap: wrap; font-size: 14px; }
.controls select { min-height: 34px; border: 1px solid var(--line); border-radius: 6px; padding: 0 8px; color: var(--ink); background: #fff; max-width: 245px; }
.summary-meta { justify-content: flex-start; gap: 20px; font-size: 13px; margin-bottom: 8px; }
.metrics { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); margin: 0 0 16px; border: 1px solid var(--line); border-radius: 9px; background: #fff; }
.metrics > div { padding: 15px 17px; min-height: 104px; border-inline-end: 1px solid var(--line); box-sizing: border-box; }
.metrics > div:last-child { border-inline-end: 0; }
.metrics dt, .metrics small { color: var(--muted); font-size: 13px; }
.metrics dd { margin: 5px 0 0; font-size: 28px; font-weight: 650; font-variant-numeric: tabular-nums; }
.metrics small { display: block; margin-top: 3px; }
.columns { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr); gap: 16px; align-items: start; }
.panel, .callout { border: 1px solid var(--line); border-radius: 9px; background: #fff; min-width: 0; }
.panel-header { min-height: 52px; padding: 0 16px; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
.panel h2 { margin: 0; font-size: 16px; }
.workbench a { color: var(--accent); font-size: 13px; text-decoration: none; white-space: nowrap; }
.workbench a:hover { text-decoration: underline; }
.records { list-style: none; padding: 0; margin: 0; max-height: 390px; overflow-y: auto; }
.records li { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; align-items: center; gap: 12px; padding: 10px 16px; min-height: 42px; border-bottom: 1px solid #edf0f4; }
.records li:last-child { border-bottom: 0; }
.records .slot { grid-template-columns: minmax(0, 1fr) auto; }
.record-main { min-width: 0; display: grid; gap: 4px; }
.record-main strong { font-size: 14px; overflow-wrap: anywhere; }
.record-main span, .empty { font-size: 13px; line-height: 1.4; }
.slot-actions { display: grid; gap: 5px; justify-items: end; }
.badge { padding: 4px 7px; border-radius: 4px; background: #eff4fb; color: #34547f; font-size: 12px; }
.badge.attention { color: #8a4512; background: #fff1df; }
.empty, .callout { margin: 0; padding: 16px; }
.reports { margin-top: 16px; }
.trend { display: grid; grid-template-columns: repeat(auto-fit, minmax(72px, 1fr)); gap: 12px; padding: 14px 16px 0; }
.trend-day { display: grid; gap: 5px; font-size: 13px; color: var(--muted); }
.track { height: 4px; background: #e8eff8; border-radius: 2px; }
.track i { display: block; background: #527fbd; height: 100%; border-radius: inherit; }
@media (max-width: 960px) { .columns { grid-template-columns: 1fr; } }
@media (max-width: 560px) {
  .metrics { grid-template-columns: 1fr 1fr; }
  .metrics > div:nth-child(2) { border-inline-end: 0; }
  .metrics > div:nth-child(-n+2) { border-bottom: 1px solid var(--line); }
  .records li { gap: 6px; padding-inline: 8px; }
}
</style>