import http from './http'

export type RecontactKind = 'text' | 'image' | 'video' | 'location'
export type RecontactStage = 'work_location' | 'interview_invite'
export type RecontactTime = number | string | null
export type RecontactResolution = 'sent' | 'not_sent' | 'cancel'
export type RecontactIntent = 'low' | 'do_not_contact' | 'unclassified'

export interface RecontactPart {
  kind: RecontactKind
  value: string
  delay_ms: number
}

export interface RecontactRule {
  position_id: number
  stage: RecontactStage
  enabled: boolean
  wait_minutes: number
  start_minute: number
  end_minute: number
  parts: RecontactPart[]
  second_round?: { wait_minutes: number; parts: RecontactPart[] } | null
  schedule?: InterviewSchedule | null
}

export interface InterviewSchedule {
  rounds: {enabled: boolean; mode: 'after' | 'next_day'; wait_minutes: number; text: string}[]
  min_gap_minutes: number
  expiry_minutes: number
}

export interface RecontactTemplate {
  id: number
  position_id: number
  name: string
  parts: RecontactPart[]
}

export interface RecontactDevice {
  code: string
  name: string
  position_ids?: number[]
  recontact_enabled?: boolean
  recontact_account_ready?: boolean
  interview_followup_ready?: boolean
}

export interface RecontactOptions {
  positions: { id: number; name: string }[]
  devices: RecontactDevice[]
  can_edit_rules?: boolean
  assets: { name: string; kind: 'image' | 'video'; position_id: number }[]
  locations: { position_id: number; key: string; name: string; address: string; mappable: boolean }[]
}

export interface RecontactCandidate {
  id: number
  customer_id: number
  position_id: number
  device_code: string
  nickname: string
  last_contact_at: RecontactTime
  reason: string
  intent: RecontactIntent
  intent_evidence: string
}

export interface RecontactPreview {
  token: string
  items: (Pick<RecontactCandidate, 'id' | 'position_id' | 'device_code' | 'nickname' | 'reason'> & {
    parts: RecontactPart[]
  })[]
}

export interface RecontactJob {
  id: number
  device_code: string
  customer_id: number
  conversation_id: number
  nickname: string
  position_id: number
  source: string
  stage?: string
  status: string
  revision: number
  editable: boolean
  due_at: RecontactTime
  reason: string
  next_round?: number | null
  overdue_since?: number | null
  steps: {
    seq: number
    kind: RecontactKind
    content: string
    status: string
    reason: string
    due_at: RecontactTime
    confirmed_at: RecontactTime
    round?: number
  }[]
}

type RecontactFilters = { position_id?: number; device_code?: string }

const base = '/api/v1/recontact'
export interface InterviewReminder {enabled:boolean;send_minute:number;template:string}

export const recontactApi = {
  interviewReminder: (position: number) => http.get<{item:InterviewReminder}>(`${base}/interview-reminders/${position}`),
  saveInterviewReminder: (position: number, reminder: InterviewReminder) => http.put<{item:InterviewReminder}>(`${base}/interview-reminders/${position}`,reminder),
  options: () => http.get<RecontactOptions>(`${base}/options`),
  setAccountEnabled: (code: string, enabled: boolean) =>
    http.put<{ enabled: boolean }>(`${base}/devices/${encodeURIComponent(code)}`, { enabled }),
  rules: (position_id: number) =>
    http.get<{ items: RecontactRule[] }>(`${base}/rules`, { params: { position_id } }),
  saveRule: ({ position_id, stage, ...rule }: RecontactRule) =>
    http.put<{ item: RecontactRule }>(`${base}/rules/${position_id}/${stage}`, rule),
  templates: (position_id?: number) =>
    http.get<{ items: RecontactTemplate[] }>(`${base}/templates`, { params: { position_id } }),
  saveTemplate: ({ id, ...template }: RecontactTemplate) =>
    id
      ? http.put<{ item: RecontactTemplate }>(`${base}/templates/${id}`, template)
      : http.post<{ item: RecontactTemplate }>(`${base}/templates`, template),
  candidates: (params: RecontactFilters & { days: number; intent?: RecontactIntent }) =>
    http.get<{ items: RecontactCandidate[] }>(`${base}/candidates`, { params }),
  preview: (conversation_ids: number[], template_ids: Record<number, number>, days: number) =>
    http.post<RecontactPreview>(`${base}/batches/preview`, { conversation_ids, template_ids, days }),
  send: (token: string) =>
    http.post<{ created: number; skipped: { id: number; reason: string }[] }>(`${base}/batches`, { token }),
  jobs: (params: RecontactFilters & { status?: string; q?: string }) =>
    http.get<{ items: RecontactJob[] }>(`${base}/jobs`, { params }),
  review: (id: number, resolution: RecontactResolution) =>
    http.post(`${base}/jobs/${id}/review`, { resolution }),
  manage: (id: number, payload: { action:'edit'|'pause'|'resume'; revision:number; steps?:{seq:number;due_at:number;text:string}[] }) =>
    http.patch(`${base}/jobs/${id}`, payload),
}
