<template>
  <div v-for="(problem,i) in problems" :key="i" class="feedback" :class="{warning:problem.warning}">
    <strong>{{ problem.warning ? '请核对' : '需修改' }}</strong> · {{ problem.message }}
    <mark v-if="problem.excerpt">{{ problem.excerpt }}</mark>
    <template v-if="problem.suggestion">
      <div>建议改为 {{ problem.suggestion }}</div>
      <el-button link type="primary" @click="$emit('apply',problem)">采用建议</el-button>
    </template>
  </div>
</template>
<script setup lang="ts">
import type { Problem } from './templateDraft'
defineProps<{problems?:Problem[]}>()
defineEmits<{apply:[problem:Problem]}>()
</script>
<style scoped>
.feedback { width:100%; margin-top:6px; line-height:1.6; font-size:13px; color:var(--el-color-danger-dark-2); overflow-wrap:anywhere; white-space:pre-wrap; }
.feedback.warning { color:var(--el-color-warning-dark-2); }
mark { background:var(--el-color-danger-light-9); color:inherit; margin-inline:4px; }
.warning mark { background:var(--el-color-warning-light-9); }
</style>
