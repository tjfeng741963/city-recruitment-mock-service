export const appointmentFields = ['姓名', '手机号', '城市', '面试日期', '面试时间', '面试地址']

export function insertTemplateField(text: string, start: number, end: number, field: string) {
  const token = `{${field}}`
  return { text: text.slice(0, start) + token + text.slice(end), caret: start + token.length }
}
