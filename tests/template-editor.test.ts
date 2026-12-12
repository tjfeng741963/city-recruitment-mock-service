import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  appointmentFields,
  appointmentFieldGroups,
  appointmentTextFields,
  fieldGroupsFor,
  insertTemplateField,
} from '../frontend-vue/src/utils/template-fields.js';

describe('template field editor',()=>{
  it('inserts at the selected caret position and preserves pasted content',()=>{
    expect(insertTemplateField('你好\n请来面试',3,3,'面试日期')).toEqual({text:'你好\n{面试日期}请来面试',caret:9});
    expect(insertTemplateField('你好客户',2,4,'姓名')).toEqual({text:'你好{姓名}',caret:6});
  });
  it('offers the auto date and location card fields',()=>{
    expect(appointmentFields).toEqual(['姓名','手机号','城市','面试日期','日期','面试时间','面试地址','定位卡']);
    // 校验只认这份集合，新增两项后 {日期}/{定位卡} 不再算「无法识别」。
    const editor = readFileSync(new URL('../frontend-vue/src/components/TemplateEditor.vue',import.meta.url),'utf8');
    expect(editor).toContain('fields:()=>appointmentFields');
    expect(editor).toContain('.filter(field=>!props.fields.includes(field))');
    expect(editor).toContain('请替换无法识别的字段');
    expect(insertTemplateField('明天面',2,2,'日期')).toEqual({text:'明天{日期}面',caret:6});
    expect(insertTemplateField('到了发',3,3,'定位卡')).toEqual({text:'到了发{定位卡}',caret:8});
  });
  it('groups the buttons and explains every field in plain words',()=>{
    expect(appointmentFieldGroups.map(group=>group.label)).toEqual(['基本信息','时间地点']);
    const hints = appointmentFieldGroups.flatMap(group=>group.fields);
    for (const field of hints) {
      expect(field.hint.length).toBeGreaterThan(0);
      expect(field.hint.length).toBeLessThanOrEqual(20);
      expect(field.hint).not.toMatch(/接口|字段解析|API|JSON/);
    }
    expect(hints.find(field=>field.name==='日期')?.hint).toContain('自动写');
    expect(hints.find(field=>field.name==='定位卡')?.hint).toContain('位置卡片');
    expect(fieldGroupsFor(['姓名','面试地址','定位卡']).map(group=>group.label)).toEqual(['基本信息','时间地点']);
    expect(fieldGroupsFor(['姓名','公司'])[0].fields.map(field=>field.name)).toEqual(['姓名','公司']);
    expect(fieldGroupsFor([])).toEqual([]);
  });
  it('keeps the text-only templates on the original fields',()=>{
    // 企微备注和面试前提醒只发文字：既没有按面试时间折算的「日期」，也没处附定位卡。
    expect(appointmentTextFields).toEqual(['姓名','手机号','城市','面试日期','面试时间','面试地址']);
    const read=(path:string)=>readFileSync(new URL('../frontend-vue/src/'+path,import.meta.url),'utf8');
    expect(read('views/AgentDeviceView.vue')).toContain(':fields="appointmentTextFields"');
    expect(read('views/RecontactView.vue')).toContain(':fields="appointmentTextFields"');
  });
  it('uses the same editor in account templates and the reminder card',()=>{
    const read=(path:string)=>readFileSync(new URL('../frontend-vue/src/'+path,import.meta.url),'utf8');
    expect(read('views/AgentDeviceView.vue').match(/<TemplateEditor/g)).toHaveLength(3);
    expect(read('views/RecontactView.vue')).toContain('<TemplateEditor');
    expect(read('components/TemplateEditor.vue')).toContain('setSelectionRange');
  });
});
