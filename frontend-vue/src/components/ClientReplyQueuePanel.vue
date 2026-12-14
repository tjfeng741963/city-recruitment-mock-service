<template>
  <div v-loading="loading && !queue">
    <div class="reply-toolbar">
      <span>等待处理 {{ queue?.total ?? 0 }} 个客户</span>
      <span v-if="queue?.captured_at" class="sync-time">同步于 {{ new Date(queue.captured_at).toLocaleTimeString() }}</span>
      <el-button size="small" :loading="loading" @click="load">刷新</el-button>
    </div>
    <el-alert v-if="error" :title="error" type="error" :closable="false" />
    <el-alert v-if="queue && !queue.supported" title="客户端尚未上报完整队列，请检查客户端版本与连接。" type="info" :closable="false" />
    <el-alert v-else-if="queue?.stale" title="队列同步已过期，恢复连接并刷新后才能调整。" type="warning" :closable="false" />
    <el-table :data="queue?.items || []" row-key="conv_id" size="small" empty-text="当前没有待处理的来信">
      <el-table-column label="顺序" width="56" prop="order" />
      <el-table-column label="客户" min-width="110">
        <template #default="{row}">{{ row.nickname || row.conv_id }}<small v-if="row.count > 1"> · {{ row.count }} 条合并</small></template>
      </el-table-column>
      <el-table-column label="最新问题 / 已生成回复" min-width="190">
        <template #default="{row}">
          <div class="reply-content">{{ row.preview || '非文本来信' }}</div>
          <div v-if="row.reply_preview" class="reply-preview">{{ row.reply_preview }}</div>
        </template>
      </el-table-column>
      <el-table-column label="状态 / 原因" min-width="132">
        <template #default="{row}">
          <el-tag size="small" :type="row.state === 'unknown' ? 'warning' : 'info'">{{ stateLabel(row.state) }}</el-tag>
          <div class="reply-reason">{{ row.error }}</div>
          <div class="reply-reason">已等待 {{ Math.max(0,Math.floor((Date.now()/1000-row.queued_at)/60)) }} 分钟</div>
          <div v-if="pending(row.conv_id)" class="reply-reason">操作待客户端确认</div>
        </template>
      </el-table-column>
      <el-table-column label="操作" width="164">
        <template #default="{row}">
          <template v-if="['pending','failed','waiting','generating'].includes(row.state)">
            <el-button link size="small" :disabled="blocked(row)" @click="act(row,'top')">置顶</el-button>
            <el-button link size="small" :disabled="blocked(row)" @click="act(row,'pause')">暂停本轮</el-button>
            <el-button link size="small" :disabled="blocked(row)" @click="act(row,'skip')">本轮不回复</el-button>
          </template>
          <el-button v-if="row.state === 'paused'" link size="small" :disabled="blocked(row)" @click="act(row,'resume')">恢复本轮</el-button>
          <el-button v-if="row.can_review_opening" link type="warning" size="small" :disabled="blocked(row)" @click="openReview(row)">核对后恢复</el-button>
          <el-button v-if="row.customer_id" link type="primary" size="small" @click="emit('open-conversation',row.customer_id)">去会话</el-button>
        </template>
      </el-table-column>
    </el-table>
    <p class="reply-reason">暂停仅针对这一轮来信。需要持续人工接待，请到会话中接管；正在发送或结果未知的消息需先核对。</p>
    <p v-if="queue?.truncated" class="reply-reason">仅展示前 {{ queue.items.length }} 项，共 {{ queue.total }} 项。</p>
    <ul v-if="queue?.controls.length" class="control-history">
      <li v-for="control in queue.controls.slice(0,8)" :key="control.id">
        {{ control.nickname || control.conv_id }} · {{ actionLabels[control.action] }} · {{ control.action === 'reconcile_reply' && control.status === 'rejected' ? '未补发' : controlLabels[control.status] || control.status }}
        <span v-if="control.reason && control.reason !== '客户端已应用'">{{ control.reason }}</span>
        <span v-if="control.review_note">核对说明：{{ control.review_note }}</span>
      </li>
    </ul>
    <el-dialog v-model="reviewOpen" title="核对后恢复开场" width="min(520px, 94vw)" :close-on-click-modal="false">
      <template v-if="reviewDraft">
        <p>{{ reviewDraft.row.nickname || reviewDraft.row.conv_id }} · {{ reviewDraft.row.count }} 条待处理来信</p>
        <p class="reply-content">{{ reviewDraft.row.preview }}</p>
        <el-alert title="请先到企微实际聊天核对。恢复后将重新检查并发送开场，再按当前规则处理咨询。" type="warning" :closable="false" />
        <el-checkbox v-model="reviewConfirmed" class="opening-review-confirm">已核对，本轮没有发出任何开场、图片、位置或回复</el-checkbox>
        <el-input v-model="reviewNote" type="textarea" :rows="3" :maxlength="500" show-word-limit placeholder="填写核对依据（4至500字）" aria-label="核对说明" />
      </template>
      <template #footer>
        <el-button @click="reviewOpen=false">取消</el-button>
        <el-button type="primary" :loading="Boolean(submitting)" :disabled="!reviewConfirmed || reviewNote.trim().length<4 || !reviewDraft || blocked(reviewDraft.row)" @click="submitReview">确认未发送，重新排队</el-button>
      </template>
    </el-dialog>
  </div>
</template>
<script setup lang="ts">
import { ref, watch, onBeforeUnmount } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { isAxiosError } from 'axios'
import { getClientReplyQueue, controlClientReplyQueue, type ClientReplyQueue, type ClientReplyItem, type ReplyQueueAction } from '../api/device-queue'
const props=defineProps<{code:string}>()
const emit=defineEmits<{'open-conversation':[number]}>()
const queue=ref<ClientReplyQueue|null>(null),loading=ref(false),error=ref(''),submitting=ref('')
let serial=0,disposed=false,timer:ReturnType<typeof setTimeout>|undefined
const actionLabels:Record<ReplyQueueAction | 'reconcile_reply',string>={top:'置顶',pause:'暂停本轮',skip:'本轮不回复',resume:'恢复本轮',review_opening:'核对后恢复开场',reconcile_reply:'重启前核对回复'}
const reviewOpen=ref(false),reviewConfirmed=ref(false),reviewNote=ref('')
const reviewDraft=ref<{row:ClientReplyItem;code:string;epoch:string;account:string}|null>(null)
const controlLabels:Record<string,string>={pending:'待客户端确认',applied:'客户端已应用',expired:'已失效',rejected:'未执行'}
function stateLabel(state:string) {
  return ({pending:'等待回复',failed:'发送失败',generating:'生成中',sending:'发送中',paused:'本轮已暂停',held:'待人工核对',unknown:'结果未知',waiting:'等待恢复'} as Record<string,string>)[state] || state
}
const pending=(cid:string)=>queue.value?.controls.some(row=>row.conv_id===cid && row.status==='pending')
const blocked=(row:ClientReplyItem)=>!queue.value || queue.value.stale || Boolean(submitting.value) || pending(row.conv_id)
const detail=(cause:unknown,fallback:string)=>isAxiosError<{detail?:string}>(cause)?cause.response?.data?.detail || fallback:fallback
async function load() {
  const request=++serial,code=props.code
  loading.value=true
  try {
    const {data}=await getClientReplyQueue(code)
    if (disposed || request!==serial) return
    queue.value=data;error.value=''
  } catch(cause) {
    if (!disposed && request===serial) {error.value=detail(cause,'队列读取失败');if(queue.value) queue.value.stale=true}
  } finally {if(!disposed && request===serial) loading.value=false}
}
function openReview(row:ClientReplyItem) {
  if(blocked(row) || !queue.value) return
  reviewDraft.value={row:{...row},code:props.code,epoch:queue.value.epoch,account:queue.value.account_id}
  reviewConfirmed.value=false;reviewNote.value='';reviewOpen.value=true
}
async function submitReview() {
  const draft=reviewDraft.value
  if(!draft || !reviewConfirmed.value || reviewNote.value.trim().length<4) return
  if(draft.code!==props.code || draft.epoch!==queue.value?.epoch || draft.account!==queue.value?.account_id ||
    !queue.value.items.some(row=>row.conv_id===draft.row.conv_id && row.version===draft.row.version && row.can_review_opening)) {
    ElMessage.warning('来信或账号已变化，请刷新后重新核对');reviewOpen.value=false;return
  }
  if(await act(draft.row,'review_opening',{verified_unsent:true,review_note:reviewNote.value.trim()})) reviewOpen.value=false
}
async function act(row:ClientReplyItem,action:ReplyQueueAction,review?:{verified_unsent:boolean;review_note:string}) {
  if(blocked(row) || !queue.value) return
  const code=props.code,account_id=queue.value.account_id,epoch=queue.value.epoch,version=row.version,conv_id=row.conv_id
  if(action==='skip') {
    try {await ElMessageBox.confirm('这一轮尚未回复的来信将不再自动回复。之后的新来信仍按正常规则处理。','本轮不回复？',{confirmButtonText:'本轮不回复',cancelButtonText:'取消'})} catch {return}
  }
  if(code!==props.code || epoch!==queue.value?.epoch) return
  submitting.value=conv_id
  try {
    await controlClientReplyQueue(code,{account_id,epoch,version,conv_id,action,...review})
    ElMessage.info('已提交，等待客户端确认')
    if(code===props.code) await load()
    return true
  } catch(cause) {ElMessage.error(detail(cause,'操作未提交'));if(code===props.code) await load()}
  finally {submitting.value=''}
}
async function poll() {
  if(disposed) return
  if(!document.hidden && !loading.value) await load()
  if(!disposed) timer=setTimeout(poll,5000)
}
watch(()=>props.code,()=>{serial++;queue.value=null;error.value='';reviewOpen.value=false;reviewDraft.value=null;void load()},{immediate:true})
timer=setTimeout(poll,5000)
onBeforeUnmount(()=>{disposed=true;serial++;if(timer)clearTimeout(timer)})
</script>
<style scoped>
.reply-toolbar{display:flex;gap:12px;align-items:center;margin-bottom:12px;flex-wrap:wrap}
.sync-time,.reply-reason,.reply-preview,.control-history{font-size:12px;color:var(--el-text-color-secondary)}
.reply-toolbar .el-button{margin-left:auto}
.reply-content,.reply-preview,.reply-reason{white-space:pre-wrap;overflow-wrap:anywhere}
.reply-preview{margin-top:5px;border-left:2px solid var(--el-border-color);padding-left:6px}
.control-history{padding-left:18px}.control-history span{margin-left:8px}
.opening-review-confirm{height:auto;margin:16px 0;align-items:flex-start}
.opening-review-confirm :deep(.el-checkbox__label){white-space:normal;line-height:1.6}
</style>
