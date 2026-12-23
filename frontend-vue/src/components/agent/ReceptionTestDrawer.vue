<template>
  <el-drawer v-model="visible" title="接待测试" size="min(100%, 460px)" append-to-body>
    <div class="test-panel">
      <label for="test-position">测试岗位</label>
      <el-select id="test-position" v-model="testPosition" placeholder="请选择招聘岗位"
        filterable :loading="positionsLoading" :disabled="busy || accountsLoading">
        <el-option v-for="position in positions" :key="position.id" :value="position.id"
          :label="[position.city_name, position.position_name].filter(Boolean).join(' · ')" />
      </el-select>

      <div class="hint">仅生成模拟回答，不发给客户。</div>
      <div v-if="!enterprise" id="reception-test-line-label" class="line-label">测试线路</div>
      <el-radio-group v-if="!enterprise" v-model="engine" aria-labelledby="reception-test-line-label" :disabled="waitingForAccount">
        <el-radio-button label="系统 Agent" value="agent" />
        <el-radio-button label="Dify 工作流" value="dify" />
      </el-radio-group>
      <div v-if="waitingForAccount" class="hint" role="status">正在核对微信账号的回复来源…</div>
      <div v-else-if="!engine" class="hint">请选择要测试的线路。</div>
      <PositionQa v-else-if="visible && engine === 'agent'" :key="testPosition || 0"
        v-model:question="question" :position-id="testPosition || 0" />
      <template v-else-if="engine === 'dify'">
          <form class="test-form" @submit.prevent="preview(true)">
            <el-select v-if="locationPoints.length" aria-label="选择要测试定位的面试点" :model-value="testPoint" :disabled="!!busy"
              placeholder="选择面试点，填入定位测试问题" @change="useLocationPoint">
              <el-option v-for="point in locationPoints" :key="point.name" :value="point.name" :label="point.name" />
            </el-select>
            <label for="dify-question">求职者问题</label>
            <el-input id="dify-question" v-model="question" type="textarea" :rows="3" maxlength="2000"
              placeholder="例如，推荐岗位、查看面试安排。报名试填请使用虚构姓名和手机号。" />
            <div class="actions">
              <el-button type="primary" native-type="submit" :disabled="!canPreview" :loading="busy === 'answer'">生成模拟回答</el-button>
              <el-button :disabled="!canPreview" :loading="busy === 'evidence'" @click="preview(false)">查看回答依据</el-button>
              <el-button link :disabled="!!busy" @click="resetTest">新建测试会话</el-button>
            </div>
          </form>
          <el-alert v-if="testError" :title="testError" type="error" :closable="false" show-icon />
          <p v-if="testNotice" class="hint" role="status">{{ testNotice }}</p>
          <el-alert v-if="locationNotice" title="企微收藏预览" :description="locationNotice" type="info" :closable="false" show-icon />
          <div v-if="turns.length" class="test-results" aria-live="polite">
            <div v-for="(turn, index) in turns" :key="index">
              <p><strong>求职者</strong> {{ turn.question }}</p>
              <p v-if="turn.faq" class="hint">采用问答 #{{ turn.faq.id }} · {{ turn.faq.question }}</p>
              <div class="reply">
                <strong>Dify 工作流 · 模拟回答</strong>
                <ReplyMessagesPreview :messages="turn.messages" />
                <p v-if="turn.location">随后发送企微位置卡 · {{ turn.location.name }} · {{ turn.location.address }}</p>
              </div>
            </div>
          </div>
          <details v-if="evidence !== null" class="evidence" open>
            <summary>Dify 输入预览</summary>
            <p class="hint">{{ evidenceSummary }}</p>
            <pre>{{ evidence }}</pre>
          </details>
      </template>

      <p v-if="confirmedEngine && engine && confirmedEngine !== engine" class="hint" role="status">
        当前是对比测试，此微信账号的回复来源仍为{{ confirmedEngine === 'agent' ? '系统 Agent' : 'Dify 工作流' }}。
      </p>

      <details v-if="!enterprise" :open="!!initialDevice" class="account-settings">
        <summary>账号回复来源</summary>
        <el-select v-model="deviceCode" aria-label="选择微信账号" placeholder="选择微信账号"
          filterable clearable :loading="accountsLoading">
          <el-option v-for="device in devices" :key="device.id" :value="device.device_code"
            :label="(device.name || device.device_code) + ' · ' + device.device_code" />
        </el-select>
        <el-alert v-if="accountError" :title="accountError" type="error" :closable="false" show-icon />
        <p v-if="confirmedEngine" class="hint">
          已确认来源 {{ confirmedEngine === 'dify' ? 'Dify 工作流' : '系统 Agent' }}。
        </p>
        <router-link to="/agent-devices">前往微信账号列表</router-link>
      </details>
    </div>
  </el-drawer>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import PositionQa from './PositionQa.vue'
import ReplyMessagesPreview, { type ReplyPreviewMessage } from './ReplyMessagesPreview.vue'
import { describeFavoriteLocation, locationPointOptions } from './favorite-location-preview'
import { agentApi, devicesApi, type AgentDeviceItem } from '../../api/agent'
import type { ServicePosition } from '../../api/types'

import { useAuthStore } from '../../stores/auth'
const enterprise = !!useAuthStore().user?.enterprise
type Engine = 'agent' | 'dify'
const visible = defineModel<boolean>({ required: true })
const props = defineProps<{
  positionId: number
  positions: ServicePosition[]
  positionsLoading: boolean
  initialEngine?: Engine
  initialDevice: string
}>()

const engine = ref<Engine | undefined>(enterprise ? 'agent' : props.initialDevice ? undefined : props.initialEngine)
const testPosition = ref<number | undefined>(props.initialDevice ? undefined : props.positionId || undefined)
const question = ref('')
const testPoint = ref<string>()
const locationPoints = computed(() => locationPointOptions(props.positions.find(position => position.id === testPosition.value)?.interview_points).filter(point => !point.disabled))
const turns = ref<Array<{ question: string; messages: ReplyPreviewMessage[]; faq?: { id: number; question: string }; location?: { name: string; address: string } }>>([])
const evidence = ref<string | null>(null)
const evidenceSummary = ref('')
const testError = ref('')
const testNotice = ref('')
const locationNotice = ref('')
const busy = ref<'answer' | 'evidence'>()
const canPreview = computed(() => engine.value === 'dify' && !!testPosition.value && !!question.value.trim() && !busy.value && !props.positionsLoading)
let previewRequest: AbortController | undefined
let session = newTestSession()

function newTestSession(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return 'dify-preview:' + Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

function resetTest(): void {
  previewRequest?.abort()
  previewRequest = undefined
  busy.value = undefined
  session = newTestSession()
  turns.value = []
  evidence.value = null
  evidenceSummary.value = ''
  testError.value = ''
  testNotice.value = ''
  locationNotice.value = ''
  testPoint.value = undefined
}

function useLocationPoint(name: string): void {
  testPoint.value = name
  question.value = `发一下${name}的定位`
}

function errorText(error: unknown, fallback: string): string {
  const detail = (error as {response?: {data?: {detail?: unknown}}})?.response?.data?.detail
  if (typeof detail === 'string') return detail
  return error instanceof Error ? error.message : fallback
}

async function preview(generate: boolean): Promise<void> {
  const position = testPosition.value
  const text = question.value.trim()
  if (!position || !canPreview.value) return
  const controller = new AbortController()
  previewRequest = controller
  const current = () => previewRequest === controller
  busy.value = generate ? 'answer' : 'evidence'
  evidence.value = null
  testError.value = ''
  testNotice.value = ''
  locationNotice.value = ''
  try {
    const { data } = await agentApi.difyPreview({ position_id: position, text, session_key: session, dry: true }, controller.signal)
    if (!current()) return
    if (!data.ok || !data.inputs) throw new Error(data.error || '读取 Dify 岗位资料失败')
    locationNotice.value = describeFavoriteLocation(data.favorite_location_preview)
    const input = JSON.parse(data.inputs.position_data)
    const wageSource = input.sources?.fields?.wage_text
    const wage = wageSource === 'city' ? '城市资料' : (wageSource === 'position' || wageSource === 'position_fallback') ? '岗位资料' : '未提供'
    const knowledge = Array.isArray(input.knowledge) ? input.knowledge.length : 0
    const omitted = Number(input.retrieval?.omitted) || 0
    evidenceSummary.value = [input.job_title ? `岗位 ${input.job_title}` : '', `城市 ${input.city || '未提供'}`, `工资来源 ${wage}`, `${knowledge} 条适用问答`,
      omitted ? `${omitted} 条资料未纳入本次输入` : ''].filter(Boolean).join(' · ')
    evidence.value = JSON.stringify(input, null, 2)
    if (!generate) return
    const { data: answer } = await agentApi.difyPreview({ position_id: position, text, session_key: session }, controller.signal)
    if (!current()) return
    if (!answer.ok || !answer.reply) throw new Error(answer.error || 'Dify 生成失败')
    if (answer.location_card) locationNotice.value = ''
    turns.value.push({ question: text, faq: answer.reply.faq, messages: answer.reply.messages, location: answer.location_card })
    const duration = answer.latency_ms == null ? '' : `，耗时 ${(answer.latency_ms / 1000).toFixed(1)} 秒`
    testNotice.value = `模拟回复已生成${duration}。本次为网页预览。`
  } catch (error) {
    if (current()) testError.value = errorText(error, 'Dify 模拟失败')
  } finally {
    if (current()) {
      previewRequest = undefined
      busy.value = undefined
    }
  }
}

const devices = ref<AgentDeviceItem[]>([])
const deviceCode = ref<string | undefined>()
const accountError = ref('')
const accountsLoading = ref(false)
const selectedDevice = computed(() => devices.value.find(device => device.device_code === deviceCode.value))
const confirmedEngine = computed(() => {
  const provider = selectedDevice.value?.reply_provider
  return provider === 'agent' || provider === 'dify' ? provider : undefined
})
const waitingForAccount = computed(() => Boolean(props.initialDevice && accountsLoading.value))

async function loadAccounts(): Promise<void> {
  accountsLoading.value = true
  accountError.value = ''
  try {
    const { data } = await devicesApi.list({ page: 1, page_size: 1000 })
    devices.value = data.items
    if (!props.initialDevice) return
    const device = data.items.find(item => item.device_code === props.initialDevice)
    if (!device) {
      accountError.value = '指定账号不存在或无权访问，请重新选择。'
      return
    }
    deviceCode.value = device.device_code
    engine.value = confirmedEngine.value
    if (!engine.value) accountError.value = '此账号的回复来源尚未确认，请选择要测试的线路。'
  } catch (error) {
    accountError.value = errorText(error, '读取微信账号失败')
  } finally {
    accountsLoading.value = false
  }
}

let initialPositionResolved = false
watch([selectedDevice, () => props.positions, () => props.positionsLoading, accountsLoading], ([device, positions, loading, loadingAccounts]) => {
  if (!props.initialDevice || device?.device_code !== props.initialDevice || initialPositionResolved || loading || loadingAccounts || !positions.length) return
  initialPositionResolved = true
  const boundPosition = positions.find(position => position.id === Number(device.position_id))
  if (boundPosition) testPosition.value = boundPosition.id
}, { immediate: true })

watch(() => props.positionId, id => {
  if (!props.initialDevice) testPosition.value = id || undefined
})
watch([testPosition, engine], resetTest)
watch(visible, open => {
  if (open && !accountsLoading.value) {
    if (props.initialDevice) {
      deviceCode.value = undefined
      engine.value = undefined
      testPosition.value = undefined
      initialPositionResolved = false
    }
    void loadAccounts()
  }
  if (!open) resetTest()
}, { immediate: true })
onBeforeUnmount(() => previewRequest?.abort())
</script>

<style scoped>
.test-panel,.test-form { display: grid; gap: 10px; }
.line-label { font-weight: 600; }
.hint { color: var(--el-text-color-secondary); font-size: 13px; line-height: 1.6; }
.actions { display: flex; flex-wrap: wrap; gap: 6px; }
.actions .el-button { margin-left: 0; }
.test-results { display: grid; gap: 8px; margin: 10px 0; overflow-wrap: anywhere; }
.reply,pre { padding: 10px; border-radius: 6px; background: var(--el-fill-color-light); white-space: pre-wrap; overflow-wrap: anywhere; }
.evidence,.account-settings { border-top: 1px solid var(--el-border-color-light); padding-top: 12px; margin-top: 12px; }
.account-settings > :not(summary) { display: block; margin-top: 10px; }
.account-settings .el-select { width: 100%; }
summary { cursor: pointer; font-weight: 600; }
</style>
