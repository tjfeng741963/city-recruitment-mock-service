import http from './http'

export type QueueStatus = 'queued' | 'claimed' | 'failed' | 'unknown'

export interface QueueItem {
  id: string
  kind: string
  status: QueueStatus
  customer_id: number | null
  nickname: string
  contact_id: string
  content_preview: string
  /** 毫秒时间戳 */
  created_at: number
  /** 毫秒时间戳，0 表示没有租约 */
  lease_until: number
  retry_count: number
  /** 空字符串表示客户端没回传原因 */
  error: string
}

export interface QueueCounts {
  queued: number
  claimed: number
  failed: number
  unknown: number
}

export interface QueueList {
  total: number
  counts: QueueCounts
  items: QueueItem[]
}

export interface QueueQuery {
  status?: string
  kind?: string
  page?: number
  page_size?: number
  /** 毫秒时间戳，只返回该时刻之后入队的指令；不传则不过滤 */
  since?: number
}

export interface PendingItem {
  conv_id: string
  nickname: string
  preview: string
  /** 秒级时间戳（客户端口径） */
  queued_at: number
  error: string
}

export interface PendingSnapshot {
  items: PendingItem[]
  captured_at: number
}

const path = (code: string) => `/api/v1/agent/devices/${encodeURIComponent(code)}`

export function getQueue(code: string, params: QueueQuery = {}) {
  return http.get<QueueList>(`${path(code)}/queue`, { params })
}

export function retryCommand(code: string, id: string) {
  return http.post<{ ok: boolean; id: string }>(
    `${path(code)}/queue/${encodeURIComponent(id)}/retry`,
  )
}

export function getPending(code: string) {
  return http.get<PendingSnapshot>(`${path(code)}/pending`)
}

export type ReplyQueueAction = 'top' | 'pause' | 'skip' | 'resume' | 'review_opening'
export interface ClientReplyItem {
  conv_id: string
  message_id: string
  version: string
  customer_id: number | null
  nickname: string
  preview: string
  reply_preview: string
  queued_at: number
  count: number
  state: string
  order: number
  priority: number
  error: string
  can_review_opening?: boolean
}
export interface ReplyControl {
  id: string
  nickname: string
  conv_id: string
  version: string
  action: ReplyQueueAction | 'reconcile_reply'
  status: string
  reason: string
  review_note?: string
  operator_id?: number
}
export interface ClientReplyQueue {
  supported: boolean
  stale: boolean
  account_id: string
  epoch: string
  captured_at: number
  received_at: number
  total: number
  executable: number
  truncated: boolean
  items: ClientReplyItem[]
  controls: ReplyControl[]
}
export function getClientReplyQueue(code: string) {
  return http.get<ClientReplyQueue>(`${path(code)}/reply-queue`)
}
export function controlClientReplyQueue(code: string, data: {
  account_id: string; epoch: string; conv_id: string; version: string; action: ReplyQueueAction
  verified_unsent?: boolean; review_note?: string
}) {
  return http.post<{ok: boolean; id: string; status: 'pending'}>(`${path(code)}/reply-queue/control`, data)
}
