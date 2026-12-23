<template>
  <section v-loading="loading">
    <div class="page-header">
      <h2 class="page-title">模板市场</h2>
      <div>
        <el-button @click="load">刷新</el-button>
        <el-button v-if="canPublish" type="primary" @click="edit()">发布模板</el-button>
      </div>
    </div>
    <el-alert v-if="error" type="error" :title="error" :closable="false" />
    <el-empty v-else-if="!items.length && !loading" description="暂无上架的招聘模板" />
    <div class="market">
      <article v-for="item in items" :key="item.id">
        <header>
          <h3>{{ item.name }}</h3>
          <el-tag :type="item.can_install ? 'info' : 'warning'">v{{ item.version }}{{ item.can_install ? '' : item.published ? ' · 暂停安装' : ' · 已下架' }}</el-tag>
        </header>
        <p>{{ item.content.opening }}</p>
        <div class="sequence">招聘正文 → 面试定位卡{{ item.content.media ? ' → ' + item.content.media.name : '' }}</div>
        <footer>
          <el-button type="primary" plain @click="preview(item)">预览</el-button>
          <el-button v-if="item.can_version" link @click="edit(item)">新版本</el-button>
          <el-button v-if="item.can_manage" link :disabled="busy" @click="toggle(item)">{{ item.published ? '下架' : '上架' }}</el-button>
        </footer>
      </article>
    </div>
    <el-drawer v-model="showPreview" :title="selected?.name + ' · v' + selected?.version" size="min(560px, 96vw)">
      <template v-if="selected">
        <dl>
          <template v-for="field in fields" :key="field.key">
            <dt>{{ field.label }}</dt><dd>{{ selected.content[field.key] }}</dd>
          </template>
          <dt>开场顺序</dt>
          <dd>招聘正文 → 岗位面试定位卡{{ selected.content.media ? ' → ' + selected.content.media.name : '' }}</dd>
        </dl>
        <el-alert type="info" :closable="false" title="复制到未绑定账号的空白岗位。工资和定位取自岗位，复聊默认关闭。绑定企微时可在接待设置中使用通知格式并选择报名群。" />
        <el-form label-position="top" class="destination" v-if="selected.can_install">
          <el-form-item label="复制到招聘岗位">
            <el-select v-model="position" filterable placeholder="选择已填薪资和一个面试点的岗位">
              <el-option v-for="job in positions" :key="job.id" :value="job.id"
                :label="[job.city_name,job.position_name].filter(Boolean).join(' · ')" />
            </el-select>
          </el-form-item>
          <router-link to="/service-positions">前往招聘岗位填写资料</router-link>
        </el-form>
      </template>
      <template #footer>
        <el-alert v-if="issue" :title="issue" type="error" :closable="false" />
        <el-button @click="showPreview = false">关闭</el-button>
        <el-button type="primary" :disabled="!position || !selected?.can_install" :loading="busy" @click="install">使用模板</el-button>
      </template>
    </el-drawer>
    <el-drawer v-if="canPublish" v-model="editing" title="发布招聘模板" size="min(560px, 96vw)">
      <el-form label-position="top">
        <el-form-item label="模板名称"><el-input v-model.trim="name" maxlength="64" placeholder="同名发布将新增版本" /></el-form-item>
        <el-form-item v-for="field in fields" :key="field.key" :label="field.label">
          <el-input type="textarea" :autosize="{minRows:2,maxRows:6}" v-model="draft[field.key]" />
        </el-form-item>
        <el-form-item label="定位卡后发送的公共素材（可选）">
          <el-select clearable filterable v-model="mediaId" @change="reviewed = false" placeholder="选择已授权公开的通用素材">
            <el-option v-for="file in media" :key="file.id" :value="file.id" :label="file.name" />
          </el-select>
        </el-form-item>
        <el-checkbox v-model="reviewed">已核对内容和素材授权，可公开给所有企业使用</el-checkbox>
      </el-form>
      <template #footer>
        <el-alert v-if="issue" :title="issue" type="error" :closable="false" />
        <el-button @click="editing = false">取消</el-button>
        <el-button type="primary" :loading="busy" :disabled="!reviewed || !name" @click="publish">发布并上架</el-button>
      </template>
    </el-drawer>
  </section>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { useRouter } from 'vue-router'
import http from '../api/http'
import { positionsApi, type ServicePosition } from '../api/core'

const fields = [
  {key:'persona',label:'接待人设'},
  {key:'opening',label:'开场正文（保留 {岗位} 和 {工资}）'},
  {key:'question',label:'报名问题'},
  {key:'answer',label:'报名答复'},
  {key:'notice',label:'面试通知（私聊附定位卡）'},
  {key:'group_format',label:'报名群名单格式'},
  {key:'followup',label:'面试复聊（30 分钟后及次日）'},
] as const
const defaults = {
  persona:'你是招聘老师。依据岗位资料回答问题，确认面试后只补问缺少的姓名和手机号。',
  opening:'你好，我们正在招聘{岗位}，薪资为{工资}。下面是面试地点。',
  question:'怎么报名？',answer:'请发一下姓名和手机号，告诉我方便面试的时间。',
  notice:'{姓名}你好，请在{面试日期} {面试时间}到{面试地址}面试。',
  group_format:'{姓名} {手机号} · {岗位} · {面试日期} {面试时间}',
  followup:'你好，之前聊的岗位还考虑吗？方便的话可以安排面试。',
}
type Template = { can_install:boolean; can_manage:boolean; can_version:boolean; id:number; name:string; version:number; published:number; content:typeof defaults & {media?:{name:string;sha256:string}} }
type Media = {id:number; name:string; position_id:number; sha256:string}
const canPublish = ref(false)
const router = useRouter()
const base = '/api/v1/templates'
const items = ref<Template[]>([])
const positions = ref<ServicePosition[]>([])
const media = ref<Media[]>([])
const loading = ref(false)
const busy = ref(false)
const error = ref('')
const issue = ref('')
const showPreview = ref(false)
const selected = ref<Template>()
const position = ref<number>()
const editing = ref(false)
const reviewed = ref(false)
const mediaId = ref<number>()
const name = ref('')
const draft = ref({...defaults})

async function load() {
  loading.value = true
  error.value = ''
  try {
    const {data} = await http.get(base)
    canPublish.value = data.can_publish === true
    items.value = data.items
  } catch { error.value = '模板加载失败，请刷新重试' }
  finally { loading.value = false }
}
onMounted(load)

async function preview(item: Template) {
  issue.value = ''
  selected.value = item
  position.value = undefined
  positions.value = []
  showPreview.value = true
  try { positions.value = (await positionsApi.list()).data.items.filter(job => job.is_active !== false) }
  catch { issue.value = '岗位加载失败，请重新打开预览' }
}

async function edit(item?:Template) {
  issue.value = ''
  name.value = item?.name || ''
  draft.value = {...defaults, ...item?.content}
  reviewed.value = false
  mediaId.value = undefined
  media.value = []
  editing.value = true
  try {
    const {data} = await http.get<{items:Media[]}>('/api/v1/media')
    media.value = data.items.filter(file => !file.position_id)
    const previous = item?.content.media
    if (previous) {
      mediaId.value = media.value.find(file => file.name === previous.name && file.sha256 === previous.sha256)?.id
      if (!mediaId.value) issue.value = '原素材已变更，请重新选择公开素材或确认仅发布话术。'
    }
  } catch { issue.value = '素材列表加载失败，请检查后再发布' }
}

async function submit(operation:()=>Promise<void>) {
  if (busy.value) return
  issue.value = ''
  busy.value = true
  try { await operation() }
  catch (err:any) { issue.value = err.response?.data?.detail || '操作失败，请重试' }
  finally { busy.value = false }
}

function publish() {
  return submit(async () => {
    const selectedMedia = media.value.find(file => file.id === mediaId.value)
    await http.post(base, {
      name: name.value,
      ...draft.value,
      media_id: mediaId.value,
      media_sha256: selectedMedia?.sha256,
      reviewed: reviewed.value,
    })
    editing.value = false
    ElMessage.success('模板已发布')
    await load()
  })
}
async function toggle(item:Template) {
  await submit(async () => {
    await http.put(base+'/'+item.id,{published:!item.published})
    await load()
  })
  if (issue.value) ElMessage.error(issue.value)
}
function install() {
  return submit(async () => {
    const {data} = await http.post(base+'/'+selected.value?.id+'/install',{position_id:position.value})
    ElMessage.success('已复制，请在话术流程中核对开场和定位')
    showPreview.value = false
    await router.push({path:'/recruitment-flow',query:{position_id:String(data.position_id)}})
  })
}
</script>

<style scoped>
.market { display:grid; grid-template-columns:repeat(auto-fill,minmax(min(340px,100%),1fr)); gap:18px; }
article { display:flex; flex-direction:column; padding:22px; background:var(--el-bg-color); border:1px solid var(--el-border-color-lighter); border-radius:12px; }
header, footer { display:flex; align-items:center; gap:10px; }
h3 { margin:0; font-size:17px; overflow-wrap:anywhere; }
p, dd { white-space:pre-wrap; overflow-wrap:anywhere; line-height:1.65; color:var(--el-text-color-regular); }
p { display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden; }
.sequence { margin-top:auto; font-size:13px; color:var(--el-text-color-secondary); overflow-wrap:anywhere; }
footer { margin-top:20px; }
dt { font-weight:600; }
dd { margin:6px 0 18px; }
.destination { margin-top:20px; }
.el-alert { margin-bottom:12px; }
</style>
