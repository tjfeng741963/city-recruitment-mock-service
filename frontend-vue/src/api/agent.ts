import http from './http'
import type { AgentDevice, Factory, OkResult, PageQuery, PageResult, ServicePosition } from './types'
import type { ConfigSyncEvidence } from '../components/agent/config-sync-view'

export interface OpeningRecontact {
  eligible: boolean
  opening_version: string
  device_code: string
  enabled: boolean
  wait_minutes: number
  message: string
}

export type ReplyProvider = 'agent' | 'dify'
export interface ReplyModeStatus {
  id: string
  phase: 'idle' | 'waiting' | 'applying' | 'completed' | 'cancelled'
  effective: ReplyProvider
  target: ReplyProvider
  supported: boolean
  client_connected: boolean
  client_ready: boolean
  started_at: number | null
  updated_at: number | null
  issue: string
  rollback: boolean
  elapsed_seconds: number
}

/** ---------- 坐席设备 ---------- */
export interface AgentDeviceFactory {
  id: number
  name: string
  city_name?: string
  [key: string]: unknown
}

export interface ReceptionSummary {
  bound_tail: string
  block: {reason: 'identity_conflict' | 'recipient_picker_open'; observed_tail: string; seconds: number} | null
  queue: {customers: number; contacts: number; review: number; wait_seconds: number | null} | null
  queue_issue: string
  last_outbound_at: string | null
}

export interface AgentDeviceItem extends AgentDevice {
  reception?: ReceptionSummary
  is_enabled?: boolean
  cloud_assignment?: CloudAgentAssignment
  windows_runtime?: { connected: boolean; wecom_available: boolean; reply_ready: boolean; reason: string;
    sync: 'unknown' | 'current' | 'catching_up' | 'error'; backlog: number }
  bridge_state?: 'online' | 'offline' | 'scanning'
  last_heartbeat_at?: string | null
  /** 客户端上报的安装版本（git commit）；空串表示旧版客户端还没上报 */
  client_commit?: string
  reply_provider?: 'agent' | 'dify'
  factory_ids?: number[]
  factories?: AgentDeviceFactory[]
  position_id?: number | null
  group_chat?: string
  appointment_dispatch_enabled?: boolean
  appointment_remark_template?: string
  appointment_notice_template?: string
  appointment_group_template?: string
  queue_depth?: number
  client_queue_depth?: number
  client_queue_stale?: boolean
  queue_stale?: string
  last_online?: string
  last_offline?: string
  created_at?: string
  device_name?: string
}

export interface CloudAgentAssignment {
  state: 'available' | 'unavailable' | 'requested' | 'assigning' | 'waiting' | 'connected'
}

export interface CloudAgentMachine { code: string; name: string }

export interface DeviceGroup {
  conv_id?: string
  selectable?: boolean
  id?: number | string
  name?: string
  chat_id?: string
  member_count?: number
  [key: string]: unknown
}

export interface LoginQrResult {
  available: boolean
  login_status?: "logged_in" | "waiting_for_scan" | "waiting_for_qr" | "qr_expired" | "disconnected" | "device_disabled" | "authorization_failed"
  image?: string
  width?: number
  height?: number
  captured_at?: string
  verification_status?: LoginVerificationStatus
  /** 最近一条「刷新二维码」指令的结果；失败时带客户端上报的原因 */
  last_refresh?: { status: string; error?: string; at?: string } | null
}

export type LoginVerificationStatus = 'pending' | 'received' | 'expired' | 'unconfirmed'

export interface WorkflowResult {
  items: Array<Record<string, unknown>>
  total: number
  [key: string]: unknown
}

export const devicesApi = {
  list: (params: PageQuery = {}) => http.get<{ items: AgentDeviceItem[]; server_commit?: string }>('/api/v1/agent/devices', { params }),
  requestCloudAgent: (code: string) =>
    http.post<CloudAgentAssignment>(`/api/v1/agent/cloud-agent/${encodeURIComponent(code)}`),
  cloudAgentMachines: () => http.get<{ items: CloudAgentMachine[] }>('/api/v1/agent/cloud-agent/machines'),
  assignCloudAgent: (code: string, machine_code: string) =>
    http.put<CloudAgentAssignment>(`/api/v1/agent/cloud-agent/${encodeURIComponent(code)}`, { machine_code }),
  create: (payload: Record<string, unknown>) => http.post<AgentDeviceItem>('/api/v1/agent/devices', payload),
  update: (id: number | string, payload: Record<string, unknown>) =>
    http.put<AgentDeviceItem>(`/api/v1/agent/devices/${id}`, payload),
  remove: (id: number | string) => http.delete<OkResult>(`/api/v1/agent/devices/${id}`),
  groups: (code: string) =>
    http.get<{ items: DeviceGroup[]; sync_state?: 'waiting' | 'synced' | 'stale' | 'legacy'; synced_at?: string | null }>(
      `/api/v1/agent/devices/${encodeURIComponent(code)}/groups`),
  loginQr: (code: string, signal?: AbortSignal) =>
    http.get<LoginQrResult>(`/api/v1/agent/devices/${encodeURIComponent(code)}/login-qr`, { signal, timeout: 5000 }),
  // 让客户端点登录窗的「刷新」并立即重传二维码（服务端写一条 refresh_login_qr 指令）
  refreshLoginQr: (code: string) =>
    http.post<{ queued: boolean; command_id: string; deduped: boolean }>(
      `/api/v1/agent/devices/${encodeURIComponent(code)}/login-qr/refresh`,
      {},
      { timeout: 8000 },
    ),
  verifyCodePost: (code: string, payload: { code: string }) =>
    http.post<{ ok: boolean; verification_status: 'pending' }>(
      `/api/v1/agent/devices/${encodeURIComponent(code)}/verify-code`,
      payload,
    ),
  replyMode: (code: string, signal?: AbortSignal) =>
    http.get<ReplyModeStatus>('/api/v1/agent/devices/' + encodeURIComponent(code) + '/reply-mode', { signal, timeout: 6000 }),
  requestReplyMode: (code: string, data: { provider: ReplyProvider; id: string } | { cancel: true; id: string }) =>
    http.post<ReplyModeStatus>('/api/v1/agent/devices/' + encodeURIComponent(code) + '/reply-mode', data, { timeout: 6000 }),
  clearUnread: (id: number | string) =>
    http.post<OkResult>(`/api/v1/agent/device/${id}/clear-unread`),
  workflowGet: (id: number | string) =>
    http.get<WorkflowResult>(`/api/v1/agent/device/${id}/workflow`),
  workflowPut: (id: number | string, payload: Record<string, unknown>) =>
    http.put<Record<string, unknown>>(`/api/v1/agent/device/${id}/workflow`, payload),
  workflowDelete: (id: number | string) =>
    http.delete<OkResult>(`/api/v1/agent/device/${id}/workflow`),
  /** 设备表单的工厂多选选项（基础配置域接口，仅在坐席域内聚合使用） */
  factoryOptions: () =>
    http.get<PageResult<Factory>>('/api/v1/factories', { params: { page: 1, page_size: 1000 } }),
  positionOptions: () =>
    http.get<PageResult<ServicePosition>>('/api/v1/service-positions', { params: { page: 1, page_size: 1000 } }),
}

/** ---------- 会话与消息 ---------- */
export interface RecipientBinding {
  status: 'conflict' | 'awaiting' | 'verified' | 'needs_confirmation'
  remark: string
}

export interface AgentConversation {
  id: number
  device_code: string
  customer_id: number
  nickname: string
  state: string
  recruit_status: string
  takeover: number | boolean
  unread: number
  city: string
  district: string
  last_msg: string
  last_msg_at: string
  created_at?: string
  updated_at?: string
  name?: string
  phone?: string
  remark?: string
  factory_name?: string
  interview_date?: string
  interview_time?: string
  is_old_friend?: boolean
  external_conversation_id?: string
  /** 会话所属企微账号；老客户名单按账号 + 名单行 id 更新 */
  account_id?: string
  /** 回复归属标签与原因，后端统一判定后下发 */
  reply_owner?: string
  reply_owner_reason?: string
  /** 老客户名单行 id；有值时前端直接按 id 改回复设置，不再按昵称反查 */
  old_customer_member_id?: number
  recipient_binding?: RecipientBinding
  [key: string]: unknown
}

export interface AgentMessage {
  id: number
  device_code: string
  customer_id: number
  direction: 'inbound' | 'outbound' | string
  content: string
  status: string
  created_at: string
  role: 'customer' | 'agent' | string
  content_type?: string
  dedup_original?: string
  send_error?: string | null
  [key: string]: unknown
}

export type SendAttachment = { kind: 'location' | 'image'; id: number }
export type SendOption = SendAttachment & { name: string; address?: string; position_name?: string }

export interface ConversationListResult {
  items: AgentConversation[]
  total_unread?: number
}

export interface MessageListResult {
  items: AgentMessage[]
  takeover?: boolean
  recontact?: { status: string; reason: string; due_at: number | null; round: number | null }
}

export const conversationsApi = {
  list: (params: PageQuery = {}, signal?: AbortSignal) =>
    http.get<ConversationListResult>('/api/v1/agent/conversations', { params, signal }),
  messages: (params: PageQuery = {}) =>
    http.get<MessageListResult>('/api/v1/agent/messages', { params }),
  issueRecipientRemark: (deviceCode: string, customerId: number) =>
    http.post<RecipientBinding>(`/api/v1/agent/conversations/${customerId}/recipient-binding`, {}, {
      params: { device_code: deviceCode },
    }),
  /** 让客户端把备注写进企微：入队 kind=set_remark，由 Win 端点 UI 执行并回读确认 */
  applyRecipientRemark: (
    deviceCode: string,
    payload: { name: string; remark: string; conversation_id?: string },
  ) =>
    http.post<{ queued: boolean; command_id: string }>(
      `/api/v1/agent/devices/${encodeURIComponent(deviceCode)}/remark`,
      payload,
    ),
  sendOptions: (deviceCode: string, customerId: number | string) =>
    http.get<{ items: SendOption[] }>(`/api/v1/agent/conversations/${customerId}/send-options`, { params: { device_code: deviceCode } }),
  sendMessage: async (deviceCode: string, customerId: number | string, content: string, key: string, attachment?: SendAttachment) => {
      const { data } = await http.post<{ status: string; commands?: { status: string }[] }>(
        `/api/v1/agent/conversations/${customerId}/send`,
        { device_code: deviceCode, content, attachment },
        { headers: { 'Idempotency-Key': key } },
      )
      return data
  },
  takeover: (deviceCode: string, customerId: number | string, takeover: boolean) =>
    http.post<{ success: boolean; takeover: boolean }>('/api/v1/agent/takeover', {
      device_code: deviceCode,
      customer_id: Number(customerId),
      takeover,
    }),
  restart: (customerId: number | string, deviceCode: string) =>
    http.put<Record<string, unknown>>(`/api/v1/agent/conversations/${customerId}/restart`, {}, {
      params: { device_code: deviceCode },
    }),
  resetDisqualified: (customerId: number | string, deviceCode: string) =>
    http.put<Record<string, unknown>>(
      `/api/v1/agent/conversations/${customerId}/reset-disqualified`,
      {},
      { params: { device_code: deviceCode } },
    ),
  manualReply: (payload: Record<string, unknown>) =>
    http.post<Record<string, unknown>>('/api/v1/agent/manual-reply', payload),
}

/** ---------- 面试登记 / 归档 ---------- */
export interface ArchiveRecord {
  session_key: string
  customer_nickname: string
  device_code: string
  group_chat: string
  name: string
  phone: string
  /** 备注 = 群里认人的微信名称；空则用 customer_nickname */
  remark?: string
  city: string
  interview_date: string
  interview_time: string
  interview_confirmed: boolean
  arrival_status: string
  notify_status: string
  updated_at: string
  [key: string]: unknown
}

export interface ArchiveFollowupSummary {
  intent: string | null
  discussed: string | null
  experience: string | null
  next_question: string | null
  quote: string | null
}

export const archiveApi = {
  list: (params: PageQuery = {}) =>
    http.get<{ items: ArchiveRecord[] }>('/api/v1/agent/archive/list', { params }),
  detail: (params: PageQuery = {}) =>
    http.get<Record<string, unknown>>('/api/v1/agent/archive', { params }),
  manual: (payload: Record<string, unknown>) =>
    http.post<Record<string, unknown>>('/api/v1/agent/archive/manual', payload),
  followupSummary: (key: string) =>
    http.post<ArchiveFollowupSummary>(
      `/api/v1/agent/archive/${encodeURIComponent(key)}/followup-summary`, undefined, { timeout: 60000 },
    ),
  setArrival: (key: string, arrival: string) =>
    http.put<Record<string, unknown>>(
      `/api/v1/agent/archive/${encodeURIComponent(key)}/arrival`,
      { arrival_status: arrival },
    ),
  /** 备注 = 群通知里姓名后面那段微信名称，只影响之后的群通知 */
  setRemark: (key: string, remark: string) =>
    http.put<{ ok: boolean; remark: string }>(
      `/api/v1/agent/archive/${encodeURIComponent(key)}/remark`,
      { remark },
    ),
  markCandidate: (id: number | string, payload: Record<string, unknown>) =>
    http.post<Record<string, unknown>>(`/api/v1/agent/candidates/${id}/mark`, payload),
}

/** ---------- 明确 404 的旧接口：仅保留封装，页面做降级提示，不发起请求 ---------- */
export const candidatesApi = {
  list: (params: PageQuery = {}) =>
    http.get<PageResult<Record<string, unknown>>>('/api/v1/agent/candidates', { params }),
}

export const oldFriendsApi = {
  list: (params: PageQuery = {}) =>
    http.get<PageResult<Record<string, unknown>>>('/api/v1/agent/old-friends', { params }),
}

/** ---------- 开场白 / 人设 / 聊天 ---------- */
export interface AgentFlowPart {
  kind: 'text' | 'image' | 'video' | 'favorite_location' | string
  location_link_enabled?: boolean
  body?: string
  media_name?: string
  interview_point?: string
  location?: { lng: number; lat: number; name: string; address: string }
  delay_before_ms?: number
  delay_ms?: number
  opening_id?: number
}

export interface AgentFlowNode {
  node_key: string
  node_type: 'text' | 'image' | 'video' | 'followup' | 'branch' | 'end' | string
  title?: string
  body?: string
  parts?: AgentFlowPart[]
  await_reply?: boolean
  wait_minutes?: number
  max_times?: number
  status?: string
  [key: string]: unknown
}

export interface AgentFlowEdge {
  from_key: string
  to_key: string
  trigger: string
  condition_value?: string
  priority?: number
  [key: string]: unknown
}

export interface AgentFlow {
  position_id: number
  version: number
  status: 'disabled' | 'enabled' | string
  entry_key: string
  canvas?: Record<string, unknown>
  nodes: AgentFlowNode[]
  edges: AgentFlowEdge[]
  shared_opening?: string[]
  [key: string]: unknown
}

export interface FlowStateSummary {
  position_id: number
  flow_version: number
  node_key: string
  phase: string
  count: number
  updated_at: string
}

export interface AgentExecutionTrace {
  trace_id: string
  session_key: string
  device_code: string
  customer_id: number
  position_id: number
  engine: string
  flow_version: number
  flow_status: string
  stage: string
  node_key: string
  request_text: string
  facts: Record<string, unknown>
  fact_sources: Record<string, Record<string, unknown>>
  scripts: Array<Record<string, unknown>>
  status: string
  error_code: string
  error_message: string
  model: string
  usage: Record<string, unknown>
  latency_ms: number
  reply: Record<string, unknown>
  created_at: string
  updated_at: string
  delivery_status: string
  delivery_message_id: string
  delivery_detail: string
  delivery_at: string
}

export const agentApi = {
  persona: () => http.get<Record<string, unknown>>('/api/v1/agent-persona'),
  personaGet: (positionId: number | string) =>
    http.get<{ persona?: { content?: string; status?: string }; openings?: Record<string, unknown>[]; opening_version?: string; opening_revision?: string; shared_opening?: boolean }>(
      '/api/v1/agent-persona',
      { params: { position_id: positionId } },
    ),
  personaSave: (payload: Record<string, unknown>) =>
    http.put<Record<string, unknown>>('/api/v1/agent-persona', payload),
  openings: () =>
    http.get<{ items?: Record<string, unknown>[] } | Record<string, unknown>[]>(
      '/api/v1/agent/opening',
    ),
  createOpening: (payload: Record<string, unknown>) =>
    http.post<Record<string, unknown>>('/api/v1/agent-opening', payload),
  updateOpening: (id: number | string, payload: Record<string, unknown>) =>
    http.put<Record<string, unknown>>(`/api/v1/agent-opening/${id}`, payload),
  removeOpening: (id: number | string, revision?: string) =>
    http.delete<OkResult>(`/api/v1/agent-opening/${id}`, { params: { revision } }),
  removeOpenings: (payload: { position_id: number; ids: number[]; revision: string }) =>
    http.post<{ deleted_count: number; items: Record<string, unknown>[]; opening_revision: string }>(
      '/api/v1/agent-opening/batch-delete', payload,
    ),
  reorderOpenings: (payload: Record<string, unknown>) =>
    http.post<OkResult>('/api/v1/agent-opening/reorder', payload),
  flowGet: (positionId: number | string) =>
    http.get<AgentFlow>(`/api/v1/agent-flow`, { params: { position_id: positionId } }),
  openingRecontactGet: (positionId: number) =>
    http.get<OpeningRecontact>('/api/v1/agent-flow/opening-recontact', { params: { position_id: positionId } }),
  openingRecontactSave: (positionId: number, settings: OpeningRecontact) =>
    http.put<OpeningRecontact>('/api/v1/agent-flow/opening-recontact', { ...settings, position_id: positionId }),
  flowMigrate: (positionId: number | string) =>
    http.post<AgentFlow>('/api/v1/agent-flow/migrate', { position_id: positionId }),
  flowSave: (payload: AgentFlow, options?: { usePositionOpening: boolean; createSharedOpening: boolean; openingVersion: string | null }) =>
    http.put<AgentFlow>('/api/v1/agent-flow', { ...payload, use_position_opening: options?.usePositionOpening,
      create_shared_opening: options?.createSharedOpening, opening_version: options?.openingVersion }),
  configSync: (deviceCode: string) =>
    http.get<ConfigSyncEvidence>('/api/v1/agent/config-sync', { params: { device_code: deviceCode } }),
  flowStateSummary: (deviceCode: string) =>
    http.get<{ device_code: string; items: FlowStateSummary[] }>('/api/v1/agent/state', {
      params: { device_code: deviceCode, summary: 1 },
    }),
  logOpening: (payload: Record<string, unknown>) =>
    http.post<OkResult>('/api/v1/agent/opening/log', payload),
  chat: (payload: Record<string, unknown>, signal?: AbortSignal) =>
    http.post<Record<string, unknown>>('/api/v1/agent/chat', payload, { signal }),
  difyPreview: (payload: { position_id: number; text: string; dry?: true; session_key?: string }, signal?: AbortSignal) =>
    http.post<{
      ok: boolean
      code?: string
      error?: string
      inputs?: { position_data: string }
      favorite_location_preview?: import('../components/agent/favorite-location-preview').FavoriteLocationPreview
      location_card?: { name: string; address: string; lng: number; lat: number }
      reply?: { messages: Array<{content: string; type?: string; name?: string}>; faq?: { id: number; question: string } }
      latency_ms?: number
    }>('/api/v1/dify/preview', payload, { timeout: 40000, signal }),
  executionTraces: (params: PageQuery = {}) =>
    http.get<{ items: AgentExecutionTrace[]; total: number }>('/api/v1/agent/execution-traces', { params }),
  context: (params: PageQuery = {}) =>
    http.get<Record<string, unknown>>('/api/v1/agent/context', { params }),
  reminderTasks: (params: PageQuery = {}) =>
    http.get<PageResult<Record<string, unknown>>>('/api/v1/agent/reminder-tasks', { params }),
  metrics: (params: PageQuery = {}) =>
    http.get<Record<string, unknown>>('/api/v1/agent/report/metrics', { params }),
  agentCities: () => http.get<Record<string, unknown>>('/api/v1/agent/cities'),
  followupRun: (payload: Record<string, unknown> = {}) =>
    http.post<Record<string, unknown>>('/api/v1/agent/followup/run', payload),
  statusDashboard: (params: PageQuery = {}) =>
    http.get<Record<string, unknown>>('/api/v1/agent/status/dashboard', { params }),
}

/** SSE 地址：EventSource 不能带 Authorization，用 query token */
export function streamUrl(token: string): string {
  return `/api/v1/agent/stream?token=${encodeURIComponent(token)}`
}
