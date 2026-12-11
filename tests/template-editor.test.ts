import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { insertTemplateField } from '../frontend-vue/src/utils/template-fields.js';

describe('template field editor',()=>{
  it('inserts at the selected caret position and preserves pasted content',()=>{
    expect(insertTemplateField('你好\n请来面试',3,3,'面试日期')).toEqual({text:'你好\n{面试日期}请来面试',caret:9});
    expect(insertTemplateField('你好客户',2,4,'姓名')).toEqual({text:'你好{姓名}',caret:6});
  });
  it('uses the same editor in account templates and the reminder card',()=>{
    const read=(path:string)=>readFileSync(new URL('../frontend-vue/src/'+path,import.meta.url),'utf8');
    expect(read('views/AgentDeviceView.vue').match(/<TemplateEditor/g)).toHaveLength(3);
    expect(read('views/RecontactView.vue')).toContain('<TemplateEditor');
    expect(read('components/TemplateEditor.vue')).toContain('setSelectionRange');
  });
});
