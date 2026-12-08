<template>
  <el-drawer
    :model-value="modelValue"
    direction="rtl"
    size="min(960px, 100vw)"
    destroy-on-close
    :title="`设备队列 · ${name || code}`"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <section class="device-queue">
      <p class="queue-note">
        查看客户端待回复、人工指令和暂停期间的积压。
      </p>

      <el-tabs v-model="tab" class="queue-tabs" @tab-change="onTabChange">
        <el-tab-pane label="客户端待回复" name="client" />
        <el-tab-pane label="服务端队列" name="queue" />
        <el-tab-pane label="暂停积压" name="catchup" />
        <el-tab-pane label="今天失败" name="failed" />
      </el-tabs>

      <ClientReplyQueuePanel v-if="tab === 'client'" :code="code" @open-conversation="emit('open-conversation',$event)" />
      <template v-else-if="tab === 'catchup'">
        <p class="queue-hint">
          这里只显示「账号暂停期间客户发来、还没人回」的会话。人工回复后会自动消失。
        </p>
        <div class="queue-toolbar">
          <el-checkbox
            :model-value="allSelected"
            :indeterminate="someSelected"
            :disabled="!catchupItems.length"
            @change="toggleSelectAll"
          >
            全选
          </el-checkbox>
          <el-button
            size="small"
            :disabled="!selectedRows.length"
            :loading="bulkDismissing"
            @click="dismissSelected"
          >
            批量不回复
          </el-button>
          <span class="queue-caption">共 {{ catchupItems.length }} 个客户在等</span>
          <el-button size="small" :loading="catchupLoading" @click="loadCatchup()">刷新</el-button>
        </div>
        <el-alert v-if="catchupError" :title="catchupError" type="error" :closable="false" show-icon />
        <el-skeleton v-if="catchupLoading && !catchupItems.length" :rows="6" animated />
        <el-table
          v-else
          ref="catchupTableRef"
          :key="catchupTableVersion"
          :data="catchupItems"
          row-key="customer_id"
          size="small"
          empty-text="没有等待回复的客户"
          class="queue-table"
          @selection-change="onSelectionChange"
        >
          <el-table-column type="selection" width="40" />
          <el-table-column label="客户" min-width="130" show-overflow-tooltip>
            <template #default="{ row }">
              <span>{{ row.nickname || row.customer_id }}</span>
              <el-tag v-if="row.inbound_count > 1" size="small" type="info" effect="plain" class="inbound-tag">
                {{ row.inbound_count }} 条
              </el-tag>
            </template>
          </el-table-column>
          <el-table-column label="最后一条" min-width="200">
            <template #default="{ row }">
              <span class="preview-cell">{{ row.inbound_preview || '-' }}</span>
            </template>
          </el-table-column>
          <el-table-column label="等了多久" width="96">
            <template #default="{ row }">{{ waitText(row.waiting_seconds) }}</template>
          </el-table-column>
          <el-table-column label="操作" width="132">
            <template #default="{ row }">
              <el-button link type="primary" size="small" @click="openConversation(row)">去回复</el-button>
              <el-button
                link
                type="info"
                size="small"
                :loading="dismissingIds.includes(row.customer_id)"
                @click="dismissOne(row)"
              >
                不回复
              </el-button>
            </template>
          </el-table-column>
        </el-table>
        <el-collapse v-if="dismissedItems.length" v-model="ignoredOpen" class="ignored-panel">
          <el-collapse-item :title="`已忽略（${dismissedItems.length}）`" name="ignored">
            <ul class="ignored-list">
              <li v-for="item in dismissedItems" :key="item.customer_id" class="ignored-item">
                <span class="ignored-name">{{ item.nickname || item.customer_id }}</span>
                <span class="ignored-preview">{{ item.inbound_preview || '-' }}</span>
                <el-button
                  link
                  type="primary"
                  size="small"
                  :loading="restoringIds.includes(item.customer_id)"
                  @click="restoreOne(item)"
                >
                  恢复
                </el-button>
              </li>
            </ul>
          </el-collapse-item>
        </el-collapse>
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
import type { TableInstance } from 'element-plus'
import { isAxiosError } from 'axios'
import ClientReplyQueuePanel from './ClientReplyQueuePanel.vue'
import {
  getQueue,
  retryCommand,
  type QueueCounts,
  type QueueItem,
  type QueueStatus,
} from '../api/device-queue'
import { dismissCatchup, getCatchup, restoreCatchup, type CatchupItem } from '../api/ai-control'

type DrawerTab = 'client' | 'queue' | 'catchup' | 'failed'

const props = defineProps<{
  modelValue: boolean
  code: string
  name: string
  /** 打开抽屉时停留的页签，父组件用它直接跳到「待回复」 */
  initialTab?: DrawerTab
}>()
const emit = defineEmits<{
  'update:modelValue': [boolean]
  /** 点「去回复」时把 customer_id 交给父组件切会话 */
  'open-conversation': [number]
}>()

const KIND_LABELS: Record<string, string> = {
  message: '人工发送',
  recontact: '复聊',
  appointment_remark: '预约备注',
  appointment_notice: '面试通知',
  appointment_location: '面试定位卡',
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

const tab = ref<DrawerTab>('client')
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

const catchupLoading = ref(false)
const catchupError = ref('')
const catchupItems = ref<CatchupItem[]>([])
const catchupTableRef = ref<TableInstance>()
const catchupTableVersion = ref(0)
const selectedRows = ref<CatchupItem[]>([])
const dismissingIds = ref<number[]>([])
const bulkDismissing = ref(false)
const dismissedItems = ref<CatchupItem[]>([])
const restoringIds = ref<number[]>([])
const ignoredOpen = ref<string[]>([])

const nowTick = ref(Date.now())
let latestRequest = 0
let tickTimer: ReturnType<typeof setInterval> | null = null

const allSelected = computed(
  () => catchupItems.value.length > 0 && selectedRows.value.length === catchupItems.value.length,
)
const someSelected = computed(() => selectedRows.value.length > 0 && !allSelected.value)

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

/** waiting_seconds 由服务端算好，这里只做展示口径转换 */
function waitText(seconds: number): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return '-'
  return humanDuration(seconds * 1000)
}

/** 列表按最后一条客户消息倒序，最新发来的排前面 */
function sortByInbound(list: CatchupItem[]): CatchupItem[] {
  return [...list].sort((left, right) =>
    (right.last_inbound_at || '').localeCompare(left.last_inbound_at || ''),
  )
}

function resetCatchupState() {
  catchupItems.value = []
  catchupError.value = ''
  selectedRows.value = []
  catchupTableVersion.value++
}

async function loadCatchup() {
  if (!props.code) return
  const request = ++latestRequest
  catchupLoading.value = true
  catchupError.value = ''
  try {
    const { data } = await getCatchup(props.code)
    if (request !== latestRequest) return
    // 服务端已排除忽略项；本地再挡一层，避免取消标记失败时重复出现
    const ignored = new Set(dismissedItems.value.map((item) => item.customer_id))
    catchupItems.value = sortByInbound((data.items || []).filter((item) => !ignored.has(item.customer_id)))
    selectedRows.value = []
    catchupTableVersion.value++
  } catch (cause) {
    if (request !== latestRequest) return
    resetCatchupState()
    catchupError.value = message(cause, '读取待回复失败')
  } finally {
    if (request === latestRequest) catchupLoading.value = false
  }
}

/** 被父组件（暂停/恢复后）调用：只刷新「待回复」页签 */
function refreshCatchup() {
  if (props.modelValue && tab.value === 'catchup') void loadCatchup()
}

function onSelectionChange(selection: CatchupItem[]) {
  selectedRows.value = selection
}

function toggleSelectAll(checked: string | number | boolean) {
  const next = Boolean(checked)
  catchupTableRef.value?.clearSelection()
  if (next) {
    catchupItems.value.forEach((row) => catchupTableRef.value?.toggleRowSelection(row, true))
    selectedRows.value = [...catchupItems.value]
  } else {
    selectedRows.value = []
  }
}

function openConversation(row: CatchupItem) {
  emit('open-conversation', row.customer_id)
  emit('update:modelValue', false)
}

async function dismissRows(targets: CatchupItem[]) {
  const ids = targets.map((item) => item.customer_id)
  if (!ids.length) return
  const code = props.code
  try {
    await dismissCatchup(code, ids)
    if (props.code !== code) return
    const idSet = new Set(ids)
    catchupItems.value = catchupItems.value.filter((item) => !idSet.has(item.customer_id))
    const known = new Set(dismissedItems.value.map((item) => item.customer_id))
    dismissedItems.value = [...targets.filter((item) => !known.has(item.customer_id)), ...dismissedItems.value]
    selectedRows.value = []
    catchupTableVersion.value++
    ElMessage.success(ids.length > 1 ? `已忽略 ${ids.length} 个客户` : '已忽略该客户')
  } catch (cause) {
    ElMessage.error(message(cause, '操作失败'))
  }
}

async function dismissOne(row: CatchupItem) {
  if (dismissingIds.value.includes(row.customer_id)) return
  dismissingIds.value = [...dismissingIds.value, row.customer_id]
  try {
    await dismissRows([row])
  } finally {
    dismissingIds.value = dismissingIds.value.filter((id) => id !== row.customer_id)
  }
}

async function dismissSelected() {
  if (!selectedRows.value.length || bulkDismissing.value) return
  bulkDismissing.value = true
  try {
    await dismissRows([...selectedRows.value])
  } finally {
    bulkDismissing.value = false
  }
}

async function restoreOne(item: CatchupItem) {
  if (restoringIds.value.includes(item.customer_id)) return
  const code = props.code
  restoringIds.value = [...restoringIds.value, item.customer_id]
  try {
    await restoreCatchup(code, item.customer_id)
    if (props.code !== code) return
    dismissedItems.value = dismissedItems.value.filter((row) => row.customer_id !== item.customer_id)
    // 重新拉一次而不是本地插回：期间人工已经回过的客户不该再出现
    await loadCatchup()
    ElMessage.success('已恢复到待回复')
  } catch (cause) {
    ElMessage.error(message(cause, '恢复失败'))
  } finally {
    restoringIds.value = restoringIds.value.filter((id) => id !== item.customer_id)
  }
}

function reload() {
  if (tab.value === 'client') return Promise.resolve()
  if (tab.value === 'catchup') return loadCatchup()
  return loadQueue()
}

function onTabChange() {
  latestRequest++
  loading.value = false
  catchupLoading.value = false
  if (tab.value === 'catchup') {
    resetCatchupState()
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
  () => [props.modelValue, props.code, props.initialTab],
  () => {
    latestRequest++
    loading.value = false
    catchupLoading.value = false
    retryingId.value = ''
    tab.value = props.initialTab || 'client'
    statusFilter.value = ''
    kindFilter.value = ''
    resetCatchupState()
    resetQueueState()
    if (props.modelValue) {
      startTick()
      if (props.code) void reload()
    } else {
      stopTick()
    }
  },
)

// 换设备时「已忽略」列表属于上一台账号，不能带过来
watch(
  () => props.code,
  () => {
    dismissedItems.value = []
    restoringIds.value = []
    dismissingIds.value = []
    ignoredOpen.value = []
  },
)

defineExpose({ refreshCatchup })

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

.queue-hint {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--el-text-color-secondary);
}

.inbound-tag {
  margin-left: 6px;
}

.ignored-panel {
  margin-top: 4px;
  border-top: 0;
}

.ignored-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.ignored-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 4px 0;
  font-size: 12px;
  border-bottom: 1px solid var(--el-border-color-lighter);
}

.ignored-name {
  flex-shrink: 0;
  max-width: 140px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  color: var(--el-text-color-primary);
}

.ignored-preview {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  color: var(--el-text-color-secondary);
}
</style>
