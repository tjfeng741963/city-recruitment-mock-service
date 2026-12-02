<template>
  <div class="recontact-wait">
    <el-input-number :model-value="Math.floor(model / 60)" :min="0" :max="168" :precision="0"
      :aria-label="`${label}小时`" @update:model-value="setHours($event)" />
    <span>小时</span>
    <el-input-number :model-value="model % 60" :min="0" :max="59" :precision="0"
      :aria-label="`${label}分钟`" @update:model-value="setMinutes($event)" />
    <span>分钟</span>
  </div>
</template>

<script setup lang="ts">
defineProps<{ label: string }>()
const model = defineModel<number>({ required: true })

function setHours(hours?: number) {
  model.value = Math.min(10080, Math.trunc(hours ?? 0) * 60 + model.value % 60)
}

function setMinutes(minutes?: number) {
  model.value = Math.min(10080, Math.floor(model.value / 60) * 60 + Math.trunc(minutes ?? 0))
}
</script>

<style scoped>
.recontact-wait {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.recontact-wait :deep(.el-input-number) { width: 112px; }
</style>
