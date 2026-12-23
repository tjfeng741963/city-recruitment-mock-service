<template>
  <section class="conv-page">
    <div class="conv-container" :class="{ 'left-collapsed': leftCollapsed }">
      <aside class="left-panel">
        <div class="panel-title" :data-onboarding="leftCollapsed ? undefined : 'conversation-devices'">
          <span>设备列表</span>
          <el-button link size="small" aria-label="收起设备列表" @click="leftCollapsed = true">收起</el-button>
        </div>
        <div v-loading="devicesLoading && !devices.length" class="device-list">
          <button
            v-for="device in devices"
            :key="device.id"
            type="button"
            class="device-item"
            :class="{ active: activeDevice?.id === device.id }"
            :aria-pressed="activeDevice?.id === device.id"
            @click="selectDevice(device)"
          >
            <span class="online-dot" :class="activeDeviceStatus(device).tone" aria-hidden="true" />
            <span class="device-name">{{ device.name || device.device_code }}</span>
          </button>
          <el-empty v-if="!devicesLoading && !devices.length" description="暂无设备" :image-size="60" />
          <p v-if="devicesError" class="panel-error">{{ devicesError }}</p>
        </div>
      </aside>

      <div class="mid-panel">
        <div class="panel-title panel-title-wrap">
          <div class="mid-title-row" :data-onboarding="leftCollapsed ? 'conversation-devices' : undefined">
            <span>客户列表</span>
            <span class="mid-actions">
              <el-button v-if="returnToRecontact" link size="small" @click="router.push(returnToRecontact)">返回发送记录</el-button>
              <el-button v-if="leftCollapsed" link size="small" @click="leftCollapsed = false">展开设备</el-button>
              <el-button link size="small" :loading="searchTerm ? searchLoading : convLoading" @click="refreshCustomerList">刷新</el-button>
            </span>
          </div>
          <div v-if="activeDevice" class="selected-device">
            <div class="selected-device-name">{{ activeDevice.name || activeDevice.device_code }}</div>
            <div class="selected-device-row">
              <div class="selected-device-meta">
                <span class="selected-device-status">
                  <span class="online-dot" :class="activeDeviceStatus(activeDevice).tone" aria-hidden="true" />
                  {{ activeDeviceStatus(activeDevice).label }}
                </span>
                <span v-if="deviceUnread[activeDevice.id]">{{ deviceUnread[activeDevice.id] }} 条未读</span>
                <span v-if="isDevicePaused(activeDevice)" class="account-paused">账号已暂停</span>
                <span v-if="deviceCatchup(activeDevice) > 0">{{ deviceCatchup(activeDevice) }} 待回复</span>
              </div>
              <el-button link type="primary" size="small" class="selected-device-queue" @click="openQueue(activeDevice)">
                {{ activeQueueDepth > 0 ? `查看队列（${activeQueueDepth}）` : '查看队列' }}
              </el-button>
            </div>
            <div v-if="activeDevice.client_queue_stale" class="queue-stale-note">客户端队列未同步</div>
          </div>
          <el-input v-model="customerSearch" clearable size="small" :prefix-icon="Search"
            aria-label="按昵称或备注搜索历史客户" placeholder="搜索昵称或备注" />
          <div v-if="searchTerm" class="search-scope">搜索所有账号的历史会话</div>
          <div v-if="!searchTerm" class="filter-row">
            <el-select v-model="statusFilter" size="small" class="filter-select" @change="onStatusChange">
              <el-option label="全部" value="all" />
              <el-option label="进行中" value="active" />
              <el-option label="待邀约" value="pending_invite" />
              <el-option label="已邀约" value="invited" />
              <el-option label="不符合" value="disqualified" />
              <el-option label="AI异常" value="ai_abnormal" />
            </el-select>
            <el-date-picker
              v-model="dateRange"
              type="daterange"
              size="small"
              value-format="YYYY-MM-DD"
              range-separator="~"
              start-placeholder="开始"
              end-placeholder="结束"
              class="filter-daterange"
              @change="loadConversations()"
            />
          </div>
        </div>
        <div v-loading="convLoading" v-if="!searchTerm" class="customer-list">
          <el-alert
            v-if="convError"
            class="panel-alert"
            type="error"
            :title="convError"
            show-icon
            :closable="false"
          />
          <div
            v-for="conversation in filteredConversations"
            :key="conversation.customer_id"
            class="customer-item"
            :class="{ active: activeConversation?.customer_id === conversation.customer_id }"
            @click="selectConversation(conversation)"
          >
            <div class="customer-avatar-wrap">
              <el-badge
                :value="conversation.unread"
                :hidden="!conversation.unread || conversation.is_old_friend"
                :max="99"
              >
                <el-avatar
                  :size="40"
                  :style="{ background: avatarColor(conversation) }"
                >
                  {{ String(conversation.nickname || conversation.customer_id).slice(0, 2) }}
                </el-avatar>
              </el-badge>
              <el-icon class="state-icon" :class="stateMeta(conversation).cls">
                <component :is="stateMeta(conversation).icon" />
              </el-icon>
            </div>
            <div class="customer-info">
              <div class="customer-name">
                {{ conversation.nickname || conversation.customer_id }}
                <el-tag v-if="conversation.is_old_friend" type="info" size="small" effect="plain">老友</el-tag>
                <span
                  v-if="conversation.remark && conversation.remark !== (conversation.nickname || conversation.customer_id)"
                  class="customer-remark"
                >
                  {{ conversation.remark }}
                </span>
              </div>
              <div v-if="conversation.name || conversation.phone" class="customer-sub-line">
                <span v-if="conversation.name" class="sub-name">{{ conversation.name }}</span>
                <span v-if="conversation.phone" class="sub-phone">{{ conversation.phone }}</span>
              </div>
              <div v-if="conversation.factory_name || conversation.city" class="customer-sub-line">
                <span v-if="conversation.factory_name" class="sub-factory">{{ conversation.factory_name }}</span>
                <span v-if="conversation.city" class="sub-city">
                  {{ conversation.city }}{{ conversation.district ? `/${conversation.district}` : '' }}
                </span>
              </div>
              <div class="customer-msg">{{ previewMessage(conversation.last_msg) }}</div>
              <div class="customer-owner-line">
                <el-tooltip :content="replyOwnerReason(conversation)" placement="top" :show-after="200">
                  <span v-if="replyOwnerOf(conversation) === 'account_paused'" class="reply-owner owner-account_paused">
                    {{ replyOwnerLabel(conversation) }}
                  </span>
                  <button
                    v-else
                    type="button"
                    class="reply-owner"
                    :class="`owner-${replyOwnerOf(conversation)}`"
                    :disabled="replyOwnerSaving === conversation.customer_id"
                    @click.stop="toggleReplyOwner(conversation)"
                  >
                    <span class="owner-label">{{ replyOwnerLabel(conversation) }}</span>
                    <span class="owner-action">{{ replyOwnerAction(conversation) }}</span>
                  </button>
                </el-tooltip>
              </div>
            </div>
            <div class="customer-time">
              <span
                v-if="
                  conversation.interview_date &&
                  (conversation.recruit_status === 'invited' ||
                    conversation.state === 'silent_invite' ||
                    conversation.state === 'followup_invite')
                "
                class="interview-badge"
              >
                📅 {{ conversation.interview_date.slice(5) }}
              </span>
              <span v-else>{{ shortConversationTime(conversation.last_msg_at) }}</span>
            </div>
          </div>
          <el-empty
            v-if="!convLoading && !filteredConversations.length"
            description="暂无客户"
            :image-size="60"
          />
        </div>
        <div v-else v-loading="searchLoading" class="customer-list" aria-label="历史客户搜索结果">
          <el-alert v-if="searchError" class="panel-alert" type="warning" :title="searchError" show-icon :closable="false" />
          <button
            v-for="result in searchResults"
            :key="`${result.device.device_code}:${result.conversation.customer_id}`"
            type="button"
            class="customer-item search-result"
            :class="{ active: activeDevice?.id === result.device.id && activeConversation?.customer_id === result.conversation.customer_id }"
            @click="openSearchResult(result)"
          >
            <span class="search-result-text">
              <strong>{{ result.conversation.nickname || result.conversation.customer_id }}</strong>
              <span v-if="result.conversation.remark && result.conversation.remark !== result.conversation.nickname">{{ result.conversation.remark }}</span>
              <span class="search-account">{{ result.device.name || result.device.device_name || result.device.device_code }}</span>
            </span>
            <span class="customer-time">{{ shortConversationTime(result.conversation.last_msg_at) }}</span>
          </button>
          <el-empty v-if="!searchLoading && !searchError && !searchResults.length" description="未找到匹配客户" :image-size="60" />
        </div>
      </div>

      <div class="right-panel">
        <template v-if="activeConversation">
          <div class="chat-header">
            <div class="chat-header-left">
              <span class="chat-name">
                <template v-if="activeConversation.name">
                  {{ activeConversation.name }}
                  <span class="chat-nickname">{{ activeConversation.nickname || activeConversation.customer_id }}</span>
                </template>
                <template v-else>{{ activeConversation.nickname || activeConversation.customer_id }}</template>
              </span>
              <el-tag :type="statusTagType(activeConversation)" size="small" effect="dark">
                {{ statusLabel(activeConversation) }}
              </el-tag>
              <el-tag v-if="recipientBinding?.status === 'verified'" type="success" size="small" effect="light">
                备注已核验
              </el-tag>
            </div>
            <div class="chat-actions">
              <div class="reply-mode" role="group" aria-label="会话回复方式">
                <span class="reply-mode-state" :class="activeAccountPaused ? 'paused' : takeover ? 'human' : 'ai'">
                  {{ activeAccountPaused ? '账号已暂停自动回复' : takeover ? '人工处理中' : 'AI 接待中' }}
                </span>
                <el-button
                  size="small"
                  plain
                  :type="takeover ? 'primary' : 'default'"
                  :loading="takeoverSaving"
                  @click="setTakeover(!takeover)"
                >
                  {{ takeover ? '启动 AI 接管' : '转人工' }}
                </el-button>
              </div>
              <el-button
                v-if="normalizeStatus(activeConversation) === 'disqualified'"
                size="small"
                plain
                type="success"
                @click="resetDisqualified"
              >
                重置不符合
              </el-button>
              <el-button size="small" type="danger" plain @click="restartConversation">重启会话</el-button>
              <el-button size="small" type="primary" @click="gotoArchive">面试登记</el-button>
            </div>
          </div>

          <div v-if="recontactSummary" class="conversation-recontact">自动复聊 · {{ recontactSummary }}</div>
          <div v-if="recipientBinding && recipientBlocked" class="recipient-alert" role="status">
            <div>
              <strong>{{ recipientBinding.status === 'awaiting' ? '等待企微核验' : '待确认发送对象' }}</strong>
              <p v-if="recipientBinding.status === 'awaiting'">
                备注码 <code>{{ recipientBinding.remark }}</code>。点「自动设备注」由客户端写进企微，核验通过后自动更新。
              </p>
              <p v-else-if="recipientBinding.status === 'conflict'">
                企微有同名联系人。待回复消息已保留，请确认这位客户。
              </p>
              <p v-else>企微备注已变化或无法核验。待回复消息已保留，请重新确认。</p>
            </div>
            <el-button
              v-if="recipientBinding.status === 'awaiting'"
              size="small"
              type="primary"
              plain
              :loading="applyingRemark"
              @click="applyRecipientRemark"
            >
              自动设备注
            </el-button>
            <el-button
              v-if="recipientBinding.status !== 'awaiting'"
              size="small"
              type="warning"
              plain
              :loading="issuingRecipient"
              @click="confirmRecipient"
            >
              确认发送对象
            </el-button>
          </div>

          <el-alert
            v-if="msgError"
            class="panel-alert"
            type="error"
            :title="msgError"
            show-icon
            :closable="false"
          />

          <ChatMessageList
            :messages="visibleMessages"
            :loading="msgLoading"
            :has-more="messages.length > visibleCount"
            empty-text="暂无消息"
            @load-more="visibleCount += 50"
          />

          <div class="chat-input">
            <el-input
              v-model="draft"
              type="textarea"
              :rows="2"
              resize="none"
              placeholder="输入消息，Ctrl+Enter 发送"
              aria-label="输入消息，Ctrl+Enter 发送，Enter 换行"
              @keydown.ctrl.enter.prevent="send"
              @keydown.meta.enter.prevent="send"
            />
            <div class="input-foot">
              <el-select v-model="attachmentKey" class="message-material" clearable filterable placeholder="选择图片或位置卡"
                aria-label="选择图片或位置卡" :loading="optionsLoading" :disabled="sending || recipientBlocked"
                :no-data-text="optionsError || '当前账号没有可发送的图片或位置卡'" @visible-change="openSendOptions">
                <el-option v-for="item in sendOptions" :key="sendOptionKey(item)" :value="sendOptionKey(item)" :label="sendOptionLabel(item)">
                  <span>{{ sendOptionLabel(item) }}</span>
                  <small v-if="item.address" class="material-address">{{ item.address }}</small>
                </el-option>
              </el-select>
              <el-button type="primary" :loading="sending" :disabled="(!draft.trim() && !attachmentKey) || recipientBlocked" @click="send">
                发送
              </el-button>
            </div>
          </div>
        </template>
        <div v-else class="chat-empty">
          <el-empty description="选择一个客户开始聊天" :image-size="100" />
        </div>
      </div>
    </div>

    <DeviceQueueDrawer
      v-model="queueOpen"
      :code="queueDevice?.device_code || ''"
      :name="queueDevice?.name || ''"
      :initial-tab="queueTab"
      @open-conversation="openCatchupConversation"
    />
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  ChatDotSquare,
  CircleCheck,
  CircleClose,
  Search,
  Warning,
} from '@element-plus/icons-vue'
import ChatMessageList from '../components/ops/ChatMessageList.vue'
import DeviceQueueDrawer from '../components/DeviceQueueDrawer.vue'
import {
  conversationsApi,
  devicesApi,
  type AgentConversation,
  type AgentDeviceItem,
  type AgentMessage,
  type MessageListResult,
  type SendOption,
} from '../api/agent'
import { getAiControl, getCatchup, type AiControlState } from '../api/ai-control'
import { oldCustomersApi } from '../api/old-customers'
import { createAgentStream } from '../api/realtime'
import { formatDateTime } from '../utils/format'
import { deviceOnline, isWebTestDevice } from '../components/agent/device-workflow-entry'
import { recontactReturnRoute, recontactTime } from '../components/recontact/recontact-view'

const router = useRouter()
const route = useRoute()
const returnToRecontact = computed(() => recontactReturnRoute(route.query))

const devices = ref<AgentDeviceItem[]>([])
const devicesLoading = ref(false)
const devicesError = ref('')
const deviceUnread = ref<Record<number, number>>({})
const activeDevice = ref<AgentDeviceItem | null>(null)
let deviceSelection = 0
const activeQueueDepth = computed(() => (activeDevice.value?.queue_depth ?? 0) + (activeDevice.value?.client_queue_depth ?? 0))

const conversations = ref<AgentConversation[]>([])
const convLoading = ref(false)
const convError = ref('')
const statusFilter = ref('all')
const dateRange = ref<[string, string] | null>(lastWeekRange())
type CustomerSearchResult = { device: AgentDeviceItem; conversation: AgentConversation }
const customerSearch = ref('')
const searchTerm = computed(() => customerSearch.value.trim().toLocaleLowerCase())
const searchLoading = ref(false)
const searchError = ref('')
const history = ref<CustomerSearchResult[]>([])
const searchResults = computed(() => history.value.filter(({ conversation }) =>
  [conversation.nickname, conversation.remark].some(value => value?.toLocaleLowerCase().includes(searchTerm.value)),
))
let searchRequest: AbortController | undefined

const activeConversation = ref<AgentConversation | null>(null)
const messages = ref<AgentMessage[]>([])
const conversationRecontact = ref<MessageListResult['recontact']>()
const recontactSummary = computed(() => {
  const state = conversationRecontact.value
  if (!state) return ''
  const labels: Record<string, string> = { scheduled: '待发送', sending: '发送中', paused: '已暂停', sent: '已发出', cancelled: '已取消', failed: '发送失败', unknown: '待核对' }
  return [labels[state.status], state.round && `第 ${state.round} 轮`, state.due_at && `预计 ${recontactTime(state.due_at)}`, state.reason]
    .filter(Boolean).join(' · ')
})
const msgLoading = ref(false)
const msgError = ref('')
const visibleCount = ref(50)
const draft = ref('')
const sending = ref(false)
const attachmentKey = ref('')
const sendOptions = ref<SendOption[]>([])
const optionsLoading = ref(false)
const optionsError = ref('')
let optionsRequest = 0
let sendAttempt: { fingerprint: string; key: string } | undefined
watch(() => [activeDevice.value?.device_code, activeConversation.value?.customer_id].join(':'), () => {
  conversationRecontact.value = undefined
  optionsRequest += 1
  attachmentKey.value = ''
  sendOptions.value = []
  optionsError.value = ''
  optionsLoading.value = false
  sendAttempt = undefined
}, { flush: 'sync' })
const issuingRecipient = ref(false)
const applyingRemark = ref(false)
const recipientBinding = computed(() => activeConversation.value?.recipient_binding)
const recipientBlocked = computed(() => recipientBinding.value != null && recipientBinding.value.status !== 'verified')
const takeover = computed(() => Boolean(activeConversation.value?.takeover))
const activeAccountPaused = computed(() => activeConversation.value !== null && replyOwnerOf(activeConversation.value) === 'account_paused')
const takeoverSaving = ref(false)
const leftCollapsed = ref(false)
const queueOpen = ref(false)
const queueDevice = ref<AgentDeviceItem | null>(null)
const queueTab = ref<'client' | 'catchup'>('client')
/** 暂停账号的待回复数量，按 device_code 存，用于选中账号的详情 */
const catchupCounts = ref<Record<string, number>>({})

/** 账号级急停：按 device_code 存，换账号后运营意图仍然有效 */
const aiControl = ref<Record<string, AiControlState>>({})
const replyOwnerSaving = ref<number | null>(null)

let convTimer: ReturnType<typeof setInterval> | null = null
let msgTimer: ReturnType<typeof setInterval> | null = null
let conversationRequest = 0

const visibleMessages = computed(() => {
  if (messages.value.length <= visibleCount.value) return messages.value
  return messages.value.slice(messages.value.length - visibleCount.value)
})

const filteredConversations = computed(() => {
  let list = conversations.value
  if (dateRange.value && dateRange.value.length === 2) {
    const [start, end] = dateRange.value
    list = list.filter((item) => {
      const day = (item.last_msg_at || '').slice(0, 10)
      return Boolean(day) && day >= start && day <= end
    })
  }
  if (statusFilter.value && statusFilter.value !== 'all') {
    list = list.filter((item) => normalizeStatus(item) === statusFilter.value)
  }
  return list
})

watch([() => Boolean(searchTerm.value), () => JSON.stringify(devices.value.map(device => device.device_code))], ([searching]) => {
  if (searching) void loadCustomerHistory()
  else {
    searchRequest?.abort()
    history.value = []
  }
})

async function loadCustomerHistory(): Promise<void> {
  searchRequest?.abort()
  const request = new AbortController()
  searchRequest = request
  searchLoading.value = true
  searchError.value = ''
  try {
    const results = await Promise.allSettled(devices.value.map(async (device) => {
      const { data } = await conversationsApi.list({ device_code: device.device_code }, request.signal)
      return (data.items || []).map(conversation => ({ device, conversation }))
    }))
    if (request.signal.aborted) return
    const loaded = results.flatMap(result => result.status === 'fulfilled' ? result.value : [])
    history.value = loaded.sort((a, b) =>
      (b.conversation.last_msg_at || '').localeCompare(a.conversation.last_msg_at || ''),
    )
    const failed = results.filter(result => result.status === 'rejected').length
    if (failed) {
      searchError.value = failed === results.length
        ? '历史会话加载失败，请点刷新重试。'
        : `${failed} 个账号的历史会话加载失败，可点刷新重试。`
    }
  } finally {
    if (searchRequest === request) searchLoading.value = false
  }
}

function refreshCustomerList(): void {
  if (searchTerm.value) void loadCustomerHistory()
  else void loadConversations()
}

function openSearchResult(result: CustomerSearchResult): void {
  const device = devices.value.find(item => item.device_code === result.device.device_code)
  if (!device) return
  void selectDevice(device, true)
  const current = conversations.value.find(item => item.customer_id === result.conversation.customer_id)
  void selectConversation(current || result.conversation)
}

function lastWeekRange(): [string, string] {
  const end = new Date()
  const start = new Date(end.getTime() - 6 * 86400000)
  const fmt = (date: Date) =>
    `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  return [fmt(start), fmt(end)]
}

function activeDeviceStatus(device: AgentDeviceItem) {
  if (isWebTestDevice(device)) return { label: '网页测试', tone: 'neutral' }
  if (deviceOnline(device)) return { label: '在线', tone: 'on' }
  if (device.bridge_state === 'scanning') return { label: '等待扫码', tone: 'waiting' }
  return { label: '离线', tone: 'off' }
}

function normalizeStatus(conversation: AgentConversation): string {
  if (
    conversation.recruit_status === 'invited' ||
    conversation.state === 'silent_invite' ||
    conversation.state === 'followup_invite'
  )
    return 'invited'
  if (conversation.recruit_status === 'disqualified' || conversation.state === 'disqualified')
    return 'disqualified'
  if (conversation.recruit_status === 'pending_invite' || conversation.state === 'pending_invite')
    return 'pending_invite'
  if (conversation.state === 'ai_abnormal') return 'ai_abnormal'
  return 'active'
}

const STATUS_LABELS: Record<string, string> = {
  active: '进行中',
  pending_invite: '待邀约',
  invited: '已邀约',
  disqualified: '不符合',
  ai_abnormal: 'AI异常',
  waiting: '等待回复',
  silent: '沉默',
  timeout_1: '追问1',
  timeout_2: '追问2',
  timeout_3: '追问3',
  new: '新对话',
}

function statusLabel(conversation: AgentConversation): string {
  return STATUS_LABELS[normalizeStatus(conversation)] || conversation.state || '进行中'
}

function statusTagType(conversation: AgentConversation): 'success' | 'warning' | 'danger' | 'info' {
  const status = normalizeStatus(conversation)
  if (status === 'invited') return 'success'
  if (status === 'pending_invite') return 'warning'
  if (status === 'disqualified' || status === 'ai_abnormal') return 'danger'
  return 'info'
}

function stateMeta(conversation: AgentConversation): { icon: unknown; cls: string } {
  const status = normalizeStatus(conversation)
  if (status === 'invited') return { icon: CircleCheck, cls: 'si-green' }
  if (status === 'disqualified') return { icon: CircleClose, cls: 'si-gray' }
  if (status === 'pending_invite') return { icon: CircleCheck, cls: 'si-yellow' }
  if (status === 'ai_abnormal') return { icon: Warning, cls: 'si-red' }
  return { icon: ChatDotSquare, cls: 'si-blue' }
}

const AVATAR_COLORS = ['#409eff', '#67c23a', '#e6a23c', '#f56c6c', '#909399', '#9b59b6']
function avatarColor(conversation: AgentConversation): string {
  const name = String(conversation.nickname || conversation.customer_id || '')
  let hash = 0
  for (let index = 0; index < name.length; index += 1) {
    hash = name.charCodeAt(index) + ((hash << 5) - hash)
  }
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length]
}

function previewMessage(content: string): string {
  if (!content) return ''
  if (content.startsWith('###图片')) return '[图片]'
  if (content.startsWith('###文件')) return '[文件]'
  return content
}

function shortConversationTime(value: string): string {
  if (!value) return ''
  const text = formatDateTime(value)
  return text.slice(5, 16)
}

/* ---------- 回复归属（reply_owner） ---------- */
type ReplyOwner = 'ai' | 'human' | 'old_customer_paused' | 'old_customer_allowed' | 'account_paused'

const REPLY_OWNER_VALUES: ReplyOwner[] = [
  'ai',
  'human',
  'old_customer_paused',
  'old_customer_allowed',
  'account_paused',
]

const REPLY_OWNER_LABELS: Record<ReplyOwner, string> = {
  ai: 'AI 接待中',
  human: '人工处理中',
  old_customer_paused: '老客户·暂停',
  old_customer_allowed: '老客户·允许',
  account_paused: '账号已暂停',
}

const REPLY_OWNER_ACTIONS: Record<ReplyOwner, string> = {
  ai: '转人工',
  human: '交还 AI',
  old_customer_paused: '允许回复',
  old_customer_allowed: '暂停回复',
  account_paused: '',
}

/** 后端未返回原因时兜底，语义与契约的优先级保持一致 */
const REPLY_OWNER_REASONS: Record<ReplyOwner, string> = {
  ai: '当前由 AI 按人设自动回复',
  human: '该会话已切到人工，AI 不会自动回复',
  old_customer_paused: '该客户在登录时已标为老客户，当前设置为不回复；可在老客户名单里改',
  old_customer_allowed: '该客户在登录时已标为老客户，当前允许 AI 回复；可在老客户名单里改',
  account_paused: '所属账号已暂停自动发送，恢复后才会回复',
}

function isDevicePaused(device: AgentDeviceItem): boolean {
  return Boolean(aiControl.value[device.device_code]?.paused)
}

function isDevicePausedCode(code: string): boolean {
  return Boolean(code && aiControl.value[code]?.paused)
}

function replyOwnerOf(conversation: AgentConversation): ReplyOwner {
  const raw = conversation.reply_owner
  if (typeof raw === 'string' && (REPLY_OWNER_VALUES as string[]).includes(raw)) {
    return raw as ReplyOwner
  }
  // 后端还没返回 reply_owner 时按已知状态降级，避免标签整片空白
  if (isDevicePausedCode(conversation.device_code)) return 'account_paused'
  return conversation.takeover ? 'human' : 'ai'
}

function replyOwnerLabel(conversation: AgentConversation): string {
  return REPLY_OWNER_LABELS[replyOwnerOf(conversation)]
}

function replyOwnerAction(conversation: AgentConversation): string {
  return REPLY_OWNER_ACTIONS[replyOwnerOf(conversation)]
}

function replyOwnerReason(conversation: AgentConversation): string {
  const owner = replyOwnerOf(conversation)
  if (owner === 'account_paused') return REPLY_OWNER_REASONS.account_paused
  const raw = conversation.reply_owner_reason
  if (typeof raw === 'string' && raw.trim()) return raw.trim()
  return REPLY_OWNER_REASONS[owner]
}

/* ---------- 设备 ---------- */
async function loadDevices(): Promise<void> {
  devicesLoading.value = true
  devicesError.value = ''
  try {
    const { data } = await devicesApi.list({ my: true, page: 1, page_size: 1000 })
    devices.value = data.items || []
    if (!activeDevice.value) {
      const linkedDevice = route.query.device_code
      const device = typeof linkedDevice === 'string'
        ? devices.value.find(item => item.device_code === linkedDevice)
        : devices.value[0]
      if (!device) {
        if (typeof linkedDevice === 'string') devicesError.value = '该企微账号不可访问'
        return
      }
      const linkedCustomer = linkedDevice ? route.query.customer_id : undefined
      if (typeof linkedCustomer === 'string') dateRange.value = null
      const selection = selectDevice(device, true)
      const selected = deviceSelection
      await selection
      if (selected === deviceSelection && route.query.queue === '1') openQueue(device)
      if (typeof linkedCustomer === 'string' && selected === deviceSelection) {
        const conversation = conversations.value.find(item => String(item.customer_id) === linkedCustomer)
        if (conversation) await selectConversation(conversation)
        else if (!convError.value) convError.value = '该客户会话不可访问'
      }
    } else if (activeDevice.value) {
      const current = devices.value.find((item) => item.id === activeDevice.value?.id)
      if (current) activeDevice.value = current
    }
    void loadAiControls().then(() => loadCatchupCounts())
  } catch (err: any) {
    devicesError.value = err?.response?.data?.detail || '设备列表加载失败'
  } finally {
    devicesLoading.value = false
  }
}

/** 逐台读急停状态；接口未就绪或个别设备失败都按未暂停处理，不挡设备列表 */
async function loadAiControls(): Promise<void> {
  const entries = await Promise.allSettled(
    devices.value.map(async (device) => {
      const { data } = await getAiControl(device.device_code)
      return [device.device_code, data] as const
    }),
  )
  const next: Record<string, AiControlState> = {}
  for (const entry of entries) {
    if (entry.status === 'fulfilled') next[entry.value[0]] = entry.value[1]
  }
  aiControl.value = next
}

/** 只给暂停中的账号拉待回复数量 */
async function loadCatchupCounts(): Promise<void> {
  const pausedDevices = devices.value.filter(isDevicePaused)
  if (!pausedDevices.length) {
    catchupCounts.value = {}
    return
  }
  const entries = await Promise.allSettled(
    pausedDevices.map(async (device) => {
      const { data } = await getCatchup(device.device_code)
      return [device.device_code, data.total || 0] as const
    }),
  )
  const next: Record<string, number> = {}
  for (const entry of entries) {
    if (entry.status === 'fulfilled') next[entry.value[0]] = entry.value[1]
  }
  catchupCounts.value = next
}

function deviceCatchup(device: AgentDeviceItem): number {
  return catchupCounts.value[device.device_code] || 0
}

async function selectDevice(device: AgentDeviceItem, keepSearch = false): Promise<void> {
  if (!keepSearch) customerSearch.value = ''
  if (activeDevice.value?.id === device.id) return
  deviceSelection += 1
  activeDevice.value = device
  activeConversation.value = null
  conversations.value = []
  msgSeq += 1
  msgLoading.value = false
  messages.value = []
  draft.value = ''
  await loadConversations()
}

function openQueue(device: AgentDeviceItem): void {
  queueDevice.value = device
  queueTab.value = deviceCatchup(device) > 0 ? 'catchup' : 'client'
  queueOpen.value = true
}

/** 抽屉里点「去回复」：切到对应设备并打开该客户的会话 */
async function openCatchupConversation(customerId: number): Promise<void> {
  const device = queueDevice.value
  queueOpen.value = false
  if (!device) return
  const selection = selectDevice(device)
  const selected = deviceSelection
  await selection
  if (selected !== deviceSelection) return
  const found = conversations.value.find((item) => item.customer_id === customerId)
  if (found) {
    await selectConversation(found)
    return
  }
  // 默认只列最近 7 天，老会话可能在筛选外：清掉筛选再找一次
  dateRange.value = null
  statusFilter.value = 'all'
  await loadConversations()
  if (selected !== deviceSelection) return
  const retried = conversations.value.find((item) => item.customer_id === customerId)
  if (retried) await selectConversation(retried)
  else ElMessage.warning('当前设备会话列表里找不到这位客户')
}

/* ---------- 会话 ---------- */
async function loadConversations(silent = false): Promise<void> {
  const device = activeDevice.value
  if (!device) return
  const request = ++conversationRequest
  if (!silent) {
    convLoading.value = true
    convError.value = ''
  }
  try {
    const { data } = await conversationsApi.list({
      device_code: device.device_code,
      start_date: dateRange.value?.[0],
      end_date: dateRange.value?.[1],
      status: statusFilter.value === 'all' ? undefined : statusFilter.value,
      page: 1,
      page_size: 1000,
    })
    if (request !== conversationRequest || activeDevice.value?.device_code !== device.device_code) return
    conversations.value = data.items || []
    deviceUnread.value = {
      ...deviceUnread.value,
      [device.id]: data.total_unread || 0,
    }
    if (activeConversation.value) {
      const current = conversations.value.find(
        (item) => item.customer_id === activeConversation.value?.customer_id,
      )
      if (current) {
        activeConversation.value = current
      } else {
        activeConversation.value = null
        messages.value = []
      }
    }
  } catch (err: any) {
    if (request === conversationRequest && !silent) {
      convError.value = err?.response?.data?.detail || '会话列表加载失败'
    }
  } finally {
    if (request === conversationRequest) convLoading.value = false
  }
}

function onStatusChange(): void {
  if (!activeConversation.value || statusFilter.value === 'all') return
  if (normalizeStatus(activeConversation.value) !== statusFilter.value) {
    activeConversation.value = null
    messages.value = []
  }
}

/* ---------- 消息 ---------- */
async function selectConversation(conversation: AgentConversation): Promise<void> {
  const previousUnread = Number(conversation.unread || 0)
  activeConversation.value = conversation
  conversation.unread = 0
  if (activeDevice.value) {
    deviceUnread.value = {
      ...deviceUnread.value,
      [activeDevice.value.id]: Math.max(
        0,
        (deviceUnread.value[activeDevice.value.id] || 0) - previousUnread,
      ),
    }
  }
  visibleCount.value = 50
  draft.value = ''
  await loadMessages(true)
}

// 请求序号：切换会话后旧请求的响应必须作废，否则会把上个会话的消息覆盖进来
let msgSeq = 0

async function loadMessages(reset = false, refreshReceipts = false): Promise<void> {
  const device = activeDevice.value
  const conversation = activeConversation.value
  if (!device || !conversation) return
  const seq = ++msgSeq
  if (reset) {
    messages.value = []
    msgLoading.value = true
  }
  msgError.value = ''
  const awaitingReceipt = messages.value.some(message => message.status === 'queued' ||
    (message.status === 'unknown' && Date.now() - Date.parse(message.created_at) < 15 * 60_000))
  const afterId = reset || refreshReceipts || awaitingReceipt ? 0 : messages.value.reduce((max, message) => Math.max(max, message.id), 0)
  try {
    const { data } = await conversationsApi.messages({
      device_code: device.device_code,
      customer_id: conversation.customer_id,
      after_id: afterId,
      include_recontact: 1,
    })
    if (seq !== msgSeq) return
    if (activeDevice.value?.device_code !== device.device_code || activeConversation.value?.customer_id !== conversation.customer_id) return
    conversationRecontact.value = data.recontact
    const chronological = (left: AgentMessage, right: AgentMessage) =>
      Date.parse(left.created_at) - Date.parse(right.created_at) || left.id - right.id
    const incoming = [...(data.items || [])].sort(chronological)
    if (afterId === 0) {
      messages.value = incoming
    } else if (incoming.length) {
      const known = new Set(messages.value.map((message) => message.id))
      messages.value = [...messages.value, ...incoming.filter((message) => !known.has(message.id))].sort(chronological)
    }
    if (reset) conversation.unread = 0
  } catch (err: any) {
    if (seq === msgSeq && reset) msgError.value = err?.response?.data?.detail || '消息加载失败'
  } finally {
    if (seq === msgSeq && reset) msgLoading.value = false
  }
}

/* ---------- 工具栏 ---------- */
/** 只改会话归属，不弹提示；调用方决定怎么说 */
async function applyTakeover(conversation: AgentConversation, next: boolean): Promise<void> {
  const deviceCode = conversation.device_code || activeDevice.value?.device_code || ''
  if (!deviceCode) throw new Error('缺少设备编号')
  const { data } = await conversationsApi.takeover(deviceCode, conversation.customer_id, next)
  const applied = Boolean(data.takeover)
  conversation.takeover = applied ? 1 : 0
  if (activeConversation.value?.customer_id === conversation.customer_id) {
    activeConversation.value.takeover = conversation.takeover
  }
  const row = conversations.value.find((item) => item.customer_id === conversation.customer_id)
  if (row) row.takeover = conversation.takeover
}

async function setTakeover(next: boolean): Promise<void> {
  const conversation = activeConversation.value
  if (!conversation || takeoverSaving.value) return
  takeoverSaving.value = true
  try {
    await applyTakeover(conversation, next)
    void loadConversations(true)
    if (next) {
      ElMessage.warning('已切到人工。企微客户端同步前，已取到的回复仍可能发出。')
    } else if (replyOwnerOf(conversation) === 'account_paused') {
      ElMessage.warning('已交还 AI。账号暂停期间，AI 不会自动回复。')
    } else {
      ElMessage.success('已启动 AI 接管')
    }
  } catch (err: any) {
    ElMessage.error(err?.response?.data?.detail || '操作失败')
  } finally {
    takeoverSaving.value = false
  }
}

/** 列表里的回复归属标签：点一下就地切换 */
async function toggleReplyOwner(conversation: AgentConversation): Promise<void> {
  if (replyOwnerSaving.value === conversation.customer_id) return
  const owner = replyOwnerOf(conversation)
  if (owner === 'account_paused') return
  const deviceCode = conversation.device_code || activeDevice.value?.device_code || ''
  if (!deviceCode) return
  replyOwnerSaving.value = conversation.customer_id
  try {
    if (owner === 'ai' || owner === 'human') {
      const next = owner !== 'human'
      await applyTakeover(conversation, next)
      if (next) {
        ElMessage.warning('已切到人工。企微客户端同步前，已取到的回复仍可能发出。')
      } else {
        ElMessage.success('已交还 AI')
      }
    } else {
      await setOldCustomerReply(deviceCode, conversation, owner === 'old_customer_paused')
    }
    await loadConversations(true)
  } catch (err: any) {
    ElMessage.error(err?.response?.data?.detail || '操作失败')
  } finally {
    replyOwnerSaving.value = null
  }
}

/**
 * 老客户接口的 ids 是名单行 id，不是 customer_id。
 * 会话列表已下发 old_customer_member_id 时直接按 id 改；昵称改名或同名都不会找错人。
 * 只有旧接口没带 id 时才回退到按昵称检索名单再按 customer_id 对上。
 */
async function setOldCustomerReply(
  deviceCode: string,
  conversation: AgentConversation,
  allowed: boolean,
): Promise<void> {
  const memberId = Number(conversation.old_customer_member_id)
  if (Number.isSafeInteger(memberId) && memberId > 0) {
    let accountId = String(conversation.account_id || '')
    if (!accountId) {
      const { data } = await oldCustomersApi.list(deviceCode, 1, '')
      if (data.state === 'saved' && data.account_id) accountId = data.account_id
    }
    if (!accountId) {
      ElMessage.warning('老客户名单还没上报，暂时改不了回复设置')
      return
    }
    await oldCustomersApi.update(deviceCode, accountId, [memberId], allowed)
    ElMessage.success(allowed ? '已允许该客户 AI 回复' : '已暂停该客户 AI 回复')
    return
  }
  const { data } = await oldCustomersApi.list(deviceCode, 1, conversation.nickname || '')
  if (data.state !== 'saved' || !data.account_id) {
    ElMessage.warning('老客户名单还没上报，暂时改不了回复设置')
    return
  }
  const member = data.items.find((item) => item.customer_id === conversation.customer_id)
  if (!member) {
    ElMessage.warning('老客户名单里找不到这位客户，请到老客户名单里设置')
    return
  }
  await oldCustomersApi.update(deviceCode, data.account_id, [member.id], allowed)
  ElMessage.success(allowed ? '已允许该客户 AI 回复' : '已暂停该客户 AI 回复')
}

async function restartConversation(): Promise<void> {
  const device = activeDevice.value
  const conversation = activeConversation.value
  if (!device || !conversation) return
  try {
    await ElMessageBox.confirm(
      `确认重启「${conversation.nickname || conversation.customer_id}」的会话？\n该客户的状态将重置为进行中，并尝试重跑尚未回复的消息。`,
      '重启会话',
      { type: 'warning', confirmButtonText: '确认重启', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  try {
    const { data } = await conversationsApi.restart(conversation.customer_id, device.device_code)
    // 按后端真实结果提示：清未读、下发重跑指令、解除暂停是三个独立结果，
    // 笼统说「已重启」会让运营以为卡住的回复已经处理，实际可能只是改了状态。
    const notes: string[] = []
    if (data.unread_cleared === true) notes.push('未读已清除')
    const controls = Array.isArray(data.controls) ? data.controls.length : 0
    if (controls > 0) notes.push(`已下发 ${controls} 个重跑指令`)
    else if (typeof data.controls_note === 'string' && data.controls_note) notes.push(data.controls_note)
    if (data.phase_reset === true) notes.push('已解除会话暂停')
    ElMessage.success(notes.length ? `会话已重启：${notes.join('；')}` : '会话已重启')
    activeConversation.value = null
    messages.value = []
    await loadConversations()
  } catch (err: any) {
    ElMessage.error(err?.response?.data?.detail || '重启失败')
  }
}

async function resetDisqualified(): Promise<void> {
  const device = activeDevice.value
  const conversation = activeConversation.value
  if (!device || !conversation) return
  try {
    await ElMessageBox.confirm(
      '确认将该客户状态改为「进行中」？之后 AI 将正常回复。',
      '重置不符合',
      { type: 'warning', confirmButtonText: '确认', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  try {
    await conversationsApi.resetDisqualified(conversation.customer_id, device.device_code)
    conversation.recruit_status = 'none'
    conversation.state = 'active'
    ElMessage.success('已重置为进行中')
    await loadConversations(true)
  } catch (err: any) {
    ElMessage.error(err?.response?.data?.detail || '操作失败')
  }
}

function gotoArchive(): void {
  const conversation = activeConversation.value
  if (!conversation) return
  router.push({
    path: '/archive',
    query: {
      device_code: conversation.device_code,
      customer_id: String(conversation.customer_id),
    },
  })
}

async function confirmRecipient(): Promise<void> {
  const conversation = activeConversation.value
  if (!conversation || issuingRecipient.value || !recipientBlocked.value) return
  const { device_code, customer_id } = conversation
  issuingRecipient.value = true
  try {
    const { data } = await conversationsApi.issueRecipientRemark(device_code, customer_id)
    const current = activeConversation.value
    if (current?.device_code === device_code && current.customer_id === customer_id) {
      current.recipient_binding = data
    }
  } catch (err: any) {
    ElMessage.error(err?.response?.data?.detail || '暂时无法生成会话备注')
  } finally {
    issuingRecipient.value = false
  }
}

/** 让客户端把备注码写进企微备注。指令走桥接队列，客户端点 UI 执行后回读确认。 */
async function applyRecipientRemark(): Promise<void> {
  const conversation = activeConversation.value
  const binding = recipientBinding.value
  if (!conversation || !binding?.remark || applyingRemark.value) return
  applyingRemark.value = true
  try {
    await conversationsApi.applyRecipientRemark(conversation.device_code, {
      name: String(conversation.nickname || conversation.name || ''),
      remark: binding.remark,
      conversation_id: String(conversation.external_conversation_id || ''),
    })
    ElMessage.success('已下发设置备注指令，客户端执行后自动核验')
  } catch (err: any) {
    ElMessage.error(err?.response?.data?.detail || '指令下发失败')
  } finally {
    applyingRemark.value = false
  }
}

/* ---------- 发送 ---------- */
function sendOptionKey(item: SendOption): string { return `${item.kind}:${item.id}` }
function sendOptionLabel(item: SendOption): string {
  return `${item.kind === 'location' ? '位置卡' : '图片'} · ${item.name}${item.position_name ? ` · ${item.position_name}` : ''}`
}

async function openSendOptions(open: boolean): Promise<void> {
  const code = activeDevice.value?.device_code
  const customer = activeConversation.value?.customer_id
  if (!open || !code || !customer) return
  const request = ++optionsRequest
  optionsError.value = ''
  optionsLoading.value = true
  try {
    const { data } = await conversationsApi.sendOptions(code, customer)
    if (request !== optionsRequest) return
    sendOptions.value = data.items
    if (!data.items.some(item => sendOptionKey(item) === attachmentKey.value)) attachmentKey.value = ''
  } catch {
    if (request === optionsRequest) optionsError.value = '素材加载失败，请重新打开选择框'
  } finally {
    if (request === optionsRequest) optionsLoading.value = false
  }
}

async function send(): Promise<void> {
  const device = activeDevice.value
  const conversation = activeConversation.value
  const content = draft.value.trim()
  const item = sendOptions.value.find(option => sendOptionKey(option) === attachmentKey.value)
  if (!device || !conversation || (!content && !item) || sending.value || recipientBlocked.value) return
  const attachment = item && { id: item.id, kind: item.kind }
  const fingerprint = JSON.stringify([device.device_code, conversation.customer_id, content, attachment])
  if (sendAttempt?.fingerprint !== fingerprint) sendAttempt = { fingerprint, key: crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}` }
  const attempt = sendAttempt
  sending.value = true
  try {
    const result = await conversationsApi.sendMessage(device.device_code, conversation.customer_id, content, attempt.key, attachment)
    if (sendAttempt === attempt) {
      sendAttempt = undefined
      if (draft.value.trim() === content) draft.value = ''
      if (item && attachmentKey.value === sendOptionKey(item)) attachmentKey.value = ''
    }
    const states = result.commands?.map(command => command.status) ?? [result.status]
    if (states.every(status => status === 'succeeded')) ElMessage.success('客户端已确认发送')
    else if (states.some(status => status === 'failed' || status === 'unknown')) ElMessage.warning('请查看各条消息的发送状态')
    else ElMessage.info('已提交，等待客户端发送')
    if (activeDevice.value?.device_code === device.device_code && activeConversation.value?.customer_id === conversation.customer_id) await loadMessages(true)
  } catch (err: any) {
    ElMessage.error(err?.response?.data?.detail || '发送失败')
  } finally {
    sending.value = false
  }
}

/* ---------- 轮询 ---------- */
function startTimers(): void {
  stopTimers()
  convTimer = setInterval(() => {
    if (document.hidden) return
    if (activeDevice.value) void loadConversations(true)
    // 只轮询暂停中的账号，保持详情里的积压数量更新。
    if (devices.value.some(isDevicePaused)) void loadCatchupCounts()
  }, 10000)
  msgTimer = setInterval(() => {
    if (document.hidden || !activeConversation.value) return
    void loadMessages(false)
  }, 3000)
}

function stopTimers(): void {
  if (convTimer) {
    clearInterval(convTimer)
    convTimer = null
  }
  if (msgTimer) {
    clearInterval(msgTimer)
    msgTimer = null
  }
}

/* ---------- SSE 实时层（对齐 theme/realtime.js）：事件到达提前刷新，轮询兜底保留 ---------- */
const REFRESH_THROTTLE_MS = 300
let lastMessageRefresh = 0
let lastConvRefresh = 0

function throttledMessageRefresh(): void {
  const now = Date.now()
  if (now - lastMessageRefresh < REFRESH_THROTTLE_MS) return
  lastMessageRefresh = now
  void loadMessages(false)
}

function throttledConvRefresh(): void {
  const now = Date.now()
  if (now - lastConvRefresh < REFRESH_THROTTLE_MS) return
  lastConvRefresh = now
  void loadConversations(true)
}

const stream = createAgentStream({
  onReady: () => throttledConvRefresh(),
  onMessageCreated: (payload) => {
    const message = payload?.message as { direction?: string } | undefined
    if (message?.direction === 'inbound' && activeConversation.value) {
      throttledMessageRefresh()
    }
    throttledConvRefresh()
  },
  onCommandUpdated: (payload) => {
    if (activeConversation.value && Number(payload?.customer_id) === Number(activeConversation.value.customer_id)) {
      if (payload?.status === 'failed') ElMessage.error(`发送失败：${String(payload.error || '设备未确认送达')}`)
      void loadMessages(false, true)
    }
    throttledConvRefresh()
  },
  onDeviceUpdated: () => void loadDevices(),
})

onMounted(async () => {
  await loadDevices()
  startTimers()
  stream.start()
})

onBeforeUnmount(() => {
  stopTimers()
  stream.stop()
  searchRequest?.abort()
})
</script>

<style scoped>
.conv-page {
  height: calc(100vh - 120px);
}

.conv-container {
  display: flex;
  height: 100%;
  min-height: 520px;
  overflow: hidden;
  background: #fff;
  border-radius: 8px;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.06);
}

.left-panel {
  display: flex;
  flex-direction: column;
  width: 230px;
  flex-shrink: 0;
  background: #fafafa;
  border-right: 1px solid #ebeef5;
  transition: width 0.18s ease;
}

.left-collapsed .left-panel {
  width: 0;
  border-right: 0;
  overflow: hidden;
}

.panel-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 44px;
  padding: 10px 14px;
  border-bottom: 1px solid #ebeef5;
  font-size: 14px;
  font-weight: 600;
  color: #303133;
}

.panel-title-wrap {
  flex-wrap: wrap;
  row-gap: 6px;
}

.mid-title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
}

.mid-actions {
  display: inline-flex;
  align-items: center;
}

.search-scope {
  width: 100%;
  color: var(--el-text-color-secondary);
  font-size: 12px;
  font-weight: 400;
}

.search-result {
  width: 100%;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
}

.search-result:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: -2px;
}

.search-result-text {
  min-width: 0;
  flex: 1;
  display: grid;
  gap: 3px;
  overflow-wrap: anywhere;
}

.search-account {
  color: var(--el-text-color-secondary);
  font-size: 12px;
}

.filter-row {
  display: flex;
  gap: 6px;
  align-items: center;
  width: 100%;
}

.filter-select {
  width: 96px;
  flex-shrink: 0;
}

.filter-daterange {
  flex: 1;
  min-width: 0;
}

.filter-daterange :deep(.el-range-input) {
  font-size: 11px;
}

.device-list {
  flex: 1;
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;
  padding: 8px 0;
}

.device-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: calc(100% - 12px);
  min-height: 44px;
  margin: 2px 6px;
  padding: 10px 14px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 13px;
  text-align: start;
  cursor: pointer;
  transition: background 0.15s;
}

.device-item:hover {
  background: #f0f2f5;
}

.device-item.active {
  background: #ecf5ff;
  color: var(--el-color-primary);
}

.device-item:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: -2px;
}

.online-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
  background: #c0c4cc;
}

.online-dot.on {
  background: #67c23a;
}

.online-dot.off {
  background: #f56c6c;
}

.online-dot.waiting {
  background: var(--el-color-warning);
}

.device-name {
  flex: 1;
  min-width: 0;
  line-height: 1.35;
  white-space: normal;
  overflow-wrap: anywhere;
}

.selected-device {
  width: 100%;
  min-width: 0;
  padding: 7px 10px;
  border-radius: 8px;
  background: var(--el-fill-color-light);
}

.selected-device-name {
  color: var(--el-text-color-primary);
  line-height: 1.4;
  overflow-wrap: anywhere;
}

.selected-device-row,
.selected-device-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 8px;
}

.selected-device-row {
  justify-content: space-between;
}

.selected-device-meta,
.queue-stale-note {
  color: var(--el-text-color-secondary);
  font-size: 12px;
  font-weight: 400;
}

.selected-device-status {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.account-paused,
.queue-stale-note {
  color: var(--el-color-warning-dark-2);
}

.selected-device-queue {
  white-space: nowrap;
}

.panel-error {
  margin: 8px 14px;
  color: var(--bd-danger);
  font-size: 12px;
}

.mid-panel {
  display: flex;
  flex-direction: column;
  width: 330px;
  flex-shrink: 0;
  border-right: 1px solid #ebeef5;
}

.customer-list {
  flex: 1;
  overflow-y: auto;
}

.panel-alert {
  margin: 8px 12px;
}

.customer-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 14px;
  border-bottom: 1px solid #f5f5f5;
  cursor: pointer;
  transition: background 0.15s;
}

.customer-item:hover {
  background: #f5f7fa;
}

.customer-item.active {
  background: #ecf5ff;
}

.customer-avatar-wrap {
  position: relative;
  display: inline-block;
  flex-shrink: 0;
}

.state-icon {
  position: absolute;
  right: -2px;
  bottom: -2px;
  padding: 1px;
  border-radius: 50%;
  background: #fff;
  font-size: 16px;
}

.si-green {
  color: #67c23a;
}

.si-yellow {
  color: #e6a23c;
}

.si-gray {
  color: #c0c4cc;
}

.si-blue {
  color: #409eff;
}

.si-red {
  color: #f56c6c;
}

.customer-info {
  flex: 1;
  min-width: 0;
}

.customer-name {
  margin-bottom: 2px;
  overflow: hidden;
  font-size: 14px;
  color: #303133;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.customer-remark {
  display: inline-block;
  max-width: 110px;
  margin-left: 6px;
  padding: 1px 6px;
  overflow: hidden;
  border-radius: 4px;
  background: #f0f2f5;
  color: #606266;
  font-size: 12px;
  vertical-align: bottom;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.customer-sub-line {
  margin-top: 2px;
  overflow: hidden;
  font-size: 12px;
  line-height: 1.4;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.sub-name {
  margin-right: 8px;
  color: #303133;
  font-weight: 600;
}

.sub-phone {
  margin-right: 8px;
  color: #909399;
}

.sub-factory {
  margin-right: 8px;
  color: #409eff;
}

.sub-city {
  color: #67c23a;
}

.customer-msg {
  margin-top: 2px;
  overflow: hidden;
  color: #909399;
  font-size: 12px;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.customer-owner-line {
  margin-top: 4px;
}

.reply-owner {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 18px;
  padding: 0 6px;
  border: 1px solid #e9e9eb;
  border-radius: 3px;
  background: #f4f4f5;
  color: #909399;
  font-family: inherit;
  font-size: 11px;
  line-height: 16px;
  cursor: pointer;
}

.reply-owner:disabled {
  opacity: 0.6;
  cursor: default;
}

.owner-label {
  font-weight: 500;
}

.owner-action {
  padding-left: 6px;
  border-left: 1px solid currentColor;
  opacity: 0.85;
}

.owner-ai {
  border-color: #e1f3d8;
  background: #f0f9eb;
  color: #529b2e;
}

.owner-human {
  border-color: #faecd8;
  background: #fdf6ec;
  color: #b88230;
}

.owner-old_customer_allowed {
  border-color: #d9ecff;
  background: #ecf5ff;
  color: #337ecc;
}

.owner-old_customer_paused {
  border-color: #e9e9eb;
  background: #f4f4f5;
  color: #909399;
}

.owner-account_paused {
  border-color: #e9e9eb;
  background: #f4f4f5;
  color: #909399;
  cursor: default;
}

.customer-time {
  flex-shrink: 0;
  align-self: flex-start;
  padding-top: 2px;
  color: #c0c4cc;
  font-size: 11px;
  white-space: nowrap;
}

.interview-badge {
  color: #67c23a;
  font-weight: 500;
}

.right-panel {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
}

.conversation-recontact {
  padding: 6px 16px;
  color: var(--el-text-color-secondary);
  font-size: 12px;
}

.recipient-alert {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  margin: 8px 12px 0;
  padding: 10px 12px;
  border: 1px solid var(--el-color-warning-light-5);
  border-radius: var(--el-border-radius-base);
  background: var(--el-color-warning-light-9);
  color: var(--el-text-color-primary);
  font-size: 13px;
}

.recipient-alert p {
  margin: 3px 0 0;
  line-height: 1.5;
}

.recipient-alert code {
  color: inherit;
  font-weight: 600;
  overflow-wrap: anywhere;
  user-select: all;
}

.chat-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 16px;
  border-bottom: 1px solid #ebeef5;
  flex-wrap: wrap;
}

.chat-header-left {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
  flex-wrap: wrap;
}

.chat-name {
  flex-shrink: 0;
  font-size: 15px;
  font-weight: 600;
}

.chat-nickname {
  margin-left: 4px;
  color: #c0c4cc;
  font-size: 12px;
  font-weight: 400;
}

.chat-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.reply-mode {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.reply-mode-state {
  padding: 1px 8px;
  border: 1px solid transparent;
  border-radius: 4px;
  font-size: 12px;
  line-height: 20px;
  white-space: nowrap;
}

.reply-mode-state.ai {
  border-color: #c2e7b0;
  background: #f0f9eb;
  color: #529b2e;
}

.reply-mode-state.human {
  border-color: #f5dab1;
  background: #fdf6ec;
  color: #b88230;
}

.reply-mode-state.paused {
  border-color: var(--el-border-color-light);
  background: var(--el-fill-color-light);
  color: var(--el-text-color-regular);
}

.chat-empty {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
}

.chat-input {
  padding: 10px 16px;
  border-top: 1px solid #ebeef5;
}

.input-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 6px;
}

.message-material { width: min(330px, 76%); margin-right: auto; }
.material-address { color: var(--el-text-color-secondary); margin-left: 8px; }

@media (max-width: 1180px) {
  .left-panel {
    width: 190px;
  }

  .mid-panel {
    width: 300px;
  }

  .filter-row {
    flex-wrap: wrap;
  }

  .filter-select,
  .filter-daterange {
    flex: 1 1 100%;
    width: 100%;
  }

  .chat-name {
    max-width: 180px;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
}
</style>
