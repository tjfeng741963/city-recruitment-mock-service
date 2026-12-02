import http from './http'

export interface AiControlState {
  paused: boolean
  /** 毫秒时间戳；未暂停时为 null */
  paused_at: number | null
  /** 毫秒时间戳；从未恢复过为 null */
  resumed_at: number | null
  updated_by: string
  updated_at: number
}

export interface CatchupItem {
  customer_id: number
  nickname: string
  /** 群聊或异常会话可能没有外部会话键 */
  conversation_id: string | null
  last_inbound_at: string
  inbound_preview: string | null
  inbound_count: number
}

export interface CatchupResult {
  /** 暂停起点，毫秒时间戳；没有暂停记录时为 0 */
  since: number
  total: number
  items: CatchupItem[]
}

const path = (code: string) => `/api/v1/agent/devices/${encodeURIComponent(code)}`

export function getAiControl(code: string) {
  return http.get<AiControlState>(`${path(code)}/ai-control`)
}

export function setAiControl(code: string, paused: boolean) {
  return http.put<AiControlState>(`${path(code)}/ai-control`, { paused })
}

export function getCatchup(code: string) {
  return http.get<CatchupResult>(`${path(code)}/catchup`)
}
