<template>
  <el-drawer
    :model-value="modelValue"
    direction="rtl"
    size="720px"
    :title="`设备队列 · ${name || code}`"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <section class="device-queue">
      <p class="queue-note">
        AI 自动回复不在服务端队列里，走客户端本地发送；这里显示的是人工指令和系统指令。
      </p>

      <el-tabs v-model="tab" class="queue-tabs" @tab-change="onTabChange">
        <el-tab-pane label="服务端队列" name="queue" />
        <el-tab-pane label="客户端待发" name="pending" />
        <el-tab-pane label="今天失败" name="failed" />
      </el-tabs>

      <template v-if="tab === 'pending'">
        <div class="queue-toolbar">
          <span class="queue-caption">
            {{ pendingCapturedText }}
          </span>
          <el-button size="small" :loading="pendingLoading" @click="loadPending()">刷新</el-button>
        </div>
        <el-alert v-if="pendingError" :title="pendingError" type="error" :closable="false" show-icon />
        <el-skeleton v-if="pendingLoading && !pendingItems.length" :rows="6" animated />
        <el-table
          v-else
          :data="pendingItems"
          row-key="conv_id"
          size="small"
          empty-text="队列是空的"
          class="queue-table"
        >
          <el-table-column label="客户/群" min-width="130" show-overflow-tooltip>
            <template #default="{ row }">{{ row.nickname || row.conv_id }}</template>
          </el-table-column>
          <el-table-column label="内容摘要" min-width="200">
            <template #default="{ row }">
              <span class="preview-cell">{{ row.preview || '-' }}</span>
            </template>
          </el-table-column>
          <el-table-column label="等待" width="88">
            <template #default="{ row }">{{ elapsedSeconds(row.queued_at) }}</template>
          </el-table-column>
          <el-table-column label="原因" min-width="150">
            <template #default="{ row }">
              <span v-if="row.error" class="error-cell">{{ row.error }}</span>
              <span v-else class="empty-reason">未记录原因</span>
            </template>
          </el-table-column>
        </el-table>
        <p v-if="!pendingLoading && pendingItems.length" class="queue-footnote">
          客户端最多上报 20 条待发，按入队时间倒序；快照会随心跳整体替换。
        </p>
      </template>

      <template v-else>
        <div class="queue-counts">
          <span class="count-item">排队中 <b>{{ counts.queued }}</b></span>
          <span class="count-item">已领取 <b>{{ counts.claimed }}</b></span>
          <span class="count-item">失败 <b class="danger">{{ counts.failed }}</b></span>
          <span class="count-item">结果未知 <b class="warn">{{ counts.unknown }}</b></span>
        </div>

        <div class="queue-toolbar">
          <el-select
            v-if="tab === 'queue'"
            v-model="statusFilter"
            size="small"
            class="filter-select"
            aria-label="按状态筛选"
            @change="applyFilter"
          >
            <el-option label="全部状态" value="" />
            <el-option label="排队中" value="queued" />
            <el-option label="已领取" value="claimed" />
            <el-option label="失败" value="failed" />
            <el-option label="结果未知" value="unknown" />
          </el-select>
          <el-select
            v-model="kindFilter"
            size="small"
            class="filter-select kind"
            aria-label="按类型筛选"
            @change="applyFilter"
          >
            <el-option label="全部类型" value="" />
            <el-option v-for="(label, value) in KIND_LABELS" :key="value" :label="label" :value="value" />
          </el-select>
          <el-button size="small" :loading="loading" @click="loadQueue()">刷新</el-button>
          <span class="queue-caption right">共 {{ total }} 条</span>
        </div>

        <el-alert v-if="error" :title="error" type="error" :closable="false" show-icon />
        <el-skeleton v-if="loading && !rows.length" :rows="6" animated />
        <el-table
          v-else
          :data="rows"
          row-key="id"
          size="small"
          empty-text="队列是空的"
          class="queue-table"
        >
          <el-table-column label="类型" width="92">
            <template #default="{ row }">{{ kindLabel(row.kind) }}</template>
          </el-table-column>
          <el-table-column label="客户/群" min-width="120" show-overflow-tooltip>
            <template #default="{ row }">{{ row.nickname || row.contact_id || '-' }}</template>
          </el-table-column>
          <el-table-column label="内容摘要" min-width="180">
            <template #default="{ row }">
              <span class="preview-cell">{{ row.content_preview || '-' }}</span>
            </template>
          </el-table-column>
          <el-table-column label="状态" width="86">
            <template #default="{ row }">
              <el-tag :type="statusTagType(row.status)" size="small" effect="plain">
                {{ statusLabel(row.status) }}
              </el-tag>
            </template>
          </el-table-column>
          <el-table-column label="等待" width="80">
            <template #default="{ row }">{{ elapsedMillis(row.created_at) }}</template>
          </el-table-column>
          <el-table-column label="原因" min-width="150">
            <template #default="{ row }">
              <span v-if="row.error" class="error-cell">{{ row.error }}</span>
              <span v-else class="empty-reason">未记录原因</span>
            </template>
          </el-table-column>
          <el-table-column label="操作" width="72">
            <template #default="{ row }">
              <el-button
                v-if="row.status === 'failed'"
                link
                type="primary"
                size="small"
                :loading="retryingId === row.id"
                @click="retry(row)"
              >
                重试
              </el-button>
              <el-tooltip
                v-else-if="row.status === 'unknown'"
                content="结果未知，请到会话里核对实际落点"
                placement="top"
              >
                <span class="retry-blocked">
                  <el-button link size="small" disabled>核对</el-button>
                </span>
              </el-tooltip>
              <span v-else class="empty-reason">-</span>
            </template>
          </el-table-column>
        </el-table>

        <el-pagination
          v-if="total > pageSize"
          v-model:current-page="page"
          :page-size="pageSize"
          :total="total"
          layout="prev, pager, next"
          class="queue-pagination"
          @current-change="loadQueue()"
        />
      </template>
    </section>
  </el-drawer>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { isAxiosError } from 'axios'
import {
  getPending,
  getQueue,
  retryCommand,
  type PendingItem,
  type QueueCounts,
  type QueueItem,
  type QueueStatus,
} from '../api/device-queue'

const props = defineProps<{ modelValue: boolean; code: string; name: string }>()
const emit = defineEmits<{ 'update:modelValue': [boolean] }>()

const KIND_LABELS: Record<string, string> = {
  message: '人工发送',
  recontact: '复聊',
  appointment_remark: '预约备注',
  appointment_notice: '面试通知',
  set_remark: '改备注',
  refresh_login_qr: '刷二维码',
  'group-notify': '通知群',
}

const STATUS_LABELS: Record<QueueStatus, string> = {
  queued: '排队中',
  claimed: '已领取',
  failed: '失败',
  unknown: '结果未知',
}

const tab = ref<'queue' | 'pending' | 'failed'>('queue')
const loading = ref(false)
const error = ref('')
const rows = ref<QueueItem[]>([])
const total = ref(0)
const counts = ref<QueueCounts>({ queued: 0, claimed: 0, failed: 0, unknown: 0 })
const statusFilter = ref('')
const kindFilter = ref('')
const page = ref(1)
const pageSize = ref(50)
const retryingId = ref('')

const pendingLoading = ref(false)
const pendingError = ref('')
const pendingItems = ref<PendingItem[]>([])
const pendingCapturedAt = ref(0)

const nowTick = ref(Date.now())
let latestRequest = 0
let tickTimer: ReturnType<typeof setInterval> | null = null

const pendingCapturedText = computed(() => {
  const captured = pendingCapturedAt.value
  if (!captured) return '暂无客户端快照'
  const ms = captured > 1e12 ? captured : captured * 1000
  return `快照时间 ${formatClock(ms)}，${elapsedMillis(ms)}前上报`
})

function message(cause: unknown, fallback: string) {
  return isAxiosError<{ detail?: string }>(cause) ? cause.response?.data?.detail || fallback : fallback
}

function kindLabel(kind: string): string {
  return KIND_LABELS[kind] || kind || '-'
}

function statusLabel(status: string): string {
  return STATUS_LABELS[status as QueueStatus] || status || '-'
}

function statusTagType(status: string): 'success' | 'warning' | 'danger' | 'info' | 'primary' {
  if (status === 'failed') return 'danger'
  if (status === 'unknown') return 'warning'
  if (status === 'claimed') return 'primary'
  return 'info'
}

function formatClock(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function humanDuration(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000)
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时`
  return `${Math.floor(hours / 24)} 天`
}

/** created_at 是毫秒时间戳 */
function elapsedMillis(createdAt: number): string {
  if (!createdAt) return '-'
  return humanDuration(nowTick.value - createdAt)
}

/** queued_at 是秒级时间戳（客户端口径） */
function elapsedSeconds(queuedAt: number): string {
  if (!queuedAt) return '-'
  return humanDuration(nowTick.value - queuedAt * 1000)
}

function resetQueueState() {
  rows.value = []
  total.value = 0
  counts.value = { queued: 0, claimed: 0, failed: 0, unknown: 0 }
  error.value = ''
  page.value = 1
}

async function loadQueue() {
  if (!props.code) return
  const request = ++latestRequest
  loading.value = true
  error.value = ''
  const status = tab.value === 'failed' ? 'failed' : statusFilter.value
  // 「今天失败」按本地零点切；其他页签不传 since，避免把排队中的历史指令藏起来。
  const todayStart = new Date()
  todayStart.setHours(0, 0, 0, 0)
  try {
    const { data } = await getQueue(props.code, {
      status: status || undefined,
      kind: kindFilter.value || undefined,
      since: tab.value === 'failed' ? todayStart.getTime() : undefined,
      page: page.value,
      page_size: pageSize.value,
    })
    if (request !== latestRequest) return
    rows.value = data.items || []
    total.value = data.total || 0
    counts.value = data.counts || { queued: 0, claimed: 0, failed: 0, unknown: 0 }
  } catch (cause) {
    if (request !== latestRequest) return
    rows.value = []
    total.value = 0
    error.value = message(cause, '读取设备队列失败')
  } finally {
    if (request === latestRequest) loading.value = false
  }
}

async function loadPending() {
  if (!props.code) return
  const request = ++latestRequest
  pendingLoading.value = true
  pendingError.value = ''
  try {
    const { data } = await getPending(props.code)
    if (request !== latestRequest) return
    pendingItems.value = data.items || []
    pendingCapturedAt.value = data.captured_at || 0
  } catch (cause) {
    if (request !== latestRequest) return
    pendingItems.value = []
    pendingCapturedAt.value = 0
    pendingError.value = message(cause, '读取客户端待发失败')
  } finally {
    if (request === latestRequest) pendingLoading.value = false
  }
}

function reload() {
  if (tab.value === 'pending') return loadPending()
  return loadQueue()
}

function onTabChange() {
  latestRequest++
  loading.value = false
  pendingLoading.value = false
  if (tab.value === 'pending') {
    pendingItems.value = []
    pendingCapturedAt.value = 0
    pendingError.value = ''
  } else {
    resetQueueState()
  }
  void reload()
}

function applyFilter() {
  page.value = 1
  void loadQueue()
}

async function retry(row: QueueItem) {
  if (row.status !== 'failed' || retryingId.value) return
  // 重试会真的再发一次：客户端若把「已发但没回读到」报成 failed，重试就是给客户发重复消息，
  // 所以先二次确认，确认后才调接口。
  try {
    await ElMessageBox.confirm(
      '会按原顺序重新排队，客户端下次领取时发送。如果这条之前可能已经发出，客户会收到重复消息。',
      '重新发送这条指令？',
      { confirmButtonText: '重新排队', cancelButtonText: '再想想', type: 'warning' },
    )
  } catch {
    return
  }
  const code = props.code
  retryingId.value = row.id
  try {
    await retryCommand(code, row.id)
    ElMessage.success('已重新排队')
    if (props.code === code && props.modelValue) await loadQueue()
  } catch (cause) {
    ElMessage.error(message(cause, '重试失败'))
  } finally {
    retryingId.value = ''
  }
}

function startTick() {
  stopTick()
  nowTick.value = Date.now()
  tickTimer = setInterval(() => {
    if (!document.hidden) nowTick.value = Date.now()
  }, 10000)
}

function stopTick() {
  if (tickTimer) {
    clearInterval(tickTimer)
    tickTimer = null
  }
}

watch(
  () => [props.modelValue, props.code],
  () => {
    latestRequest++
    loading.value = false
    pendingLoading.value = false
    retryingId.value = ''
    tab.value = 'queue'
    statusFilter.value = ''
    kindFilter.value = ''
    pendingItems.value = []
    pendingCapturedAt.value = 0
    pendingError.value = ''
    resetQueueState()
    if (props.modelValue) {
      startTick()
      if (props.code) void loadQueue()
    } else {
      stopTick()
    }
  },
)

onBeforeUnmount(stopTick)
</script>

<style scoped>
.device-queue {
  display: grid;
  gap: 10px;
  min-height: 200px;
}

.queue-note {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--el-text-color-secondary);
}

.queue-tabs :deep(.el-tabs__header) {
  margin-bottom: 10px;
}

.queue-counts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 18px;
  font-size: 12px;
  color: var(--el-text-color-regular);
}

.count-item b {
  margin-left: 2px;
  font-size: 13px;
  color: var(--el-text-color-primary);
}

.count-item b.danger {
  color: var(--el-color-danger);
}

.count-item b.warn {
  color: var(--el-color-warning);
}

.queue-toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.queue-toolbar .el-button {
  margin-left: 0;
}

.filter-select {
  width: 120px;
}

.filter-select.kind {
  width: 132px;
}

.queue-caption {
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.queue-caption.right {
  margin-left: auto;
}

.preview-cell {
  display: block;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.error-cell {
  display: block;
  font-size: 12px;
  line-height: 1.5;
  color: var(--el-color-danger);
  overflow-wrap: anywhere;
}

.empty-reason {
  font-size: 12px;
  color: var(--el-text-color-placeholder);
}

.retry-blocked {
  display: inline-flex;
}

.queue-pagination {
  justify-content: flex-end;
}

.queue-footnote {
  margin: 0;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
</style>
