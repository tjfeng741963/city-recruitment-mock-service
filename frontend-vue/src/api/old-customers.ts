import http from './http'

export interface OldCustomer {
  id: number
  nickname: string
  allowed: boolean
  customer_id: number | null
}

type OldCustomerList = {
  state: 'waiting' | 'saved'
  account_id?: string
  synced_at?: number
  total: number
  matched: number
  page_size?: number
  items: OldCustomer[]
}

const path = (code: string) => `/api/v1/agent/devices/${encodeURIComponent(code)}/old-customers`

export const oldCustomersApi = {
  list: (code: string, page: number, q: string) => http.get<OldCustomerList>(path(code), { params: { page, q } }),
  update: (code: string, account_id: string, ids: number[], allowed: boolean) =>
    http.put<{ ok: boolean; updated: number }>(path(code), { account_id, ids, allowed }),
}
