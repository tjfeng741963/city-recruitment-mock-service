<template>
  <section v-loading="busy === 'load'" aria-labelledby="agent-model-heading" class="model-panel">
    <div class="model-header">
      <h3 id="agent-model-heading">系统 Agent 大模型</h3>
      <el-button :disabled="!secure || !!busy || !settings" @click="editPriority">调整优先级</el-button>
    </div>
    <p class="model-hint">按下方顺序调用，跳过未配置的渠道。遇到 502 等临时故障最多重试 2 次，余额不足或密钥失效时直接切换。</p>
    <div class="channels" role="group" aria-label="模型渠道">
      <button v-for="(item, index) in orderedChannels" :key="item.slot" type="button"
        :aria-pressed="slot === item.slot" :disabled="!!busy" @click="selectChannel(item.slot)">
        <span>{{ index + 1 }} · {{ names[item.slot] }}</span>
        <small :title="item.model">{{ item.key_configured ? item.model : '未配置' }}</small>
      </button>
    </div>
    <AgentTokenUsagePanel ref="usagePanel" :names="names" />
    <el-dialog v-if="settings" v-model="priorityOpen" title="调整优先级" width="min(460px, 92vw)"
      :close-on-click-modal="false" :close-on-press-escape="!busy" :show-close="!busy" append-to-body>
      <p class="model-hint">保存后，新的模型请求从上到下尝试，跳过未配置的渠道。</p>
      <ol class="priority-list">
        <li v-for="(id, index) in priorityDraft" :key="id">
          <strong>{{ index + 1 }} · {{ names[id] }}</strong>
          <div class="priority-info">
            <span>{{ settings.channels[id].key_configured ? settings.channels[id].model : '未配置' }}</span>
            <small v-if="settings.channels[id].key_configured">{{ settings.channels[id].base_url }}</small>
          </div>
          <el-button-group>
            <el-button :icon="ArrowUp" :disabled="!!busy || index === 0" :aria-label="'上移' + names[id]"
              title="上移" @click="movePriority(index, -1)" />
            <el-button :icon="ArrowDown" :disabled="!!busy || index === priorityDraft.length - 1"
              :aria-label="'下移' + names[id]" title="下移" @click="movePriority(index, 1)" />
          </el-button-group>
        </li>
      </ol>
      <template #footer>
        <el-button :disabled="!!busy" @click="priorityOpen = false">取消</el-button>
        <el-button type="primary" :loading="busy === 'priority'" :disabled="!!busy || !priorityChanged"
          @click="savePriority">保存顺序</el-button>
      </template>
    </el-dialog>
    <p v-if="active?.key_configured" class="model-hint">
      {{ names[slot] }} · {{ active.source === 'settings' ? '网页配置' : '服务器配置' }} · 已配置 Key · {{ modeName(active) }}
    </p>
    <el-alert v-if="!secure" type="warning" :closable="false" show-icon
      title="请通过 HTTPS 打开设置，再填写 API Key。">
      <el-link v-if="settings?.settings_https_url" :href="settings.settings_https_url" type="primary">
        打开 HTTPS 设置
      </el-link>
    </el-alert>
    <el-form label-width="110px" label-position="left" :disabled="!secure || !!busy || !active" class="model-form">
      <el-form-item label="模型 API URL" for="agent-model-url">
        <el-input id="agent-model-url" v-model="baseUrl" placeholder="https://api.example.com/v1" maxlength="512"
          @change="normalizeBaseUrl" />
      </el-form-item>
      <el-form-item label="API Key" for="agent-model-key">
        <el-input id="agent-model-key" v-model="apiKey" type="password" autocomplete="new-password"
          :placeholder="reuseKey ? '留空使用当前 Key' : '输入供应商的 API Key'" maxlength="2048" />
      </el-form-item>
      <el-form-item label="接口协议" for="agent-model-protocol">
        <el-select id="agent-model-protocol" v-model="protocol">
          <el-option v-for="(label, value) in protocolNames" :key="value" :label="label" :value="value" />
        </el-select>
      </el-form-item>
      <el-form-item label="模型" for="agent-model-id">
        <div class="model-inline">
          <el-select v-if="models.length && !manual" id="agent-model-id" v-model="model" filterable
            placeholder="输入关键词搜索并选择型号">
            <el-option v-for="id in models" :key="id" :label="id" :value="id" />
          </el-select>
          <el-input v-else id="agent-model-id" v-model="model" placeholder="探测后选择，或手填对话模型 ID" maxlength="200" />
          <el-button :disabled="!canConnect" :loading="busy === 'discover'" @click="discover">探测模型</el-button>
        </div>
        <el-button v-if="models.length" link type="primary" @click="manual = !manual">
          {{ manual ? '从列表选择' : '手动填写' }}
        </el-button>
        <span v-if="models.length" class="catalog-note">探测到 {{ models.length }} 个候选型号，选定后请测试。</span>
      </el-form-item>
      <p class="model-hint">探测协议会自动选择通过模拟面试的配置。Responses 支持普通和流式回复。</p>
      <div class="model-actions">
        <el-button :disabled="!canConnect || !model.trim()" :loading="busy === 'probe'" @click="test('probe')">探测协议</el-button>
        <el-button :disabled="!canConnect || !model.trim()" :loading="busy === 'test'" @click="test('test')">测试模型</el-button>
        <el-button type="primary" :disabled="!testResult" :loading="busy === 'save'" @click="save">保存并启用</el-button>
        <el-button v-if="slot !== 0 && active?.key_configured" type="danger" link
          :loading="busy === 'remove'" @click="removeBackup">移除备用渠道</el-button>
      </div>
    </el-form>
    <el-alert v-if="notice" class="model-notice" :title="notice.text" :type="notice.type" :closable="false" show-icon />
    <ul v-if="attempts.length" class="probe-results" aria-label="协议探测结果" aria-live="polite">
      <li v-for="item in attempts" :key="[item.base_url, item.protocol, item.stream].join('|')">
        <span>{{ modeName(item) }} · {{ routePath(item.base_url) }}</span>
        <div>
          <span :class="item.code === 'ok' ? 'responded' : 'failed'">{{ item.code === 'ok' ? '通过' : item.detail }}</span>
          <small v-if="item.trace_id">追踪编号 {{ item.trace_id }}</small>
        </div>
      </li>
    </ul>
    <div v-if="testResult" class="test-result" role="status">
      <strong>{{ names[slot] }} · 模拟招聘测试通过</strong>
      <span>{{ testResult.latency_ms }} 毫秒</span>
      <dl>
        <dt>通过地址</dt><dd>{{ testResult.base_url }}</dd>
        <dt>通过协议</dt><dd>{{ modeName(testResult) }}</dd>
        <dt>请求型号</dt><dd>{{ testResult.requested_model }}</dd>
        <dt>返回型号</dt><dd>{{ testResult.returned_model || '供应商未提供' }}</dd>
        <dt>模拟来信</dt><dd>{{ testResult.question }}</dd>
        <dt>模型回复</dt><dd>{{ testResult.reply }}</dd>
      </dl>
      <span>测试仅在此预览。要启用当前配置，请在 5 分钟内保存。</span>
    </div>
    <div v-if="settings" class="last-call">
      <strong>最近一次客户端模型调用</strong>
      <template v-if="lastCall">
        <time :datetime="lastCall.at">{{ new Date(lastCall.at).toLocaleString('zh-CN', { hour12: false }) }}</time>
        <div class="call-route">
          <template v-for="(attempt, index) in lastCall.attempts" :key="attempt.slot">
            <span v-if="index" aria-hidden="true">→</span>
            <span :class="attempt.code === 'ok' ? 'responded' : 'failed'">
              {{ names[attempt.slot] }}{{ attempt.revision !== settings.channels[attempt.slot]?.revision ? '（旧配置）' : '' }}
              {{ attempt.count }} 次 · {{ attempt.http_status ? 'HTTP ' + attempt.http_status : outcomes[attempt.code] || '调用失败' }}
            </span>
          </template>
        </div>
        <span>{{ generation }} · {{ delivery[lastCall.delivery_status] || '暂无客户端回执' }}</span>
      </template>
      <span v-else>暂无调用记录</span>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { ArrowDown, ArrowUp } from '@element-plus/icons-vue'
import AgentTokenUsagePanel from './AgentTokenUsagePanel.vue'
import {
  apiErrorMessage, settingsApi, type AgentModelSettings, type AgentModelTest, type ModelSlot,
  type ProtocolAttempt, type ProtocolChoice,
} from '../../api/system'

const secure = window.location.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname)
const names = ['主渠道', '备用 1', '备用 2']
const usagePanel = ref<InstanceType<typeof AgentTokenUsagePanel>>()
const slot = ref<ModelSlot>(0)
const settings = ref<AgentModelSettings>()
const orderedChannels = computed(() => {
  const current = settings.value
  return current ? current.priority.map(id => current.channels[id]) : []
})
const priorityOpen = ref(false)
const priorityDraft = ref<ModelSlot[]>([])
const priorityChanged = computed(() => priorityDraft.value.some((id, index) => id !== settings.value?.priority[index]))
const active = computed(() => settings.value?.channels[slot.value])
const lastCall = computed(() => settings.value?.last_call)
const outcomes: Record<string, string> = {
  ok: '已响应', provider_timeout: '超时', provider_unavailable: '连接失败', settings_secret: 'Key 读取失败',
  provider_response: '响应异常', provider_reasoning: '未获得独立正文', empty_completion: '空响应',
}
const delivery: Record<string, string> = {
  sent: '客户端已上报发送', failed: '客户端发送失败', skipped: '客户端已跳过', unknown: '客户端发送结果未知',
}
const generation = computed(() => {
  const call = lastCall.value
  if (!call || call.status !== 'succeeded') return '回复生成失败'
  if (!call.message_count) return '本轮无回复内容'
  return call.attempts.some(item => item.code === 'ok') ? '已生成回复' : '已按岗位配置生成回复'
})
const baseUrl = ref('')
const apiKey = ref('')
const protocolNames: Record<ProtocolChoice, string> = {
  auto: '自动识别', chat: 'Chat Completions', messages: 'Claude Messages', responses: 'Responses',
}
const protocol = ref<ProtocolChoice>('auto')
function modeName(item: { protocol: ProtocolChoice; stream: boolean }) {
  return protocolNames[item.protocol] + (item.protocol === 'responses' ? (item.stream ? ' 流式' : ' 普通') : '')
}
function routePath(url: string) {
  return url ? new URL(url).pathname : '/'
}
const attempts = ref<ProtocolAttempt[]>([])
const model = ref('')
const models = ref<string[]>([])
const manual = ref(false)
const testResult = ref<AgentModelTest>()
let proofTimer: number | undefined
const busy = ref<'load' | 'discover' | 'probe' | 'test' | 'save' | 'remove' | 'priority'>()
const notice = ref<{ text: string; type: 'success' | 'error' | 'info' }>()
const reuseKey = computed(() => !!active.value?.key_configured &&
  baseUrl.value.trim().replace(/\/+$/, '') === active.value.base_url.replace(/\/+$/, ''))
const canConnect = computed(() => secure && !!baseUrl.value.trim() && (!!apiKey.value.trim() || reuseKey.value))

watch([baseUrl, apiKey], () => {
  models.value = []
  manual.value = false
}, { flush: 'sync' })
watch([baseUrl, apiKey, model, protocol], () => {
  attempts.value = []
  testResult.value = undefined
  notice.value = undefined
}, { flush: 'sync' })

function populate(data: AgentModelSettings, selected = slot.value) {
  settings.value = data
  slot.value = selected
  baseUrl.value = data.channels[selected].base_url
  apiKey.value = ''
  protocol.value = data.channels[selected].key_configured ? data.channels[selected].protocol : 'auto'
  attempts.value = []
  model.value = data.channels[selected].model
  models.value = []
  manual.value = false
  testResult.value = undefined
  notice.value = undefined
}

async function selectChannel(next: ModelSlot) {
  if (busy.value || next === slot.value || !settings.value || !active.value) return
  if (apiKey.value || baseUrl.value !== active.value.base_url || model.value !== active.value.model ||
      protocol.value !== (active.value.key_configured ? active.value.protocol : 'auto')) {
    try {
      await ElMessageBox.confirm('切换渠道会清空当前未保存的修改。', '切换渠道', {
        confirmButtonText: '放弃修改并切换', cancelButtonText: '继续编辑',
      })
    } catch { return }
  }
  populate(settings.value, next)
}

async function run(action: NonNullable<typeof busy.value>, work: () => Promise<void>, fallback: string) {
  if (busy.value) return
  busy.value = action
  notice.value = undefined
  try { await work() }
  catch (error) {
    const prefix = action === 'test' || action === 'probe' ? `${names[slot.value]} · ${model.value.trim()} 测试失败。` : ''
    const trace = (error as { response?: { data?: { trace_id?: string } } })?.response?.data?.trace_id
    notice.value = { type: 'error', text: prefix + apiErrorMessage(error, fallback) + (trace ? ' · 追踪编号 ' + trace : '') }
  } finally {
    busy.value = undefined
    if (action !== 'discover') void usagePanel.value?.load()
  }
}

function load() {
  return run('load', async () => {
    const { data } = await settingsApi.agentModel()
    populate(data, data.priority.find(id => data.channels[id].key_configured) ?? 0)
  }, '模型配置加载失败')
}

function editPriority() {
  if (!settings.value || busy.value) return
  priorityDraft.value = [...settings.value.priority]
  priorityOpen.value = true
}

function movePriority(index: number, direction: -1 | 1) {
  const order = priorityDraft.value
  const [moved] = order.splice(index, 1)
  order.splice(index + direction, 0, moved)
}

async function savePriority() {
  const current = settings.value
  if (!current || busy.value || !priorityChanged.value) return
  busy.value = 'priority'
  try {
    const { data } = await settingsApi.saveAgentModelPriority(priorityDraft.value, current.priority_revision)
    current.priority = data.priority
    current.priority_revision = data.priority_revision
    void usagePanel.value?.load()
    priorityOpen.value = false
    ElMessage.success('调用顺序已保存')
  } catch (error) {
    ElMessage.error(apiErrorMessage(error, '保存顺序失败'))
  } finally {
    busy.value = undefined
  }
}

function normalizeBaseUrl() {
  if (reuseKey.value) return
  const url = baseUrl.value.trim().replace(/\/+$/, '')
  baseUrl.value = url.replace(/(^https:\/\/[^/?#]+|\/v1)\/(chat\/completions|messages|responses|models)$/i, '$1')
}

function credentials() {
  return { slot: slot.value, base_url: baseUrl.value.trim(), api_key: apiKey.value.trim() || undefined, protocol: protocol.value }
}

function draft() {
  return { ...credentials(), model: model.value.trim(), revision: active.value!.revision }
}

function discover() {
  return run('discover', async () => {
    testResult.value = undefined
    attempts.value = []
    models.value = []
    manual.value = false
    const { data } = await settingsApi.discoverAgentModels(credentials())
    if (data.base_url) baseUrl.value = data.base_url
    models.value = data.models
    if (!data.models.length) {
      notice.value = { type: 'info', text: '没有找到候选型号，可以手动填写模型 ID 后测试。' }
    } else if (model.value.trim() && !data.models.includes(model.value.trim())) {
      manual.value = true
      notice.value = { type: 'info', text: '目录中没有当前型号。可直接测试，或从列表选择其他型号。' }
    }
  }, '探测模型失败')
}

function test(action: 'probe' | 'test') {
  return run(action, async () => {
    attempts.value = []
    testResult.value = undefined
    const selected = action === 'probe' ? 'auto' : protocol.value
    const stream = selected === 'responses' && reuseKey.value && !apiKey.value.trim() &&
      active.value?.protocol === selected && active.value.model === model.value.trim() ? active.value.stream : undefined
    const { data } = await settingsApi.testAgentModel({ ...draft(), protocol: selected, stream }).catch(error => {
      attempts.value = error.response?.data?.attempts ?? []
      throw error
    })
    baseUrl.value = data.base_url
    protocol.value = data.protocol
    attempts.value = selected === 'auto' || data.attempts.length > 1 ? data.attempts : []
    testResult.value = data
    window.clearTimeout(proofTimer)
    proofTimer = window.setTimeout(() => {
      if (testResult.value?.test_id !== data.test_id) return
      testResult.value = undefined
      notice.value = { type: 'info', text: '测试结果已过期，请重新测试。' }
    }, 300000)
  }, action === 'probe' ? '协议探测失败' : '模型测试失败')
}

function save() {
  const result = testResult.value
  if (!result) return
  return run('save', async () => {
    const { data } = await settingsApi.saveAgentModel({ ...draft(), stream: result.stream, test_id: result.test_id })
    populate(data)
    notice.value = { type: 'success', text: `${names[slot.value]} 已保存并启用。` }
  }, '模型保存失败')
}

async function removeBackup() {
  if (!active.value || !slot.value || busy.value) return
  const { slot: selected, revision } = active.value
  try {
    await ElMessageBox.confirm(`移除后将清除${names[selected]} 的地址、Key 和模型，后续调用会跳过该渠道。`, '移除备用渠道', {
      confirmButtonText: '移除', cancelButtonText: '取消', type: 'warning',
    })
  } catch { return }
  return run('remove', async () => {
    populate((await settingsApi.removeAgentBackup(selected, revision)).data)
    notice.value = { type: 'success', text: `${names[selected]} 已移除。` }
  }, '移除备用渠道失败')
}

defineExpose({ load })
onMounted(load)
onUnmounted(() => window.clearTimeout(proofTimer))
</script>

<style scoped>
h3 { margin: 0; font-size: 15px; font-weight: 600; }
.model-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 10px; }
.priority-list { list-style: none; padding: 0; margin: 0; }
.priority-list li {
  display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center;
  gap: 12px; padding: 12px 0; border-top: 1px solid var(--el-border-color-lighter);
}
.priority-info { display: grid; gap: 4px; overflow-wrap: anywhere; }
.priority-info small { color: var(--el-text-color-regular); }
.priority-list .el-button { padding: 8px 10px; }
.model-panel { max-width: 720px; }
.model-hint { margin: 0 0 12px; line-height: 1.6; font-size: 13px; color: var(--el-text-color-regular); }
.channels { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin-bottom: 12px; }
.channels button {
  display: grid; gap: 4px; min-width: 0; padding: 10px 12px; font: inherit; text-align: left;
  cursor: pointer; color: var(--el-text-color-primary); background: var(--el-bg-color);
  border: 1px solid var(--el-border-color); border-radius: var(--el-border-radius-base);
}
.channels button:hover, .channels button[aria-pressed="true"] { border-color: var(--el-color-primary); }
.channels button[aria-pressed="true"] { color: var(--el-color-primary); background: var(--el-color-primary-light-9); }
.channels span { font-weight: 600; }
.channels small { font-size: 12px; color: var(--el-text-color-regular); overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.model-form { margin-top: 14px; }
.model-inline { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; width: 100%; }
.model-inline .el-input, .model-inline .el-select { flex: 1 1 200px; min-width: 0; }
.probe-results { display: grid; gap: 6px; padding: 0; list-style: none; font-size: 13px; }
.probe-results li { display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: baseline; }
.probe-results li > span { min-width: 165px; overflow-wrap: anywhere; }
.probe-results li > div { flex: 1 1 250px; overflow-wrap: anywhere; }
.probe-results small { display: block; margin-top: 3px; color: var(--el-text-color-regular); }
.model-form :deep(.el-select) { width: 100%; }
.catalog-note { color: var(--el-text-color-regular); font-size: 12px; margin-left: 8px; }
.model-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.model-actions .el-button { margin: 0; }
.model-notice { margin-top: 14px; }
.test-result {
  margin-top: 14px; padding: 12px 14px; border-radius: var(--el-border-radius-base);
  background: var(--el-fill-color-light); font-size: 13px; line-height: 1.6;
}
.test-result strong { color: var(--el-color-success-dark-2); margin-right: 12px; }
.test-result dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 5px 14px; margin: 8px 0; }
.test-result dd { margin: 0; white-space: pre-line; overflow-wrap: anywhere; }
.test-result dt, .test-result span { color: var(--el-text-color-regular); }
.last-call, .call-route { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 12px; }
.last-call { margin-top: 18px; line-height: 1.6; font-size: 13px; color: var(--el-text-color-regular); }
.call-route { width: 100%; }
.responded { color: var(--el-color-success-dark-2); }
.failed { color: var(--el-color-danger-dark-2); }
@media (max-width: 620px) {
  .priority-list li { grid-template-columns: 1fr auto; gap: 4px; }
  .priority-info { grid-row: 2; grid-column: 1 / -1; }
  .channels button { padding: 8px 5px; font-size: 13px; }
  .model-form :deep(.el-form-item) { display: block; }
  .model-form :deep(.el-form-item__content) { margin-left: 0 !important; }
}
</style>
