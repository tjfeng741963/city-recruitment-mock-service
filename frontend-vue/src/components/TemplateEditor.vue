<template>
  <div class="template-editor">
    <div class="template-fields" role="group" aria-label="插入字段">
      <div v-for="group in fieldGroups" :key="group.label" class="template-field-group" role="group" :aria-label="group.label">
        <span class="template-field-group-label">{{ group.label }}</span>
        <el-button v-for="field in group.fields" :key="field.name" size="small" :disabled="disabled"
          :title="field.hint" :aria-label="`插入${field.name}${field.hint ? `：${field.hint}` : ''}`"
          @mousedown.prevent @click="insert(field.name)">{{ field.name }}</el-button>
      </div>
    </div>
    <el-input ref="editor" :model-value="modelValue" :type="singleLine ? 'text' : 'textarea'"
      :rows="rows" :maxlength="maxlength" :disabled="disabled" :aria-label="label" show-word-limit
      @update:model-value="(value: string) => emit('update:modelValue', value)" @blur="rememberSelection" @select="rememberSelection"
      @keyup="rememberSelection" @click="rememberSelection" />
    <p v-if="missing.length" class="template-error" role="status">点击上方按钮添加{{ missing.join('、') }}</p>
    <p v-if="unknownFields.length" class="template-error" role="status">请替换无法识别的字段{{ unknownFields.join('、') }}，使用上方按钮插入</p>
    <div class="template-preview" aria-label="发送内容示例">
      <span class="preview-label">发送示例</span>
      <p>{{ preview || '填写话术后查看发送效果' }}</p>
      <slot />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import type { InputInstance } from 'element-plus'
import { appointmentFields, fieldGroupsFor, insertTemplateField } from '../utils/template-fields'

const props = withDefaults(defineProps<{modelValue:string; preview?:string; fields?:string[];
  required?:string[]; maxlength:number; label:string; rows?:number; singleLine?:boolean; disabled?:boolean}>(),
  {fields:()=>appointmentFields,required:()=>['姓名'],rows:3})
const emit = defineEmits<{(e:'update:modelValue',value:string):void}>()
const editor = ref<InputInstance>()
let selection: {start:number;end:number} | undefined
const fieldGroups = computed(() => fieldGroupsFor(props.fields))
const missing = computed(()=>props.required.filter(field=>!props.modelValue.includes(`{${field}}`)))
const unknownFields = computed(()=>[...new Set([...props.modelValue.matchAll(/\{([^{}]+)\}/g)]
  .map(match=>match[1]).filter(field=>!props.fields.includes(field)))])
const input = ()=>editor.value?.textarea || editor.value?.input
function rememberSelection(): void {
  const element=input()
  if(element) selection={start:element.selectionStart??props.modelValue.length,end:element.selectionEnd??props.modelValue.length}
}
async function insert(field:string): Promise<void> {
  const range=selection??{start:props.modelValue.length,end:props.modelValue.length}
  const result=insertTemplateField(props.modelValue,range.start,range.end,field)
  emit('update:modelValue',result.text)
  await nextTick()
  input()?.focus()
  input()?.setSelectionRange(result.caret,result.caret)
  selection={start:result.caret,end:result.caret}
}
</script>

<style scoped>
.template-editor { width: 100%; display: grid; gap: 10px; }
.template-fields { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; }
.template-field-group { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.template-field-group-label { margin-right: 2px; font-size: 12px; color: var(--el-text-color-secondary); }
.template-field-group :deep(.el-button + .el-button) { margin-left: 0; }
.template-preview { border: 1px solid var(--el-border-color-lighter); border-radius: 10px; padding: 12px 14px; background: var(--el-fill-color-light); }
.preview-label { color: var(--el-text-color-secondary); font-size: 12px; }
.template-preview p { white-space: pre-wrap; overflow-wrap: anywhere; margin: 6px 0 0; line-height: 1.7; color: var(--el-text-color-primary); }
.template-error { margin: 0; color: var(--el-color-danger); font-size: 12px; }
</style>
