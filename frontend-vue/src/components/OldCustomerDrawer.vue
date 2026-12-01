<template>
  <el-drawer :model-value="modelValue" @update:model-value="emit('update:modelValue', $event)"
    :title="`老客户名单 · ${name || code}`" size="min(680px, 100%)">
    <section v-loading="loading" class="old-customers">
      <el-alert v-if="error" :title="error" type="error" :closable="false" show-icon />
      <div class="customer-toolbar">
        <span v-if="state === 'saved'">已保存 {{ total }} 位老客户</span>
        <span v-else-if="state === 'waiting'">等待首次名单</span>
        <el-button :disabled="saving" @click="load()">刷新</el-button>
      </div>
      <el-empty v-if="state === 'waiting' && !error" description="首次名单需由企微客户端上报，当前客户端上报尚未接入" :image-size="72" />
      <template v-if="state === 'saved'">
        <p class="mode-note">首次入名单的客户默认暂停 AI 回复。此处显示服务端设置，企微客户端执行尚未核验。</p>
        <div class="customer-toolbar">
          <el-input v-model="keyword" clearable placeholder="搜索昵称" aria-label="搜索老客户昵称"
            @change="search" @clear="search" />
          <el-button type="primary" :disabled="!selected.length || loading" :loading="saving" @click="update(true)">允许 AI 回复</el-button>
          <el-button :disabled="!selected.length || loading || saving" @click="update(false)">暂停 AI 回复</el-button>
        </div>
        <el-table :key="tableVersion" :data="rows" row-key="id" @selection-change="selected = $event"
          empty-text="没有符合条件的老客户">
          <el-table-column type="selection" width="50" />
          <el-table-column prop="nickname" label="客户昵称" min-width="120" />
          <el-table-column label="客户编号" min-width="100">
            <template #default="{ row }">
              <router-link v-if="row.customer_id" :to="{ name: 'conversations', query: { device_code: code, customer_id: row.customer_id } }">
                {{ row.customer_id }}
              </router-link>
              <span v-else>名单 {{ row.id }}</span>
            </template>
          </el-table-column>
          <el-table-column label="AI 回复设置" min-width="135">
            <template #default="{ row }">
              <el-tag :type="row.allowed ? 'success' : 'info'" effect="plain">
                {{ row.allowed ? '允许回复' : '暂停回复' }}
              </el-tag>
            </template>
          </el-table-column>
        </el-table>
        <el-pagination v-if="matched > pageSize" v-model:current-page="page" :page-size="pageSize"
          :total="matched" layout="prev, pager, next" :disabled="saving" @current-change="load" />
      </template>
    </section>
  </el-drawer>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { isAxiosError } from 'axios'
import { oldCustomersApi, type OldCustomer } from '../api/old-customers'

const props = defineProps<{ modelValue: boolean; code: string; name: string }>()
const emit = defineEmits<{ 'update:modelValue': [boolean] }>()
const loading = ref(false)
const saving = ref(false)
const error = ref('')
const state = ref<'waiting' | 'saved' | ''>('')
const accountId = ref('')
const total = ref(0)
const matched = ref(0)
const page = ref(1)
const pageSize = ref(50)
const keyword = ref('')
const rows = ref<OldCustomer[]>([])
const selected = ref<OldCustomer[]>([])
const tableVersion = ref(0)
let latestRequest = 0

function message(cause: unknown, fallback: string) {
  return isAxiosError<{ detail?: string }>(cause) ? cause.response?.data?.detail || fallback : fallback
}

async function load() {
  if (!props.code || !props.modelValue) return
  const request = ++latestRequest
  loading.value = true
  error.value = ''
  selected.value = []
  tableVersion.value++
  try {
    const { data } = await oldCustomersApi.list(props.code, page.value, keyword.value)
    if (request !== latestRequest) return
    state.value = data.state
    accountId.value = data.account_id || ''
    rows.value = data.items
    total.value = data.total
    matched.value = data.matched
    pageSize.value = data.page_size || 50
  } catch (cause) {
    if (request !== latestRequest) return
    state.value = ''
    error.value = message(cause, '读取老客户名单失败')
  } finally {
    if (request === latestRequest) loading.value = false
  }
}

function search() {
  page.value = 1
  void load()
}

async function update(allowed: boolean) {
  if (!accountId.value || !selected.value.length || saving.value) return
  const code = props.code
  saving.value = true
  try {
    const { data } = await oldCustomersApi.update(code, accountId.value, selected.value.map(row => row.id), allowed)
    ElMessage.success(`已保存 ${data.updated} 位客户的回复设置`)
    if (props.code === code) await load()
  } catch (cause) {
    ElMessage.error(message(cause, '保存回复设置失败'))
    if (props.code === code) await load()
  } finally {
    saving.value = false
  }
}

watch(() => [props.modelValue, props.code], () => {
  latestRequest++
  loading.value = false
  state.value = ''
  error.value = ''
  rows.value = []
  selected.value = []
  accountId.value = ''
  page.value = 1
  keyword.value = ''
  void load()
})
</script>

<style scoped>
.old-customers {
  display: grid;
  gap: 12px;
  min-height: 160px;
}
.customer-toolbar {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
}
.customer-toolbar .el-input {
  width: min(210px, 100%);
}
.customer-toolbar .el-button {
  margin-left: 0;
}
.mode-note {
  margin: 0;
  font-size: 13px;
  color: var(--el-text-color-secondary);
}
</style>
