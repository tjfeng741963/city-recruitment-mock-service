// 模板里能插的字段：名称是插进文本的 {字段}，hint 是鼠标停留时的短说明。
// 说明写用户看得懂的一句话，不写字段解析方式或接口细节。
export type TemplateField = { name: string; hint: string }
export type TemplateFieldGroup = { label: string; fields: TemplateField[] }

export const appointmentFieldGroups: TemplateFieldGroup[] = [
  {
    label: '基本信息',
    fields: [
      { name: '姓名', hint: '对方的称呼，例：王女士' },
      { name: '手机号', hint: '报名时留下的电话' },
      { name: '公司', hint: '要去的公司或项目名，仅报名群模板可用' },
      { name: '城市', hint: '报名的城市或项目' },
    ],
  },
  {
    label: '时间地点',
    fields: [
      { name: '面试日期', hint: '面试安排在哪一天' },
      { name: '日期', hint: '按面试时间自动写今天、明天、后天或周几' },
      { name: '面试时间', hint: '几点几分到' },
      { name: '面试地址', hint: '到哪里集合、怎么走' },
      { name: '定位卡', hint: '这里不放文字，发送后自动附上位置卡片' },
    ],
  },
]

// 公司只出现在报名群模板里，报名群自己传 fields，所以默认集合不含它。
export const appointmentFields = appointmentFieldGroups
  .flatMap(group => group.fields)
  .map(field => field.name)
  .filter(name => name !== '公司')

// 企微备注、面试前提醒只发文字：不按面试时间折算「日期」，也没处附定位卡，所以这两处只给原字段。
export const appointmentTextFields = appointmentFields.filter(name => name !== '日期' && name !== '定位卡')

// 按本编辑器实际可用的字段过滤分组，空分组不显示，未列出的字段归到「其他」。
export function fieldGroupsFor(fields: string[]): TemplateFieldGroup[] {
  const known = new Set(appointmentFieldGroups.flatMap(group => group.fields.map(field => field.name)))
  const groups = appointmentFieldGroups
    .map(group => ({ label: group.label, fields: group.fields.filter(field => fields.includes(field.name)) }))
    .filter(group => group.fields.length > 0)
  const extra = fields.filter(field => !known.has(field)).map(name => ({ name, hint: '' }))
  return extra.length ? [...groups, { label: '其他', fields: extra }] : groups
}

export function insertTemplateField(text: string, start: number, end: number, field: string) {
  const token = `{${field}}`
  return { text: text.slice(0, start) + token + text.slice(end), caret: start + token.length }
}
