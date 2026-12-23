<template>
  <section class="archive-page">
    <div class="arch-grid">
      <div class="arch-left">
        <div class="arch-card">
          <div class="card-head" data-onboarding="interview-list">
            <b>面试登记清单（{{ filteredItems.length }} 条）</b>
            <el-button v-if="canEdit && !linkedConversation" link type="primary" @click="openManual">手动登记</el-button>
          </div>
          <div class="arch-filter">
            <el-select v-model="interviewFilter" size="small" class="arch-filter-select" aria-label="按面试状态筛选">
              <el-option label="全部" value="all" />
              <el-option label="已约面试" value="confirmed" />
              <el-option label="待确认" value="pending" />
              <el-option label="未约" value="none" />
              <el-option label="信息不全" value="incomplete" />
            </el-select>
          </div>
          <div v-if="loading" class="arch-empty">加载中…</div>
          <div v-else-if="loadError" class="arch-empty" role="alert">
            {{ loadError }}
            <el-button link type="primary" @click="load">重试</el-button>
          </div>
          <div v-else-if="!filteredItems.length" class="arch-empty">
            <template v-if="items.length">没有符合该筛选的登记。</template>
            <template v-else-if="linkedConversation">当前会话暂无关联登记。</template>
            <template v-else>还没有登记记录。Agent 对话收集到客户姓名、电话、面试时间后会自动出现在这里并推送群聊。</template>
          </div>
          <div v-else class="arch-list">
            <div
              v-for="item in filteredItems"
              :key="item.session_key"
              class="arch-item"
              :class="{ 'is-active': selected?.session_key === item.session_key }"
              @click="select(item)"
            >
              <div class="item-name">
                {{ item.name || '（未登记姓名）' }}
                <el-tag class="item-state" :type="interviewStateMeta(item).type" size="small" effect="plain">
                  {{ interviewStateMeta(item).label }}
                </el-tag>
                <span class="item-time">{{ item.interview_date }} {{ item.interview_time }}</span>
              </div>
              <div class="item-meta">
                {{ item.customer_nickname || '-' }} · {{ item.device_code || '-' }} ·
                  {{ statusText(item.notify_status, Boolean(item.appointment_dispatch)) }}
              </div>
            </div>
          </div>
        </div>

        <section v-if="items.length && !linkedConversation" class="arch-card conversation-coverage" aria-labelledby="coverage-title">
          <h2 id="coverage-title">对话覆盖</h2>
          <div class="coverage-value"><strong>{{ linkedCount }}</strong><span> / {{ items.length }} 条登记可分析</span></div>
          <progress :value="linkedCount" :max="items.length" aria-label="有对话的登记数"></progress>
          <dl class="coverage-counts">
            <div><dt>已关联对话</dt><dd>{{ linkedCount }} 条</dd></div>
            <div><dt>暂无关联对话</dt><dd>{{ items.length - linkedCount }} 条</dd></div>
          </dl>
        </section>
      </div>

      <div class="arch-right">
        <div v-if="!linkedConversation && (route.query.interview_date || route.query.registration)" class="archive-navigation">
          <router-link class="group-settings-link" :to="{ name: 'dashboard', query: linkedDeviceCode ? { device_code: linkedDeviceCode } : {} }">返回招聘工作台</router-link>
          <router-link class="group-settings-link" :to="{ name: 'archive' }">查看全部登记</router-link>
        </div>
        <div v-if="linkedConversation" class="archive-navigation">
          <router-link class="group-settings-link" :to="{ name: 'conversations', query: { device_code: linkedDeviceCode, customer_id: linkedCustomerId } }">返回原对话</router-link>
          <router-link class="group-settings-link" :to="{ name: 'archive' }">查看全部登记</router-link>
        </div>
        <div v-if="selected" class="arch-card archive-details">
          <div>
            <b>登记详情</b>
            <div class="arch-kv">
              <div class="k">姓名</div>
              <div class="v">{{ selected.name || '-' }}</div>
              <div class="k">电话</div>
              <div class="v">{{ selected.phone || '-' }}</div>
              <div class="k">备注</div>
              <div class="v">
                {{ selected.remark || selected.customer_nickname || '-' }}
                <el-button v-if="canEdit" link type="primary" size="small" @click="editRemark">修改</el-button>
              </div>
              <div class="k">城市</div>
              <div class="v">{{ selected.city || '-' }}</div>
              <div class="k">面试时间</div>
              <div class="v">{{ selected.interview_date }} {{ selected.interview_time }}</div>
              <div class="k">客户</div>
              <div class="v">{{ selected.customer_nickname || '-' }}</div>
              <div class="k">接待账号</div>
              <div class="v">{{ selectedDevice?.name || selectedDevice?.device_name || selected.device_code || '-' }}</div>
              <div class="k">确认</div>
              <div class="v">
                <span :class="selected.interview_confirmed ? 'tag-ok' : 'tag-wait'">
                  {{ selected.interview_confirmed ? '已确认' : '待确认' }}
                </span>
              </div>
              <div class="k">登记通知</div>
              <div class="v">
                <span class="pill" :class="`pill-${statusKey(selected.notify_status).replace(/_/g, '-')}`">
                  {{ statusText(selected.notify_status, Boolean(selected.appointment_dispatch)) }}
                </span>
                <p v-if="selected.notify_detail" class="arch-hint">{{ selected.notify_detail.replace('设备绑定群聊', '微信账号的「接待设置」') }}</p>
                <p v-if="selected.appointment_dispatch" class="arch-hint">{{ selected.appointment_dispatch.verified ? '已核验备注' : '计划备注' }}：{{ selected.appointment_dispatch.remark }}</p>
              </div>
              <template v-if="selected.appointment_dispatch?.text_status">
                <div class="k">私聊确认</div>
                <div class="v">{{ deliveryText(selected.appointment_dispatch.text_status) }}</div>
                <div class="k">定位卡</div>
                <div class="v">{{ deliveryText(selected.appointment_dispatch.location_status) }}</div>
              </template>
              <div class="k">改备注后群通知</div>
              <div class="v">
                <span class="pill" :class="`pill-${(selected.appointment_dispatch?.group_status || 'absent').replace(/_/g, '-')}`">
                  {{ groupStatusText(selected.appointment_dispatch?.group_status) }}
                </span>
              </div>
              <div class="k">报名通知群</div>
              <div class="v">
                {{ selected.group_chat?.startsWith('R:') ? '群名称待核对' : selected.group_chat || '未记录' }}
                <router-link v-if="selected.device_code" class="group-settings-link" :to="{
                  name: 'agent-devices',
                  query: { notification_group: selected.device_code, registration: selected.session_key },
                }">去设置报名通知群</router-link>
              </div>
              <div class="k">更新时间</div>
              <div class="v">{{ selected.updated_at || '-' }}</div>

            </div>

            <div class="arrival-block">
              <b class="arrival-title">到达状态</b>
              <el-select
                :model-value="selected.arrival_status || ''"
                class="arrival-select"
                :disabled="!canEdit"
                @change="(value: string) => setArrival(value)"
              >
                <el-option label="待定" value="" />
                <el-option label="正常到达" value="arrived" />
                <el-option label="爽约" value="noshow" />
              </el-select>
            </div>
          </div>

        </div>
        <div v-else class="arch-card arch-empty">{{ loading ? '加载中…' : loadError ? '暂时无法查看登记' : linkedConversation ? '未找到与该会话关联的面试登记' : '选择左侧一条登记查看详情' }}</div>

        <section v-if="canEdit && selected" class="followup-panel" aria-labelledby="followup-title">
          <div class="followup-head">
            <div>
              <h2 id="followup-title">AI 跟进分析</h2>
              <p v-if="currentFollowup?.summary" class="followup-source">来源：近期对话</p>
            </div>
            <el-button
              v-if="canEdit && selected.has_conversation"
              :loading="currentFollowup?.loading"
              @click="generateFollowup"
            >
              {{ currentFollowup?.summary ? '重新生成' : '生成摘要' }}
            </el-button>
          </div>
          <div class="followup-body" aria-live="polite" :aria-busy="currentFollowup?.loading || false">
            <template v-if="selected.has_conversation">
              <p v-if="currentFollowup?.loading" class="followup-hint">正在整理关联对话…</p>
              <p v-if="currentFollowup?.error" class="followup-error" role="alert">{{ currentFollowup.error }}</p>
              <p v-if="!currentFollowup?.summary && !currentFollowup?.loading && !currentFollowup?.error" class="followup-hint">
                点击「生成摘要」，从这条登记关联的对话整理跟进要点。
              </p>
            </template>
            <p v-else class="followup-hint">暂无可分析的对话</p>

            <dl class="followup-facts">
              <div class="followup-fact fact-intent">
                <dt><el-icon aria-hidden="true"><Aim /></el-icon>求职意向</dt>
                <dd>{{ currentFollowup?.summary?.intent || (currentFollowup?.summary ? '未明确' : '—') }}</dd>
              </div>
              <div class="followup-fact fact-discussed">
                <dt><el-icon aria-hidden="true"><ChatLineRound /></el-icon>已沟通事项</dt>
                <dd>{{ currentFollowup?.summary?.discussed || (currentFollowup?.summary ? '暂未确认' : '—') }}</dd>
              </div>
              <div class="followup-fact fact-experience">
                <dt><el-icon aria-hidden="true"><Suitcase /></el-icon>工作经历与到岗</dt>
                <dd>{{ currentFollowup?.summary?.experience || (currentFollowup?.summary ? '对话未提及' : '—') }}</dd>
              </div>
              <div class="followup-fact fact-next">
                <dt><el-icon aria-hidden="true"><Flag /></el-icon>下次确认</dt>
                <dd>{{ currentFollowup?.summary?.next_question || (currentFollowup?.summary ? '暂无建议' : '—') }}</dd>
              </div>
            </dl>
            <figure v-if="currentFollowup?.summary?.quote" class="followup-quote">
              <figcaption>候选人原话</figcaption>
              <blockquote>“{{ currentFollowup.summary.quote }}”</blockquote>
            </figure>
          </div>
        </section>
      </div>
    </div>

    <el-dialog v-model="manualVisible" title="手动登记" width="520px">
      <el-form :model="manualForm" label-position="top">
        <el-form-item label="姓名" required>
          <el-input v-model="manualForm.name" placeholder="客户姓名" maxlength="32" />
        </el-form-item>
        <el-form-item label="电话" required>
          <el-input v-model="manualForm.phone" placeholder="手机号" maxlength="20" />
        </el-form-item>
        <el-form-item label="备注（微信名称）">
          <el-input
            v-model="manualForm.remark"
            placeholder="供登记核对，如：阿三 / 龙华老李介绍"
            maxlength="64"
            show-word-limit
          />
        </el-form-item>
        <el-form-item label="面试日期">
          <el-date-picker v-model="manualForm.interview_date" type="date" value-format="YYYY-MM-DD" placeholder="选择日期" />
        </el-form-item>
        <el-form-item label="面试时间">
          <el-time-picker v-model="manualForm.interview_time" format="HH:mm" value-format="HH:mm" placeholder="选择时间" />
        </el-form-item>
        <el-form-item label="城市">
          <el-input v-model="manualForm.city" placeholder="如：广州" maxlength="32" />
        </el-form-item>
        <el-form-item label="设备">
          <el-select v-model="manualForm.device_code" clearable placeholder="选择设备（可选）" class="full">
            <el-option v-for="device in devices" :key="device.id" :label="device.device_code" :value="device.device_code" />
          </el-select>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="manualVisible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="submitManual">保存</el-button>
      </template>
    </el-dialog>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useAuthStore } from '../stores/auth'
import { useRoute } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Aim, ChatLineRound, Flag, Suitcase } from '@element-plus/icons-vue'
import http from '../api/http'
import { archiveApi, type ArchiveFollowupSummary } from '../api/agent'

interface ArchiveItem {
  session_key: string
  customer_nickname?: string
  device_code?: string
  customer_id?: string
  group_chat?: string
  name?: string
  phone?: string
  /** 用于登记核对。 */
  remark?: string
  city?: string
  recruit_status?: string
  position_id?: number
  interview_address?: string
  interview_point?: string
  interview_date?: string
  interview_time?: string
  interview_confirmed?: boolean
  arrival_status?: string
  notify_status?: string
  notify_detail?: string
  appointment_dispatch?: { remark: string; verified: boolean; group_status?: string; text_status?: string; location_status?: string }
  updated_at?: string
  has_conversation?: boolean
}

interface DeviceRow {
  id: number
  device_code: string
  name?: string
  device_name?: string
}

const route = useRoute()
const auth = useAuthStore()
const canEdit = computed(() => auth.user?.role === 'admin')
const linkedDeviceCode = computed(() => typeof route.query.device_code === 'string' ? route.query.device_code : '')
const linkedCustomerId = computed(() => typeof route.query.customer_id === 'string' ? route.query.customer_id : '')
const linkedConversation = computed(() => Boolean(linkedDeviceCode.value && linkedCustomerId.value))
const items = ref<ArchiveItem[]>([])
const linkedCount = computed(() => items.value.filter(item => item.has_conversation).length)

type InterviewState = 'confirmed' | 'pending' | 'none' | 'incomplete'

const interviewFilter = ref<'all' | InterviewState>('all')

/**
 * 已约/未约直接从登记字段推导：已确认且面试日期和时间都齐才算「已约」，
 * 不拿「报名成功」冒充「已约」。缺姓名或手机号优先归到「信息不全」。
 * 口径与后端 archive-candidates.ts 一致，只认日期+时间都齐。
 */
function interviewStateOf(item: ArchiveItem): InterviewState {
  if (!String(item.name || '').trim() || !String(item.phone || '').trim()) return 'incomplete'
  const scheduled = Boolean(String(item.interview_date || '').trim()) && Boolean(String(item.interview_time || '').trim())
  if (!scheduled) return 'none'
  return item.interview_confirmed ? 'confirmed' : 'pending'
}

const INTERVIEW_STATE_META: Record<InterviewState, { label: string; type: 'success' | 'warning' | 'info' | 'danger' }> = {
  confirmed: { label: '已约面试', type: 'success' },
  pending: { label: '待确认', type: 'warning' },
  none: { label: '未约', type: 'info' },
  incomplete: { label: '信息不全', type: 'danger' },
}

function interviewStateMeta(item: ArchiveItem) {
  return INTERVIEW_STATE_META[interviewStateOf(item)]
}

const filteredItems = computed(() =>
  interviewFilter.value === 'all'
    ? items.value
    : items.value.filter(item => interviewStateOf(item) === interviewFilter.value),
)

const devices = ref<DeviceRow[]>([])
const selected = ref<ArchiveItem | null>(null)
const selectedDevice = computed(() => devices.value.find(device => device.device_code === selected.value?.device_code))
const followups = reactive(new Map<string, { summary?: ArchiveFollowupSummary; loading?: boolean; error?: string }>())
const currentFollowup = computed(() => selected.value?.has_conversation ? followups.get(selected.value.session_key) : undefined)
const loading = ref(false)
const loadError = ref('')
const saving = ref(false)
const manualVisible = ref(false)

const manualForm = reactive({
  name: '',
  phone: '',
  remark: '',
  interview_date: '',
  interview_time: '',
  city: '',
  device_code: '',
})

const STATUS_TEXT: Record<string, string> = {
  sent: '已推送群聊',
  queued: '待设备发送',
  claimed: '设备发送中',
  failed: '推送失败',
  unknown: '发送结果待核对',
  no_group: '未绑群聊',
  group_unavailable: '未确认目标群',
  not_queued: '未发送，待人工处理',
  awaiting_confirmation: '预约待确认',
  incomplete: '信息未齐',
  pending: '待推送',
  remark_pending: '等待修改并核验备注',
  remark_verified: '备注已核验',
  notice_pending: '等待发送面试确认',
  location_pending: '确认已发，定位卡待发',
  location_failed: '确认已发，定位卡失败',
  location_unknown: '确认已发，定位卡待核对',
}

function statusKey(status?: string): string {
  const key = String(status || 'pending').replace(/-/g, '_')
  return Object.hasOwn(STATUS_TEXT, key) ? key : 'pending'
}

function statusText(status?: string, appointment = false): string {
  if (appointment && status === 'sent') return '面试确认已发'
  return STATUS_TEXT[statusKey(status)] || String(status || '待推送')
}

const DELIVERY_TEXT: Record<string, string> = {
  queued: '待发送',
  claimed: '发送中',
  succeeded: '已发送',
  failed: '发送失败',
  unknown: '发送结果待核对',
  absent: '尚未生成',
  not_configured: '未匹配到可用定位',
  waiting_text: '等待确认文字发送成功',
}

function deliveryText(status?: string): string {
  return DELIVERY_TEXT[status || 'absent'] || '发送结果待核对'
}

// 群通知与私聊通知是两条独立指令，单独展示群消息的发送状态。
const GROUP_STATUS_TEXT: Record<string, string> = {
  queued: '待发送',
  retrying: '待重发',
  sent: '已发送',
  failed: '发送失败',
  absent: '无群通知',
}

function groupStatusText(status?: string): string {
  return GROUP_STATUS_TEXT[String(status || 'absent')] || String(status || '无群通知')
}

let loadVersion = 0
async function load(): Promise<void> {
  const request = ++loadVersion
  loading.value = true
  loadError.value = ''
  try {
    const { data } = await http.get<{ items?: ArchiveItem[] }>('/api/v1/agent/archive/list')
    if (loadVersion !== request) return
    const date = typeof route.query.interview_date === 'string' ? route.query.interview_date : ''
    const code = typeof route.query.device_code === 'string' ? route.query.device_code : ''
    const position = typeof route.query.position_id === 'string' ? route.query.position_id : ''
    const start = typeof route.query.interview_time === 'string' ? route.query.interview_time : ''
    const end = typeof route.query.interview_end === 'string' ? route.query.interview_end : start
    const point = typeof route.query.interview_point === 'string' ? route.query.interview_point : ''
    const records = (data.items || []).filter(item => (!date || item.interview_date === date)
      && (!code || item.device_code === code) && (!position || String(item.position_id) === position)
      && (!start || Boolean(item.interview_time && item.interview_time >= start && item.interview_time <= end))
      && (!point || (item.interview_point || item.interview_address) === point)
      && (route.query.confirmed !== '1' || (interviewStateOf(item) === 'confirmed' && item.recruit_status !== 'disqualified')))
    items.value = linkedConversation.value
      ? records.filter(item => item.device_code === linkedDeviceCode.value && item.customer_id === linkedCustomerId.value)
      : records
    const explicitKey = route.query.registration
    const key = selected.value?.session_key ?? explicitKey
    selected.value = typeof key === 'string'
      ? items.value.find(item => item.session_key === key) ?? null
      : items.value[0] ?? null
  } catch (error: any) {
    if (request === loadVersion) loadError.value = error?.response?.status === 403 ? '当前账号无权查看面试登记' : '面试登记加载失败'
  } finally {
    if (request === loadVersion) loading.value = false
  }
}

async function loadDevices(): Promise<void> {
  try {
    const { data } = await http.get<{ items?: DeviceRow[] }>('/api/v1/agent/devices')
    devices.value = data.items || []
  } catch {
    devices.value = []
  }
}

function select(item: ArchiveItem): void {
  selected.value = item
}

async function generateFollowup(): Promise<void> {
  const record = selected.value
  if (!record?.has_conversation) return
  const key = record.session_key
  const previous = followups.get(key)
  if (previous?.loading) return
  followups.set(key, { summary: previous?.summary, loading: true })
  try {
    const { data } = await archiveApi.followupSummary(key)
    followups.set(key, { summary: data })
  } catch (error) {
    const response = (error as { response?: { data?: { detail?: string } } })?.response
    followups.set(key, { summary: previous?.summary, error: response?.data?.detail || '摘要暂未生成，请重试' })
  }
}

async function editRemark(): Promise<void> {
  if (!selected.value) return
  const key = selected.value.session_key
  try {
    const { value } = await ElMessageBox.prompt(
      '备注仅用于登记核对。',
      '修改备注（微信名称）',
      {
        inputValue: selected.value.remark || selected.value.customer_nickname || '',
        inputPlaceholder: '如：阿三 / 龙华老李介绍',
        inputValidator: (input: string) => (input || '').trim().length <= 64 || '最多 64 个字',
        confirmButtonText: '保存',
        cancelButtonText: '取消',
      },
    )
    const { data } = await archiveApi.setRemark(key, (value || '').trim())
    if (selected.value && selected.value.session_key === key) selected.value.remark = data.remark
    ElMessage.success('备注已保存')
    await load()
  } catch (error: any) {
    if (error === 'cancel' || error === 'close') return
    ElMessage.error(error?.response?.data?.detail || '备注保存失败')
  }
}

async function setArrival(value: string): Promise<void> {
  if (!selected.value) return
  const key = selected.value.session_key
  try {
    await http.put(`/api/v1/agent/archive/${encodeURIComponent(key)}/arrival`, {
      arrival_status: value,
    })
    selected.value.arrival_status = value
    ElMessage.success('到达状态已更新')
    await load()
  } catch (error: any) {
    ElMessage.error(error?.response?.data?.detail || '更新失败')
  }
}

function openManual(): void {
  Object.assign(manualForm, {
    name: '',
    phone: '',
    remark: '',
    interview_date: '',
    interview_time: '',
    city: '',
    device_code: '',
  })
  manualVisible.value = true
}

async function submitManual(): Promise<void> {
  if (!manualForm.name.trim() || !manualForm.phone.trim()) {
    ElMessage.warning('姓名和电话必填')
    return
  }
  if (!manualForm.interview_date && !manualForm.interview_time) {
    ElMessage.warning('面试日期与时间至少填一项')
    return
  }
  saving.value = true
  try {
    await archiveApi.manual({ ...manualForm })
    ElMessage.success('登记已保存')
    manualVisible.value = false
    await load()
  } catch (error: any) {
    ElMessage.error(error?.response?.data?.detail || '保存失败')
  } finally {
    saving.value = false
  }
}

watch(() => route.fullPath, () => {
  if (route.name !== 'archive') return
  selected.value = null
  void load()
})
onMounted(async () => {
  await Promise.all([load(), loadDevices()])
})
</script>

<style scoped>
.archive-page {
  min-height: calc(100vh - 130px);
}

.arch-grid {
  display: grid;
  grid-template-columns: 300px minmax(0, 1fr);
  gap: 14px;
  min-height: inherit;
}

.arch-left {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.arch-card {
  background: #fff;
  border: 1px solid var(--bd-border, #e8ecf3);
  border-radius: 14px;
  padding: 14px 16px;
}

.arch-card b {
  font-size: 13px;
  color: var(--bd-text-primary);
}

.arch-right {
  container-type: inline-size;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.conversation-coverage {
  flex: 1;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 12px;
  background: linear-gradient(155deg, #fff 30%, #eef4ff);
}

.conversation-coverage h2 {
  margin: 0;
  font-size: 14px;
}

.coverage-value {
  color: #435475;
  font-size: 13px;
}

.coverage-value strong {
  color: #244b9e;
  font-size: 34px;
  font-variant-numeric: tabular-nums;
}

.conversation-coverage progress {
  width: 100%;
  height: 9px;
  accent-color: #315cc3;
}

.coverage-counts {
  display: grid;
  gap: 8px;
  margin: 0;
  color: #435475;
  font-size: 13px;
}

.coverage-counts > div {
  display: flex;
  justify-content: space-between;
  gap: 10px;
}

.coverage-counts dd {
  margin: 0;
  color: #17284d;
  font-weight: 600;
}

.followup-panel {
  flex: 1;
  display: flex;
  flex-direction: column;
  padding: clamp(16px, 2.6cqw, 28px);
  border: 1px solid #c9d7f2;
  border-radius: 18px;
  background: radial-gradient(ellipse at 96% 0%, #dce9ff, transparent 55%), linear-gradient(145deg, #f2f5ff, #fcfdff 58%, #eef6ff);
  color: #17284d;
  overflow-wrap: anywhere;
}

.followup-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  column-gap: 12px;
  row-gap: 8px;
}

.followup-head h2 {
  margin: 0;
  font-size: clamp(19px, 3cqw, 27px);
  font-weight: 700;
}

.followup-source {
  margin: 5px 0 0;
  color: #465879;
  font-size: 13px;
}

.followup-head :deep(.el-button) {
  flex-shrink: 0;
}

.followup-body {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 14px;
  margin-top: 16px;
}

.followup-facts {
  flex: 1;
  display: grid;
  gap: 12px;
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
}

.followup-fact {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  padding: 14px 16px;
  border: 1px solid #dce5f5;
  border-radius: 12px;
  background: #ffffffde;
}

.followup-fact dt {
  display: flex;
  align-items: center;
  gap: 9px;
  font-weight: 700;
}

.followup-fact .el-icon {
  width: 28px;
  height: 28px;
  flex-shrink: 0;
  border-radius: 8px;
  background: var(--fact-tint);
  color: var(--fact-ink);
  font-size: 16px;
}

.fact-intent { --fact-tint: #e5edff; --fact-ink: #284c9c; }
.fact-discussed { --fact-tint: #e3f4f3; --fact-ink: #185e63; }
.fact-experience { --fact-tint: #ede8fb; --fact-ink: #573d97; }
.fact-next {
  --fact-tint: #fbeedb;
  --fact-ink: #815213;
  background: #fffaf2;
  border-color: #efdfc4;
}

.followup-facts dd,
.followup-quote blockquote {
  margin: 0;
}

.followup-quote {
  margin: 0;
  padding: 10px 14px;
  border-inline-start: 3px solid #6585cb;
  border-radius: 0 8px 8px 0;
  background: #e8effd;
  font-size: 13px;
  line-height: 1.65;
}

.followup-quote figcaption {
  color: #465879;
  font-size: 12px;
}

.followup-hint,
.followup-error {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
}

.followup-hint {
  color: #465879;
}

.followup-error {
  color: var(--el-color-danger-dark-2);
}

@container (min-width: 570px) {
  .followup-facts {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

.card-head :deep(.el-button.is-link) {
  padding: 0 !important;
  height: auto;
  background: transparent !important;
  border-color: transparent !important;
  font-size: 12.5px;
}

.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.arch-filter {
  margin-top: 8px;
}

.arch-filter-select {
  width: 100%;
}

.arch-list {
  margin-top: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 52vh;
  overflow: auto;
}

.arch-item {
  border: 1px solid var(--bd-border, #e8ecf3);
  border-radius: 10px;
  padding: 8px 10px;
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s;
}

.arch-item:hover {
  border-color: var(--bd-primary, #0b57d0);
}

.arch-item.is-active {
  border-color: var(--bd-primary, #0b57d0);
  background: rgba(11, 87, 208, 0.06);
}

.item-name {
  font-size: 13px;
  color: var(--bd-text-primary);
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.item-state {
  flex-shrink: 0;
}

.item-time {
  font-size: 12px;
  color: var(--bd-text-secondary, #5f6b7a);
}

.item-meta {
  margin-top: 4px;
  font-size: 11.5px;
  color: var(--bd-text-tertiary, #8a94a6);
}

.arch-hint {
  margin: 8px 0 10px;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--bd-text-tertiary, #8a94a6);
}

.group-settings-link {
  display: block;
  width: fit-content;
  margin-top: 3px;
  color: var(--el-color-primary);
  text-decoration: underline;
}

.archive-navigation {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 16px;
  font-size: 13px;
}

.arch-empty {
  padding: 20px 4px;
  text-align: center;
  font-size: 12.5px;
  line-height: 1.8;
  color: var(--bd-text-tertiary, #8a94a6);
}

.arch-kv {
  margin-top: 12px;
  display: grid;
  grid-template-columns: 84px minmax(0, 1fr);
  row-gap: 9px;
  column-gap: 10px;
  font-size: 12.5px;
}

@container (min-width: 660px) {
  .arch-kv {
    grid-template-columns: repeat(2, 84px minmax(0, 1fr));
  }
}

.arch-kv .k {
  color: var(--bd-text-tertiary, #8a94a6);
}

.arch-kv .v {
  color: var(--bd-text-primary);
  word-break: break-word;
}

.pill {
  display: inline-block;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 11.5px;
  background: #f2f4f8;
  color: #5f6b7a;
}

.pill-sent {
  background: #e8f8ee;
  color: #12a150;
}

.pill-queued,
.pill-pending,
.pill-retrying {
  background: #fff5e6;
  color: #b26a00;
}

.pill-failed {
  background: #fdecec;
  color: #d93026;
}

.pill-incomplete,
.pill-no-group,
.pill-absent {
  background: #f2f4f8;
  color: #6b7280;
}

.tag-ok {
  color: #12a150;
}

.tag-wait {
  color: #b26a00;
}

.arrival-block {
  margin-top: 16px;
  display: flex;
  align-items: center;
  gap: 12px;
}

.arrival-title {
  font-size: 12.5px;
}

.arrival-select {
  width: 180px;
}

.full {
  width: 100%;
}

@media (max-width: 1100px) {
  .arch-grid {
    grid-template-columns: minmax(0, 1fr);
    min-height: 0;
  }
}
</style>
