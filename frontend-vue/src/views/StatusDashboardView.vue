<template>
  <section class="recruit-view" aria-labelledby="report-title">
    <header class="rv-header">
      <div>
        <h1 id="report-title">设备报表与系统状态</h1>
        <p class="rv-meta">{{ auth.user?.enterprise?.name || '永城招聘' }} · {{ code || '全部授权设备' }}
          <template v-if="lastRefresh"> · 北京时间 {{ formatTime(lastRefresh) }} 更新</template>
        </p>
      </div>
      <div class="rv-actions">
        <router-link :to="{ name: 'dashboard', query: scope }"><el-icon><ArrowLeft /></el-icon>招聘工作台</router-link>
        <el-button :loading="loading" @click="refresh"><el-icon v-if="!loading"><Refresh /></el-icon>刷新</el-button>
      </div>
    </header>
    <el-alert v-if="failed" show-icon type="error" :closable="false" :title="status ? '刷新失败，当前显示上次设备数据' : '设备报表无法读取，请刷新或返回工作台选择账号'" />
    <el-skeleton v-if="!status && loading" :rows="8" animated />
    <template v-if="status">
      <section class="rv-pane pulse">
        <div class="hour-panel">
          <header class="rv-title">
            <h2><el-icon><DataLine /></el-icon>今日消息分布</h2>
            <span v-if="peak" class="rv-meta">高峰 {{ peak.hour }} 时 · {{ peak.count }} 条</span>
          </header>
          <div class="volume"><b>{{ status.messages.total.toLocaleString() }}</b> 条收发消息</div>
          <div class="hours" v-if="peak">
            <el-tooltip v-for="hour in status.messages.hourly" :key="hour.hour" :content="hourText(hour)" placement="top">
              <div tabindex="0" :aria-label="hourText(hour)" role="img">
                <i :style="{ height: hour.count / peak.count * 100 + '%' }" :class="{ peak: hour.count === peak.count }" />
                <span v-if="hour.hour % 3 === 0">{{ String(hour.hour).padStart(2, '0') }}<em>时</em></span>
              </div>
            </el-tooltip>
          </div>
          <p v-else class="rv-empty">今日暂无收发消息</p>
        </div>
        <div class="health">
          <header class="rv-title"><h2><el-icon><Monitor /></el-icon>运行情况</h2></header>
          <dl>
            <div><dt>今日活跃设备</dt><dd>{{ status.devices.active_today }} 台 <small>共 {{ status.devices.total }} 台</small></dd></div>
            <div><dt>待执行与执行中指令</dt><dd>{{ status.queue.pending }}</dd></div>
            <div><dt>今日 Dify 调用失败</dt><dd :class="{ 'rv-bad': status.errors.failed_today }">{{ status.errors.failed_today }}</dd></div>
            <div><dt>今日 Dify 回复异常</dt><dd :class="{ 'rv-bad': status.errors.ai_abnormal }">{{ status.errors.ai_abnormal }}</dd></div>
          </dl>
        </div>
      </section>
      <section class="rv-pane">
        <header class="rv-title">
          <h2><el-icon><Platform /></el-icon>设备明细</h2>
          <span class="rv-meta">今日有消息或 Dify 失败记录的设备</span>
        </header>
        <el-table :data="devices" max-height="360" empty-text="暂无消息或失败记录" class="device-list">
          <el-table-column prop="code" label="设备编号" min-width="164" show-overflow-tooltip />
          <el-table-column label="收发消息" min-width="152">
            <template #default="{ row }">
              <div class="share">
                <el-progress :percentage="share(row.count, status?.messages.total)" :show-text="false" :stroke-width="7" color="#5385ed" />
                <b>{{ row.count }}</b>
              </div>
            </template>
          </el-table-column>
          <el-table-column prop="failures" label="Dify 失败次数" align="right" min-width="124" />
          <el-table-column label="Dify 失败率" align="right" min-width="106">
            <template #default="{ row }"><span :class="{ 'rv-bad': row.rate }">{{ row.rate == null ? '—' : row.rate + '%' }}</span></template>
          </el-table-column>
          <el-table-column prop="last" label="最近失败时间" align="right" min-width="142" />
        </el-table>
      </section>
      <div class="rv-pair">
        <section class="rv-pane">
          <header class="rv-title">
            <h2><el-icon><Calendar /></el-icon>本月邀约</h2>
            <span class="rv-meta">按首次来信日统计</span>
          </header>
          <el-table :data="days" max-height="292" empty-text="本月暂无新增会话">
            <el-table-column label="日期" min-width="68">
              <template #default="{ row }">{{ row.date.slice(5).replace('-', '/') }}</template>
            </el-table-column>
            <el-table-column label="新增会话" prop="total" align="right" min-width="90" />
            <el-table-column label="已邀约" prop="invited" align="right" min-width="74" />
            <el-table-column label="邀约率" align="right" min-width="85">
              <template #default="{ row }">{{ row.rate == null ? '—' : row.rate + '%' }}</template>
            </el-table-column>
          </el-table>
        </section>
        <section class="rv-pane">
          <header class="rv-title">
            <h2><el-icon><ChatLineRound /></el-icon>私聊状态分布</h2>
            <span class="rv-meta">累计 {{ stateTotal }} 个会话</span>
          </header>
          <ul v-if="states.length" class="rv-scroll">
            <li v-for="[key, count] in states" :key="key" class="state-line">
              <span>{{ STATE_LABELS[key] || key }}</span>
              <el-progress :percentage="share(count, stateTotal)" color="#1fa998" :stroke-width="7" :show-text="false" />
              <b>{{ count }}</b>
            </li>
          </ul>
          <p v-else class="rv-empty">暂无私聊会话</p>
        </section>
      </div>
    </template>
    <section v-if="auth.user?.role === 'admin'" class="rv-pane">
      <header class="rv-title">
        <h2><el-icon><OfficeBuilding /></el-icon>企业运营总览</h2>
        <span class="rv-meta">全企业范围</span>
      </header>
      <dl v-if="overview" class="organization">
        <div v-for="item in overviewItems" :key="item.label"><dt>{{ item.label }}</dt><dd>{{ item.value }}</dd></div>
      </dl>
      <p v-else class="rv-empty">{{ loading ? '正在加载' : '企业运营数据暂时无法读取' }}</p>
    </section>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import '../styles/recruitment.css'
import {
  adminApi,
  metricsApi,
  type AdminOverview,
  type HourlyMessagePoint,
  type StatusDashboard,
} from '../api/metrics'
import { useAuthStore } from '../stores/auth'

const STATE_LABELS: Record<string, string> = {
  new: '新对话',
  active: '对话中',
  waiting: '等待回复',
  silent: '沉默',
  disqualified: '不符合',
  invited: '已邀约',
  checked_in: '已到场',
  silent_invite: '已邀约',
  followup_invite: '已邀约',
  pending_invite: '待邀约',
  timeout_1: '首次超时',
  timeout_2: '二次超时',
  timeout_3: '三次超时',
  ai_abnormal: 'AI异常',
}

const route = useRoute()
const auth = useAuthStore()
const loading = ref(false)
const overview = ref<AdminOverview | null>(null)
const status = ref<StatusDashboard | null>(null)
const failed = ref(false)
const lastRefresh = ref<Date>()
const code = typeof route.query.device_code === 'string' ? route.query.device_code : ''
const scope = code ? { device_code: code } : {}
const time = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
const formatTime = (date: Date) => Number.isFinite(date.getTime()) ? time.format(date) : '—'
const hourText = (point: HourlyMessagePoint) => point.hour + ' 时 · ' + point.count + ' 条消息'
const share = (part: number, total?: number) => total ? Math.round(part / total * 1000) / 10 : 0
const peak = computed(() => status.value?.messages.total
  ? status.value.messages.hourly.reduce((best, point) => point.count > best.count ? point : best)
  : null)
const states = computed(() => Object.entries(status.value?.state_distribution ?? {})
  .filter(([, count]) => count > 0).sort((a, b) => b[1] - a[1]))
const stateTotal = computed(() => states.value.reduce((sum, [, count]) => sum + count, 0))
const days = computed(() => status.value?.daily_trend.slice().reverse() ?? [])
const devices = computed(() => {
  const report = status.value
  if (!report) return []
  const messages = new Map(report.device_ranking.map(row => [row.device_code, row.count]))
  const errors = new Map(report.dify_health.map(row => [row.device_code, row]))
  const rates = new Map(report.degraded.map(row => [row.device_code, row.fail_rate]))
  const codes = new Set([...messages.keys(), ...errors.keys(), ...rates.keys()])
  return Array.from(codes, code => {
    const health = errors.get(code)
    const stamp = health?.last_fail?.replace(' ', 'T')
    return { code, count: messages.get(code) ?? 0, failures: health?.fail_count ?? 0, rate: rates.get(code),
      last: stamp ? formatTime(new Date(stamp + (/[Z+-]\d{2}:\d{2}$|Z$/.test(stamp) ? '' : 'Z'))) : '—' }
  })
})

function display(value: number | undefined | null): number | string {
  return value === undefined || value === null ? '—' : value
}

const overviewItems = computed(() => [
  { label: '系统账号', value: display(overview.value?.total_users) },
  { label: '启用账号', value: display(overview.value?.active_users) },
  { label: '招聘员', value: display(overview.value?.recruiters) },
  { label: '城市', value: display(overview.value?.cities) },
  { label: '岗位', value: display(overview.value?.positions) },
  { label: '坐席设备', value: display(overview.value?.devices) },
  { label: '会话', value: display(overview.value?.conversations) },
  { label: '待处理激活', value: display(overview.value?.pending_activations) },
  { label: '重试任务', value: display(overview.value?.retry_jobs) },
  { label: '失败任务', value: display(overview.value?.dead_jobs) },
  { label: '拒绝的回调', value: display(overview.value?.rejected_webhooks) },
])

let refreshTimer: number
async function refresh() {
  if (loading.value) return
  loading.value = true
  const [report, company] = await Promise.allSettled([
    metricsApi.statusDashboard(scope),
    auth.user?.role === 'admin' ? adminApi.overview() : Promise.resolve(null),
  ])
  failed.value = report.status === 'rejected'
  if (report.status === 'fulfilled') {
    status.value = report.value.data
    lastRefresh.value = new Date()
  }
  overview.value = company.status === 'fulfilled' ? company.value?.data ?? null : null
  loading.value = false
}

onMounted(() => {
  void refresh()
  refreshTimer = window.setInterval(() => { if (!document.hidden) void refresh() }, 180_000)
})
onUnmounted(() => window.clearInterval(refreshTimer))
</script>

<style scoped>
.recruit-view .rv-pane:not(.pulse) { padding-bottom: 18px; }
.recruit-view .pulse { display: grid; grid-template-columns: minmax(0, 2fr) minmax(265px, 1fr); gap: var(--pad); padding-bottom: 0; overflow: hidden; }
.hour-panel { padding-bottom: 22px; }
.volume { font-size: 13px; color: var(--secondary); }
.volume b { color: var(--ink); font-size: 34px; letter-spacing: -.8px; margin-right: 5px; }
.hours { display: grid; grid-template-columns: repeat(24, minmax(0,1fr)); margin: 14px 0 25px; height: 116px;
  background: repeating-linear-gradient(to bottom, #edf1f7 0px 1px, transparent 1px 33.333%); border-bottom: 1px solid var(--line); }
.hours > div { position: relative; display: flex; align-items: end; justify-content: center; }
.hours > div:hover { background: #edf4ff; }
.hours i { background: #8fb5fb; width: 68%; border-radius: 4px 4px 0 0; }
.hours em { font-style: normal; }
.recruit-view .rv-actions .el-button .el-icon { margin-right: 5px; }
.hours .peak { background: var(--accent); }
.hours span { position: absolute; bottom: -23px; color: var(--secondary); font-size: 12px; white-space: nowrap; }
.health { background: #f6f9ff; border-left: 1px solid var(--line); margin-right: calc(-1 * var(--pad)); padding: 0 var(--pad) 15px; }
dl > div { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 12px 0; border-top: 1px solid var(--line); }
dt { color: #53657e; }
dd { font-size: 17px; font-weight: 600; }
dd small { font-size: 12px; color: var(--secondary); font-weight: 400; }
.share, .state-line { display: grid; grid-template-columns: minmax(0,1fr) 60px; align-items: center; gap: 7px; }
.share b, .state-line b { text-align: right; }
.state-line { grid-template-columns: 86px minmax(0,1fr) 55px; padding: 11px 0; }
.organization { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px,1fr)); column-gap: 38px; }
@container recruitment (max-width: 760px) {
  .hours em { display: none; }
  .recruit-view .pulse { grid-template-columns: minmax(0,1fr); gap: 0; }
  .health { margin-left: calc(-1 * var(--pad)); border: 0; }
}
</style>
