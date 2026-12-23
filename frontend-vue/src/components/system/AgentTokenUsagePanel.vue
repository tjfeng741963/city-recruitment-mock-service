<template>
  <section class="token-usage" aria-label="Token 用量" :aria-busy="busy">
    <header>
      <strong>Token 用量</strong>
      <el-radio-group v-model="period" size="small" aria-label="统计周期">
        <el-radio-button value="today">今日</el-radio-button>
        <el-radio-button value="month">本月</el-radio-button>
        <el-radio-button value="all">累计</el-radio-button>
      </el-radio-group>
      <el-button link type="primary" :loading="busy" @click="load">刷新用量</el-button>
    </header>
    <p v-if="failed" role="alert">用量加载失败，请刷新重试。</p>
    <template v-else-if="usage">
      <p v-if="usage.unreadable.length" role="alert">{{ channelNames(usage.unreadable) }} 的 Key 暂时无法核对</p>
      <div v-if="usage[period].length" class="table-wrap">
        <table>
          <thead>
            <tr><th>渠道</th><th>输入</th><th>输出</th><th>合计</th><th>未回报次数</th></tr>
          </thead>
          <tbody>
            <tr v-for="row in usage[period]" :key="label(row)">
              <th scope="row">{{ label(row) }}</th>
              <td data-label="输入">{{ format(row.input_tokens) }}</td>
              <td data-label="输出">{{ format(row.output_tokens) }}</td>
              <td data-label="合计" class="total">{{ format(row.total_tokens) }}</td>
              <td data-label="未回报次数" :class="{ missing: row.missing }">{{ format(row.missing) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else>暂无用量记录</p>
      <p>按北京时间累计供应商已回报的用量，包含模型测试和重试。横线表示缺少数据。</p>
    </template>
  </section>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { settingsApi, type AgentTokenRow, type AgentTokenUsage, type ModelSlot } from '../../api/system'

const props = defineProps<{ names: string[] }>()
const period = ref<'today' | 'month' | 'all'>('today')
const usage = ref<AgentTokenUsage>()
const busy = ref(false)
const failed = ref(false)
const format = (value: number | null) => value === null ? '—' : value.toLocaleString('zh-CN')
const channelNames = (slots: ModelSlot[]) => slots.map(slot => props.names[slot]).join('、')

function label(row: AgentTokenRow) {
  if (row.slots.length) return channelNames(row.slots)
  if (row.legacy) return '历史用量（Key 未知）'
  return '历史或测试 Key #' + row.number
}

let requestId = 0
async function load() {
  const id = ++requestId
  busy.value = true
  failed.value = false
  try {
    const { data } = await settingsApi.agentTokenUsage()
    if (id === requestId) usage.value = data
  } catch {
    if (id === requestId) failed.value = true
  } finally {
    if (id === requestId) busy.value = false
  }
}

defineExpose({ load })
</script>

<style scoped>
.token-usage { container-type: inline-size; margin: 16px 0; color: var(--el-text-color-primary); font-size: 13px; }
header { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; margin-bottom: 8px; }
header strong { margin-right: auto; font-size: 14px; }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; white-space: nowrap; }
th, td { padding: 8px; border-bottom: 1px solid var(--el-border-color-lighter); text-align: right; }
th { font-weight: 500; }
th:first-child { text-align: left; }
thead { background: var(--el-fill-color-light); color: var(--el-text-color-regular); }
.total { font-weight: 600; }
.missing, p[role=alert] { color: var(--el-color-warning-dark-2); }
p { margin: 8px 0; color: var(--el-text-color-regular); line-height: 1.6; font-size: 12px; }
@container (max-width: 490px) {
  header .el-radio-group { order: 1; flex-basis: 100%; }
  table, tbody { display: block; white-space: normal; }
  thead { position: absolute; clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden; }
  tr { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 10px; padding: 10px 0;
    border-top: 1px solid var(--el-border-color-lighter); }
  th, td { padding: 0; border: 0; text-align: left; overflow-wrap: anywhere; }
  th { grid-column: 1 / -1; font-weight: 600; }
  td::before { content: attr(data-label); display: block; font-weight: 400; font-size: 12px;
    color: var(--el-text-color-regular); }
}
</style>
