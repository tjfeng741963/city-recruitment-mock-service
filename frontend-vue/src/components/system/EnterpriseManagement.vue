<template>
  <section id="enterprise-management" class="enterprises" aria-label="企业管理" v-loading="loading">
    <div class="page-header">
      <h3>企业管理</h3>
      <div>
        <router-link class="workbench-link" to="/dashboard">查看永城工作台</router-link>
        <el-button @click="load">刷新企业</el-button>
        <el-button type="primary" plain @click="open()">开通企业</el-button>
      </div>
    </div>
    <el-alert v-if="error" type="error" :title="error" :closable="false" />
    <el-table :data="companies" empty-text="尚未开通企业" row-key="id">
      <el-table-column label="企业" min-width="158">
        <template #default="{row}">
          <strong>{{ row.name }}</strong>
          <div class="note">登录前缀 {{ row.slug }}/</div>
        </template>
      </el-table-column>
      <el-table-column label="状态" width="88">
        <template #default="{row}">
          <el-tag v-if="!row.available" type="danger">库异常</el-tag>
          <el-tag v-else :type="row.active ? 'success' : 'info'">{{ row.active ? '正常' : '已暂停' }}</el-tag>
        </template>
      </el-table-column>
      <el-table-column label="企微账号 · 服务期限" min-width="310">
        <template #default="{row}">
          <span v-if="!row.accounts.length" class="note">待分配</span>
          <div v-for="account in row.accounts" :key="account.device_code" class="account">
            <strong>{{ account.name || '企微账号' }} · {{ account.detached ? '已解绑' : account.device_code }}</strong>
            <span v-if="row.available">{{ account.expires_on || '内测 · 长期有效' }} · {{ account.connection === 'online' ? '已连接' : account.connection === 'scanning' ? '待扫码' : account.connection === 'offline' ? '掉线' : '未连接' }} · {{ receptionLabels[account.reception] }}</span>
            <div>
              <ReceptionStatus v-if="account.reception_detail" :data="account.reception_detail" />
              <el-button link type="primary" @click="open(row, account)">设置期限</el-button>
              <el-button link type="primary" :disabled="!row.available || (account.detached && !row.active)"
                @click="openHandover(row, account)">{{ account.detached ? '换机' : '解绑 / 换机' }}</el-button>
            </div>
          </div>
        </template>
      </el-table-column>
      <el-table-column label="接待状态" min-width="146">
        <template #default="{row}">
          <span v-if="!row.available" class="note">业务库暂不可用</span>
          <template v-else-if="row.accounts.length">
            <div>发送队列 {{ row.service.pending }} · 待回复 {{ row.service.incomplete && !row.service.replies ? '—' : row.service.replies + (row.service.incomplete ? '+' : '') }}</div>
            <div v-if="row.service.incomplete" class="note">{{ row.service.incomplete }} 个账号队列不完整</div>
            <div class="note">历史失败 {{ row.service.failed }} · 结果待核对 {{ row.service.uncertain }}</div>
            <div class="note">今日 Dify 失败 {{ row.service.dify_failed }} · AI 异常 {{ row.service.ai_abnormal }}</div>
          </template>
          <span v-else class="note">暂无企微账号</span>
        </template>
      </el-table-column>
      <el-table-column label="发布公共模板" width="122">
        <template #default="{row}">
          <el-popconfirm :title="(row.can_publish_templates ? '取消' : '授予') + row.name + '管理员的公共模板发布权限？'" @confirm="togglePublisher(row)">
            <template #reference>
              <el-switch :model-value="row.can_publish_templates" :aria-label="row.name + '发布公共模板'" />
            </template>
          </el-popconfirm>
        </template>
      </el-table-column>
      <el-table-column label="本月 Token" width="146">
        <template #default="{row}">
          {{ !row.usage ? '—' : row.usage.tokens?.toLocaleString() ?? (row.usage.requests ? '待回报' : '0') }}
          <div v-if="row.usage?.missing" class="note">{{ row.usage.missing }} 次未回报</div>
        </template>
      </el-table-column>
      <el-table-column label="操作" width="170">
        <template #default="{row}">
          <el-button link type="primary" :disabled="!row.active || !row.available" @click="open(row)">分配企微</el-button>
          <el-popconfirm :title="row.active ? '暂停后将停止企业登录和接待，确认暂停？' : '确定恢复企业服务？'" @confirm="toggle(row)">
            <template #reference><el-button link>{{ row.active ? '暂停' : '恢复' }}</el-button></template>
          </el-popconfirm>
        </template>
      </el-table-column>
    </el-table>
    <el-dialog v-model="changing" title="解绑 / 换机" width="min(460px, 94vw)" :close-on-click-modal="false">
      <p>{{ company?.name }} · {{ current?.name }} · {{ current?.detached ? '已解绑' : current?.device_code }}</p>
      <el-radio-group v-model="action">
        <el-radio value="replace" :disabled="!company?.active">换机</el-radio>
        <el-radio value="detach" :disabled="!!current?.detached">仅解绑</el-radio>
      </el-radio-group>
      <el-select v-if="action === 'replace'" v-model="replacement" filterable placeholder="选择已配对的空闲设备" no-data-text="暂无已配对的空闲设备">
        <el-option v-for="item in available" :key="item.device_code" :value="item.device_code" :label="item.name + ' · ' + item.device_code" />
      </el-select>
      <p>旧设备凭据将失效，保留历史会话和岗位。接待会暂停，已领取的指令需核对，排队中的指令将取消。</p>
      <p v-if="action === 'replace'">请在新设备登录原企微账号，核对后恢复接待。</p>
      <el-alert v-if="issue" :title="issue" type="error" :closable="false" />
      <template #footer>
        <el-button :disabled="saving" @click="changing = false">取消</el-button>
        <el-button :type="action === 'detach' ? 'danger' : 'primary'" :loading="saving"
          :disabled="action === 'replace' && !replacement" @click="handover">{{ action === 'detach' ? '确认解绑' : '确认换机' }}</el-button>
      </template>
    </el-dialog>
    <el-dialog v-model="visible" :title="!company ? '开通企业' : (renewing ? '设置期限 · ' : '分配企微 · ') + company.name"
      width="min(460px, 94vw)" :close-on-click-modal="false" @closed="form.password = ''">
      <el-form label-position="top" @submit.prevent="save">
        <template v-if="!company">
          <el-form-item label="企业名称"><el-input v-model.trim="form.name" maxlength="64" /></el-form-item>
          <el-form-item label="企业代码"><el-input v-model.trim="form.slug" placeholder="2 至 32 位小写字母、数字或短横线" /></el-form-item>
          <el-form-item label="管理员用户名">
            <el-input v-model.trim="form.username"><template #prepend>{{ form.slug.toLowerCase() || '企业代码' }}/</template></el-input>
          </el-form-item>
          <el-form-item label="初始密码"><el-input v-model="form.password" type="password" autocomplete="new-password" placeholder="8 至 128 位" /></el-form-item>
          <el-checkbox v-model="form.can_publish_templates">允许企业管理员发布公共模板</el-checkbox>
        </template>
        <template v-else>
          <el-form-item v-if="!renewing" label="空闲账号">
            <el-select v-model="form.device_code" filterable no-data-text="暂无已配对且无业务记录的空闲账号">
              <el-option v-for="item in available" :key="item.device_code" :value="item.device_code" :label="item.name + ' · ' + item.device_code" />
            </el-select>
          </el-form-item>
          <el-form-item v-if="!renewing" label="企业可见的账号名称"><el-input v-model.trim="form.name" /></el-form-item>
          <p v-else>{{ form.name }} · {{ form.device_code }}</p>
          <el-form-item v-if="renewing" label="到期日（含当天，北京时间）">
            <el-date-picker v-model="form.expires_on" value-format="YYYY-MM-DD" placeholder="留空即内测长期有效" />
          </el-form-item>
          <p class="note" v-if="!renewing">分配后由该企业独占。接待默认暂停，请先设置岗位和报名群。</p>
        </template>
        <el-alert v-if="issue" :title="issue" type="error" :closable="false" />
      </el-form>
      <template #footer>
        <el-button :disabled="saving" @click="visible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="save">{{ !company ? '确认开通' : renewing ? '保存期限' : '确认分配' }}</el-button>
      </template>
    </el-dialog>
  </section>
</template>

<script setup lang="ts">
import { ref, reactive, onMounted } from 'vue'
import { ElMessage } from 'element-plus'
import http from '../../api/http'
import ReceptionStatus from '../agent/ReceptionStatus.vue'
import type { ReceptionSummary } from '../../api/agent'

const receptionLabels: Record<string, string> = { paused: '接待暂停', unavailable: '接待不可用', unknown: '接待待核实', ready: '接待就绪' }
type Account = {account_code: string; detached: number; binding_version: number; device_code: string; name: string; expires_on: string; connection: string; reception: string; reception_detail?: ReceptionSummary}
type Company = {id: number; available: boolean; can_publish_templates: boolean; slug: string; name: string; active: boolean; accounts: Account[]; service: null | {pending: number; replies: number; incomplete: number; failed: number; uncertain: number; dify_failed: number; ai_abnormal: number}; usage: null | {tokens: number|null; requests: number; missing: number}}
const base = '/api/v1/enterprises'
const companies = ref<Company[]>([])
const available = ref<Account[]>([])
const company = ref<Company>()
const loading = ref(false)
const saving = ref(false)
const visible = ref(false)
const renewing = ref(false)
const changing = ref(false)
const action = ref<'detach' | 'replace'>('replace')
const current = ref<Account>()
const replacement = ref('')
const error = ref('')
const issue = ref('')
const form = reactive({can_publish_templates:false,name:'',slug:'',username:'',password:'',device_code:'',expires_on:''})

async function load() {
  loading.value = true
  error.value = ''
  try {
    const {data} = await http.get(base)
    companies.value = data.items
    available.value = data.available
  } catch { error.value = '无法读取企业，请刷新重试' }
  finally { loading.value = false }
}
onMounted(load)

function open(target?: Company, account?: Account) {
  company.value = target
  renewing.value = !!account
  issue.value = ''
  Object.assign(form, {can_publish_templates:false, name: account?.name || '', slug:'', username:'', password:'', device_code:account?.device_code || '', expires_on:account?.expires_on || ''})
  visible.value = true
}

function openHandover(target: Company, account: Account) {
  company.value = target
  current.value = account
  replacement.value = ''
  action.value = target.active ? 'replace' : 'detach'
  issue.value = ''
  changing.value = true
}

async function handover() {
  if (saving.value || !company.value || !current.value) return
  saving.value = true
  issue.value = ''
  try {
    const path = base + '/' + company.value.id + '/accounts/' + encodeURIComponent(current.value.account_code)
    const { data } = await http.put(path + '/handover', {
      action: action.value, binding_version: current.value.binding_version,
      device_code: action.value === 'replace' ? replacement.value : undefined,
    })
    changing.value = false
    ElMessage.success((data.detached ? '已解绑' : '已换机') + '，接待已暂停，' + data.stopped + ' 条原指令已标记待核对或取消')
    await load()
  } catch (err: any) {
    issue.value = err.response?.data?.detail || '操作失败，请刷新企业列表'
  } finally { saving.value = false }
}

async function toggle(row: Company) {
  try {
    await http.put(base + '/' + row.id, {active: !row.active})
    await load()
  } catch { ElMessage.error('更新失败，请刷新企业状态') }
}

async function togglePublisher(row: Company) {
  try {
    await http.put(base + '/' + row.id, {can_publish_templates: !row.can_publish_templates})
    await load()
  } catch { ElMessage.error('权限更新失败，请刷新企业状态') }
}

async function save() {
  if (saving.value) return
  saving.value = true
  issue.value = ''
  try {
    if (!company.value) {
      const {name,slug,username,password,can_publish_templates} = form
      const {data} = await http.post(base,{name,slug,username,password,can_publish_templates})
      ElMessage.success('已开通，管理员登录名为 ' + data.login)
    } else {
      const path = base + '/' + company.value.id + '/accounts'
      const {device_code, name, expires_on} = form
      if (renewing.value) await http.put(path + '/' + encodeURIComponent(device_code),{expires_on:expires_on || ''})
      else await http.post(path,{device_code,name})
      ElMessage.success(renewing.value ? '已保存期限' : '已分配企微')
    }
    visible.value = false
    await load()
  } catch (err: any) {
    issue.value = err.response?.data?.detail || '操作失败，请刷新确认'
  } finally { saving.value = false }
}
</script>

<style scoped>
.workbench-link { color: var(--el-color-primary); margin-right: 12px; }
.enterprises { margin-bottom: 22px; padding: 18px 22px; border: 1px solid var(--el-border-color-lighter); border-radius: 10px; background: var(--el-bg-color); }
h3 { margin: 0; font-size: 16px; }
.account { display: grid; grid-template-columns: minmax(0, 1fr); overflow-wrap: anywhere; gap: 4px; padding: 4px 0; }
.note { font-size: 13px; color: var(--el-text-color-secondary); }
</style>
