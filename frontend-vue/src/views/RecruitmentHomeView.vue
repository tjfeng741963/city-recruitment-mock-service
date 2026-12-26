<template>
  <section class="recruit-view" aria-labelledby="workbench-title">
    <header class="rv-header">
      <div>
        <h1 id="workbench-title">招聘工作台</h1>
        <p class="rv-meta">{{ auth.user?.enterprise?.name || '永城招聘' }}<template v-if="data"> · {{ data.date }} · <span class="stamp">北京时间 {{ clock(data.updated_at) }} 更新</span></template></p>
      </div>
      <div class="rv-actions">
        <el-select v-model="account" filterable aria-label="企微账号" placeholder="全部企微账号" @change="switchAccount">
          <template #prefix><el-icon><User /></el-icon></template>
          <el-option label="全部企微账号" value="" />
          <el-option v-for="item in accounts" :key="item.code" :value="item.code" :label="item.name || item.code" />
        </el-select>
        <el-button :loading="loading" @click="load"><el-icon v-if="!loading"><Refresh /></el-icon>刷新</el-button>
      </div>
    </header>
    <el-alert v-if="error" type="error" :closable="false" show-icon :title="data ? '刷新失败，当前显示上次结果' : '工作台暂时无法读取，请刷新或切换账号'" />
    <el-skeleton v-if="!data && loading" animated :rows="7" />
    <template v-if="data">
      <dl class="rv-pane focus-band">
        <div v-for="metric in metrics" :key="metric.title">
          <dt><el-icon><component :is="metric.icon" /></el-icon>{{ metric.title }}</dt>
          <dd>{{ metric.value }}</dd>
          <dd class="rv-meta">{{ metric.note }}</dd>
        </div>
      </dl>
      <div class="rv-pair">
        <section class="rv-pane inbox-pane">
          <header class="rv-title">
            <h2><el-icon><ChatLineSquare /></el-icon>接待待处理</h2>
            <router-link :to="{ name: 'conversations', query: accountQuery }">对话管理<el-icon><ArrowRight /></el-icon></router-link>
          </header>
          <el-radio-group v-model="tab" aria-label="待办分类" size="small">
            <el-radio-button value="tasks">当前 {{ data.task_total }}</el-radio-button>
            <el-radio-button value="history">历史遗留 {{ data.history_total }}</el-radio-button>
            <el-radio-button value="sync">同步异常 {{ data.incomplete }}</el-radio-button>
          </el-radio-group>
          <div v-if="tab === 'sync'">
            <ul v-if="data.sync_issues.length" class="rv-scroll">
              <li v-for="issue in data.sync_issues" :key="issue.code" class="inbox-row">
                <div><b class="rv-cut">{{ accountNames.get(issue.code) || issue.code }}</b><span class="rv-meta rv-cut">{{ issue.code }}</span></div>
                <span class="rv-bad">{{ reasons[issue.reason] }}</span>
                <router-link :to="{ name: 'conversations', query: { device_code: issue.code, queue: '1' } }">查看队列</router-link>
              </li>
            </ul>
            <p v-else class="rv-empty">{{ accounts.length ? '所选账号的回复队列均已同步' : '暂无可用账号' }}</p>
          </div>
          <template v-else>
            <ul v-if="data[tab].length" class="rv-scroll">
              <li v-for="task in data[tab]" :key="task.id" class="inbox-row">
                <div>
                  <b class="rv-cut" :title="task.name">{{ task.name.trim() || '未显示昵称' }}</b>
                  <span class="rv-meta rv-cut">{{ task.at ? dateTime(task.at) : '时间未知' }} · {{ accountNames.get(task.device_code) || task.device_code }}</span>
                </div>
                <el-tag :type="task.warning ? 'warning' : 'primary'" effect="light" :disable-transitions="true">{{ task.label }}</el-tag>
                <router-link :to="taskLink(task)">{{ task.registration ? '查看登记' : task.customer_id ? '查看对话' : '查看队列' }}</router-link>
              </li>
            </ul>
            <p v-else class="rv-empty">{{ tab === 'history' ? '暂无历史遗留记录' : data.incomplete ? '已同步范围内暂无待办，部分账号仍需核对' : '暂无当前待办' }}</p>
            <p v-if="(tab === 'history' ? data.history_total : data.task_total) > data[tab].length" class="rv-meta limit-note">显示前 {{ data[tab].length }} 项</p>
          </template>
        </section>
        <section class="rv-pane">
          <header class="rv-title">
            <h2><el-icon><Calendar /></el-icon>近期面试</h2>
            <router-link :to="archiveLink()">面试登记<el-icon><ArrowRight /></el-icon></router-link>
          </header>
          <ul v-if="data.slots.length" class="rv-scroll schedule">
            <li v-for="slot in data.slots" :key="[slot.position_id, slot.date, slot.start, slot.end, slot.point, slot.extra].join('|')">
              <div class="date-block" :class="{ today: slot.date === data.date }">
                <span>{{ slot.date === data.date ? '今天' : weekday(slot.date) }}</span>
                <b>{{ shortDate(slot.date) }}</b>
              </div>
              <div>
                <b>{{ slot.start }}{{ slot.end ? '–' + slot.end : '' }}</b>
                <router-link v-if="slot.extra" class="extra-slot" :to="{ name: 'service-positions', query: { position_id: slot.position_id, interview: '1' } }">临时加场</router-link>
                <span class="rv-meta rv-cut" :title="[slot.position, slot.point].join(' · ')">{{ slot.position }}<template v-if="slot.point"> · {{ slot.point }}</template></span>
              </div>
              <router-link :to="archiveLink(slot)">已确认 {{ slot.count }} 人<el-icon><ArrowRight /></el-icon></router-link>
            </li>
          </ul>
          <p v-else class="rv-empty">未来 14 天暂无已确认面试或临时加场</p>
        </section>
      </div>
      <section class="rv-pane weekly">
        <header class="rv-title">
          <h2><el-icon><TrendCharts /></el-icon>近 7 天招聘进展</h2>
          <router-link :to="{ name: 'device-report', query: accountQuery }">设备报表与系统状态<el-icon><ArrowRight /></el-icon></router-link>
        </header>
        <div class="rv-actions">
          <span class="rv-key">新增会话</span><span class="rv-key">其中已邀约</span>
        </div>
        <div class="week-bars">
          <el-tooltip v-for="day in data.trend" :key="day.date" :content="daySummary(day)" placement="top">
            <div tabindex="0" role="img" :aria-label="daySummary(day)">
              <div class="bar-set">
                <i :style="{ height: day.total / trendMax * 100 + '%' }"><b>{{ day.total }}</b></i>
                <i :style="{ height: day.invited / trendMax * 100 + '%' }"><b>{{ day.invited }}</b></i>
              </div>
              <span>{{ shortDate(day.date) }}</span>
            </div>
          </el-tooltip>
        </div>
      </section>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import '../styles/recruitment.css'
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
  substantive_today: number; task_total: number; history_total: number; history: Task[];
  sync_issues: { code: string; reason: string }[];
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
const weekdayFormatter = new Intl.DateTimeFormat('zh-CN', { weekday: 'short', timeZone: 'Asia/Shanghai' })
const weekday = (date: string) => weekdayFormatter.format(new Date(date))
const daySummary = (day: Home['trend'][number]) => day.date + ' 新增会话 ' + day.total + '，其中已邀约 ' + day.invited
const reasons: Record<string, string> = { missing: '尚未同步', stale: '同步已过期', truncated: '队列不完整' }
const tab = ref<'tasks' | 'history' | 'sync'>('tasks')
const accountQuery = computed(() => account.value ? { device_code: account.value } : {})
const metrics = computed(() => {
  const home = data.value
  if (!home) return []
  const count = account.value ? 1 : accounts.value.length
  return [
    { title: '今日新增会话', icon: 'UserFilled', value: home.new_today, note: '非系统来信 ' + home.substantive_today + ' 人' },
    { title: '当前待回复', icon: 'ChatDotRound',
      value: count && (!home.incomplete || home.pending) ? home.pending + (home.incomplete ? '+' : '') : '—',
      note: home.incomplete ? home.incomplete + ' 个账号同步异常' : count ? '仅计可执行队列' : '暂无可用账号' },
    { title: '今日面试', icon: 'Calendar', value: home.interviews_today, note: '已确认，含同行人' },
    { title: '当前待转群', icon: 'Position', value: home.group, note: '已约，待核对群回执' },
  ]
})
let version = 0
let poll: ReturnType<typeof setInterval>

function switchAccount() {
  void router.replace({ name: 'dashboard', query: accountQuery.value })
}

async function load() {
  const request = ++version
  const code = account.value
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
.recruit-view .focus-band { display: grid; grid-template-columns: repeat(4, minmax(0,1fr)); padding: 21px 0; }
.focus-band > div { padding: 0 var(--pad); }
.focus-band > div + div { border-left: 1px solid var(--line); }
.focus-band dt { display: flex; align-items: center; gap: 8px; color: #42546e; font-weight: 550; }
.focus-band dt .el-icon { font-size: 18px; color: var(--accent); }
.focus-band > div:nth-child(2) .el-icon { color: #bd661d; }
.focus-band > div:nth-child(3) .el-icon { color: var(--teal); }
.focus-band > div:nth-child(4) .el-icon { color: #7059c8; }
.focus-band dd:first-of-type { font-size: 32px; font-weight: 670; letter-spacing: -.8px; line-height: 1.35; margin: 6px 0 2px; }
.inbox-pane .el-radio-group { margin: 0 0 8px; }
.inbox-row, .schedule li { display: grid; grid-template-columns: minmax(0,1fr) auto auto; gap: 14px; align-items: center; padding: 13px 0; }
.inbox-row + .inbox-row, .schedule li + li { border-top: 1px solid var(--line); }
.inbox-row b, .schedule b { font-size: 15px; font-weight: 600; line-height: 1.7; }
.schedule li { grid-template-columns: auto minmax(0,1fr) auto; }
.schedule li:first-child { padding-top: 6px; }
.date-block { background: #f1f5fb; color: #465b78; border-radius: 12px; display: grid; text-align: center; padding: 7px 10px 4px; font-size: 12px; }
.date-block.today { color: var(--accent); background: #eaf2ff; }
.extra-slot { margin-left: 8px; color: var(--teal); font-size: 12px; }
.limit-note { padding: 8px 0; }
.recruit-view .weekly { padding-bottom: 18px; }
.inbox-pane, .recruit-view .rv-pair .rv-pane { padding-bottom: 6px; }
.recruit-view .rv-actions .el-button .el-icon { margin-right: 5px; }
.inbox-pane :deep(.el-radio-button__inner) { padding: 7px 14px; font-size: 13px; }
.week-bars { display: grid; grid-template-columns: repeat(7,minmax(0,1fr)); margin-top: 30px; }
.week-bars > div { text-align: center; color: var(--secondary); font-size: 13px; border-radius: 8px; }
.week-bars > div:hover { background: #f6f9ff; }
.bar-set { display: flex; align-items: end; justify-content: center; gap: clamp(4px, .55vw, 9px); height: 116px; margin-bottom: 10px;
  border-bottom: 1px solid var(--line); background: repeating-linear-gradient(to bottom, #edf1f7 0px 1px, transparent 1px 33.333%); }
.bar-set i { width: min(30px, 28%); background: #5385ed; position: relative; border-radius: 5px 5px 0 0; }
.bar-set i + i { background: #1fa998; }
.bar-set b { position: absolute; bottom: calc(100% + 3px); left: 50%; transform: translateX(-50%); color: #2a5dbb; font-weight: 600; font-style: normal; }
.bar-set i + i b { color: var(--teal); }
@container recruitment (max-width: 760px) {
  .recruit-view .focus-band { grid-template-columns: repeat(2,minmax(0,1fr)); row-gap: 18px; }
  .focus-band > div:nth-child(3) { border: 0; }
  .focus-band dd:first-of-type { font-size: 26px; }
}
@container recruitment (max-width: 480px) {
  .recruit-view .focus-band { padding-block: 14px; }
  .inbox-pane :deep(.el-radio-button__inner) { padding: 7px 5px; font-size: 12px; }
  .stamp { white-space: nowrap; }
  .schedule li { grid-template-columns: auto minmax(0,1fr); }
  .schedule li > a { grid-column: 2; }
  .schedule li b { white-space: nowrap; font-size: 14px; }
  .bar-set b { font-size: 10px; }
  .focus-band dt .el-icon { display: none; }
  .inbox-row, .schedule li { gap: 5px 9px; }
  .inbox-row { grid-template-columns: minmax(0,1fr) auto; }
  .inbox-row .el-tag { grid-row: 2; justify-self: start; }
  .inbox-row a { grid-area: 1 / 2 / 3 / 3; }
  .schedule li .extra-slot { display: inline-block; }
  .week-bars > div { font-size: 10px; }
  .focus-band > div { padding: 0 11px; }
  .focus-band dt { gap: 5px; font-size: 13px; }
  .focus-band .rv-meta { font-size: 12px; }
}
</style>
