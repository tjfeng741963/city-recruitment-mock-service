<template>
  <el-collapse v-model="expanded">
    <el-collapse-item name="flow" :title="'话术流程 · ' + graph.nodes.length + ' 个节点，' + graph.edges.length + ' 条连线'">
      <div v-if="graph.opening.length" class="entry">
        <strong>独立岗位开场</strong>
        <template v-for="(part,i) in graph.opening" :key="i">
          <slot v-if="editable && part.kind==='text'" name="field" :id="'opening.'+i" />
          <div v-else>{{ describe(part) }}</div>
        </template>
      </div>
      <div v-for="(node,n) in graph.nodes" :key="node.node_key" class="entry">
        <strong>{{ title(node.node_key) }}</strong>
        {{ node.node_key === graph.entry_key ? ' · 入口' : '' }}
        {{ graph.shared.includes(node.node_key) ? ' · 共享开场' : '' }}
        {{ node.status === 'disabled' ? ' · 停用' : '' }}
        <slot v-if="editable" name="field" :id="'node.'+nodeId(n)+'.title'" />
        <template v-for="(part,i) in node.parts" :key="i">
          <slot v-if="editable && part.kind==='text'" name="field" :id="'node.'+nodeId(n)+'.'+i" />
          <div v-else>{{ describe(part) }}</div>
        </template>
        <div v-if="node.await_reply">等待回复 {{ node.wait_minutes }} 分钟</div>
        <div v-for="(edge,i) in graph.edges.filter(e => e.from_key === node.node_key)" :key="i" class="edge">
          {{ triggers[edge.trigger] }} {{ editable ? '' : edge.condition_value }} → {{ title(edge.to_key) }} · 优先级 {{ edge.priority }}
          <slot v-if="editable && (edge.trigger==='keyword'||edge.condition_value)" name="field"
            :id="'edge.'+nodeId(n)+'.'+edgeTarget(edge.to_key)+'.'+graph.edges.indexOf(edge)" />
        </div>
      </div>
    </el-collapse-item>
    <el-collapse-item name="faqs" :title="'岗位知识库 · 已选 ' + chosen.length + ' / ' + pack.faqs.length">
      <el-checkbox v-if="editable && eligible.length" :model-value="chosen.length === eligible.length"
        :indeterminate="chosen.length > 0 && chosen.length < eligible.length"
        @change="chosen = $event ? eligible : []">全选可用问答</el-checkbox>
      <template v-for="(item,i) in pack.faqs" :key="i">
        <div v-if="editable || chosen.includes(i)" class="entry">
          <el-checkbox v-if="editable" :disabled="!!item.issue" :model-value="chosen.includes(i)"
            @change="chosen = $event ? [...chosen,i] : chosen.filter(n => n !== i)">{{ item.question || '问答内容缺失' }}</el-checkbox>
          <strong v-else>{{ item.question }}</strong>
          <template v-if="editable && chosen.includes(i)">
            <slot name="field" :id="'faq.'+index?.faqs[i]+'.question'" />
            <slot name="field" :id="'faq.'+index?.faqs[i]+'.answer'" />
            <slot v-for="(_,j) in item.keywords" :key="j" name="field" :id="'faq.'+index?.faqs[i]+'.keyword.'+j" />
          </template>
          <div v-else>{{ item.answer }}</div>
          <small>优先级 {{ item.priority }}　{{ item.keywords.join('、') }}　{{ item.media.map(label).join('、') }}</small>
          <div v-if="item.issue" class="warn">{{ item.issue }}</div>
        </div>
      </template>
    </el-collapse-item>
    <el-collapse-item name="media" :title="'分类素材 · 已选 ' + selectedFiles.length + ' 份'">
      <div v-if="editable">按文件名建议分类，请核对用途。流程、复聊和已选问答引用的素材会自动选中。</div>
      <template v-for="(file,i) in pack.assets" :key="file.name">
        <div v-if="editable || selectedFiles.includes(file.name)" class="file">
          <el-checkbox v-if="editable" :disabled="required.includes(file.name)" :model-value="selectedFiles.includes(file.name)"
            @change="optional = $event ? [...optional,file.name] : optional.filter(n => n !== file.name)">
            {{ labels?.[i] || file.name }} · {{ file.kind === 'image' ? '图片' : '视频' }}
          </el-checkbox>
          <span v-else>{{ label(file.name) }} · {{ file.kind === 'image' ? '图片' : '视频' }}</span>
          <el-select v-if="editable" v-model="file.category" style="width:110px" aria-label="素材分类">
            <el-option v-for="category in categories" :key="category" :value="category" />
          </el-select>
        </div>
      </template>
    </el-collapse-item>
    <el-collapse-item name="rules" title="复聊策略">
      <div v-if="pack.reminder">开场未回复 · {{ pack.reminder.wait_minutes }} 分钟后
        <slot v-if="editable" name="field" id="reminder" />
        <template v-else>{{ pack.reminder.message }}</template>
      </div>
      <div v-for="rule in pack.rules" :key="rule.stage" class="entry">
        <strong>{{ rule.stage === 'work_location' ? '上班地点' : '面试邀约' }} · 来源{{ rule.enabled ? '已开启' : '已关闭' }}</strong>
        <div>发送时段 {{ time(rule.start_minute) }} – {{ time(rule.end_minute) }}</div>
        <template v-if="rule.schedule">
          <div>最小间隔 {{ rule.schedule.min_gap_minutes }} 分钟 · {{ rule.schedule.expiry_minutes }} 分钟过期</div>
          <div v-for="(round,i) in rule.schedule.rounds" :key="i">
            第 {{ i+1 }} 轮 · {{ round.mode === 'next_day' ? '次日' : round.wait_minutes+' 分钟后' }}{{ round.enabled ? '' : '（停用）' }}
            <slot v-if="editable" name="field" :id="'rule.'+rule.stage+'.round.'+i" />
            <template v-else>{{ round.text }}</template>
          </div>
        </template>
        <template v-else>
          <div>首轮 · {{ rule.wait_minutes }} 分钟后</div>
          <template v-for="(part,i) in rule.parts" :key="i">
            <slot v-if="editable && part.kind==='text'" name="field" :id="'rule.'+rule.stage+'.first.'+i" />
            <div v-else>{{ describe(part) }}</div>
          </template>
          <template v-if="rule.second">
            <div>第二轮 · {{ rule.second.wait_minutes }} 分钟后</div>
            <template v-for="(part,i) in rule.second.parts" :key="i">
              <slot v-if="editable && part.kind==='text'" name="field" :id="'rule.'+rule.stage+'.second.'+i" />
              <div v-else>{{ describe(part) }}</div>
            </template>
          </template>
        </template>
      </div>
      <div v-for="(item,i) in pack.manual" :key="i" class="entry">
        <strong>手动复聊 · {{ item.name }}</strong>
        <slot v-if="editable" name="field" :id="'manual.'+index?.manual[i]+'.name'" />
        <template v-for="(part,j) in item.parts" :key="j">
          <slot v-if="editable && part.kind==='text'" name="field" :id="'manual.'+index?.manual[i]+'.'+j" />
          <div v-else>{{ describe(part) }}</div>
        </template>
      </div>
      <div v-if="!pack.rules.length && !pack.manual.length && !pack.reminder">该岗位未配置复聊策略</div>
    </el-collapse-item>
  </el-collapse>
</template>

<script lang="ts">
type Message = {kind:string; value?:string; body?:string; media_name?:string; interview_point?:string; delay_ms:number; delay_before_ms?:number}
export type Pack = {
  graph: { entry_key:string; shared:string[]; opening:Message[]
    nodes:Array<{node_key:string;node_type:string;title:string;status:string;parts:Message[];await_reply:boolean;wait_minutes:number}>
    edges:Array<{from_key:string;to_key:string;condition_value:string;priority:number;trigger:string}> }
  assets:Array<{name:string;category:string;kind:string;sha256:string}>
  faqs:Array<{question:string;answer:string;keywords:string[];priority:number;issue:string;media:string[]}>
  rules:Array<{stage:string;enabled:boolean;wait_minutes:number;start_minute:number;end_minute:number;parts:Message[]
    second:null|{wait_minutes:number;parts:Message[]}
    schedule:null|{min_gap_minutes:number;expiry_minutes:number;rounds:Array<{enabled:boolean;mode:string;wait_minutes:number;text:string}>}}>
  manual:Array<{name:string;parts:Message[]}>
  reminder:null|{wait_minutes:number;message:string}
}
</script>

<script setup lang="ts">
import { computed, ref } from 'vue'
import type { PositionDraft } from './templateDraft'
const props = defineProps<{pack:Pack;editable?:boolean;labels?:string[];required:string[];selectedFiles:string[];index?:PositionDraft['index']}>()
const chosen = defineModel<number[]>('chosen',{required:true})
const optional = defineModel<string[]>('optional',{default:()=>[]})
const graph = computed(()=>props.pack.graph)
const eligible = computed(()=>props.pack.faqs.flatMap((item,i)=>item.issue ? [] : [i]))
const expanded = ref(['flow','faqs','media','rules'])
function nodeId(n:number) {
  return props.index?.nodes[n] || graph.value.nodes[n].node_key
}
function edgeTarget(key:string) {
  const n = graph.value.nodes.findIndex(item=>item.node_key===key)
  return n < 0 ? key : nodeId(n)
}
defineExpose({expandAll:()=>{expanded.value=['flow','faqs','media','rules']}})
const triggers:Record<string,string> = {default:'默认',any_reply:'收到回复',keyword:'关键词',timeout:'超时',giveup:'放弃'}
const kinds:Record<string,string> = {text:'消息',image:'图片',video:'视频',branch:'条件分支',followup:'复聊',end:'结束'}
const categories = ['车间','宿舍','食堂','工作','其他']
function label(key:string) {
  const asset = props.pack.assets.find(file=>file.name === key)
  return asset ? asset.category + ' · ' + asset.name : '素材缺失'
}
function title(key:string) {
  const node = graph.value.nodes.find(item=>item.node_key===key)
  return node ? (node.title || kinds[node.node_type]) + ' · ' + key : '结束'
}
function describe(part:Message) {
  const value = part.value || part.body || part.media_name || part.interview_point || ''
  const content = part.kind === 'text' ? value : part.kind.includes('location')
    ? (value === '@work_address' ? '上班定位卡' : '面试定位卡') : label(value)
  const before = part.delay_before_ms ? '等待 ' + part.delay_before_ms/1000 + ' 秒 · ' : ''
  return before + content + (part.delay_ms ? ' · 间隔 ' + part.delay_ms/1000 + ' 秒' : '')
}
function time(minutes:number) {
  return [Math.floor(minutes/60),minutes%60].map(n=>String(n).padStart(2,'0')).join(':')
}
</script>

<style scoped>
.el-collapse { margin:12px 0 20px; }
.entry { margin:10px 0; padding:10px 12px; border-radius:6px; background:var(--el-fill-color-light); white-space:pre-wrap; overflow-wrap:anywhere; }
.edge, small { color:var(--el-text-color-secondary); }
.warn { color:var(--el-color-danger); }
.file { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:6px 0; flex-wrap:wrap; }
.el-checkbox { white-space:normal; height:auto; max-width:100%; overflow-wrap:anywhere; }
</style>
