<template>
  <div class="reception-status">
    <div v-if="block" role="alert" :class="{ urgent: block.reason === 'identity_conflict' || block.seconds >= 180 }">
      <strong>{{ runtimeReasonText(block.reason) }}</strong>
      <div v-if="block.reason === 'identity_conflict'">绑定尾号 {{ data.bound_tail || '待核实' }} · 检测尾号 {{ block.observed_tail || '待核实' }}</div>
      <div>已阻塞 {{ elapsed(block.seconds) }}<span v-if="block.reason === 'recipient_picker_open' && block.seconds >= 60"> · 请检查选人窗口</span></div>
    </div>
    <template v-if="data.queue">
      <div>客户待回复 {{ data.queue.customers }} · 通讯录待开场 {{ data.queue.contacts }}</div>
      <div v-if="data.queue.wait_seconds !== null">最长等待 {{ elapsed(data.queue.wait_seconds) }}</div>
      <div v-if="data.queue.review" class="review">待核对 {{ data.queue.review }}</div>
    </template>
    <div v-else>{{ data.queue_issue === 'stale' ? '队列已过期' : data.queue_issue === 'truncated' ? '队列数据不完整' : '等待队列同步' }}</div>
    <div v-if="data.last_outbound_at">最近私聊出站 {{ formatDateTime(data.last_outbound_at) }}</div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { ReceptionSummary } from '../../api/agent'
import { formatDateTime } from '../../utils/format'
import { runtimeReasonText } from './runtime-status'

const props = defineProps<{ data: ReceptionSummary }>()
const block = computed(() => props.data.block)
function elapsed(seconds: number) {
  if (seconds < 60) return seconds + ' 秒'
  if (seconds < 3600) return Math.floor(seconds / 60) + ' 分钟'
  return Math.floor(seconds / 3600) + ' 小时 ' + Math.floor(seconds % 3600 / 60) + ' 分钟'
}
</script>

<style scoped>
.reception-status { font-size: 12px; line-height: 1.65; color: var(--el-text-color-regular); }
[role="alert"], .review { color: var(--el-color-warning-dark-2); }
[role="alert"].urgent { color: var(--el-color-danger-dark-2); }
</style>
