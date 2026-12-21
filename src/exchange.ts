import type { ChartTicket } from './ticket.ts'
export type Position = {
  side: 'LONG' | 'SHORT'
  quantity: number
  entryPrice: number
  leverage: number | null
  marginMode: 'ISOLATED' | 'CROSS'
  unrealizedPnl: number
}
export type Order = {
  id: string
  side: 'BUY' | 'SELL' | null
  kind: 'LIMIT' | 'TRIGGER' | 'REDUCE' | 'TP' | 'SL'
  price: number
  triggerPrice: number | null
  triggerRule: number | null
  orderType?: string
  timeInForce?: string
  triggerBasis?: number
  reduceOnly: boolean
  closeAll: boolean
  quantity: number
  filledQuantity: number
  remainingQuantity: number
  at: number
}
type Fill = {
  id: string
  orderId: string
  side: 'BUY' | 'SELL'
  price: number
  quantity: number
  closedQuantity: number | null
  fee: number | null
  at: number
}
export type History = {
  openedAt?: number
  id: string
  side: 'LONG' | 'SHORT'
  at: number
  pnl: number
  funding: number | null
  fee: number | null
  entryPrice: number | null
  exitPrice: number | null
  quantity: number | null
}
export const actions = {
  ORDER_CREATED: '주문 등록',
  ORDER_CANCELLED: '주문 취소',
  PARTIALLY_FILLED: '부분체결',
  FILLED: '체결',
  POSITION_UPDATED: '포지션 변경',
  POSITION_CLOSED: '포지션 종료',
}
export type ExchangeEvent = { id: string; at: number; type: keyof typeof actions }
export type ExchangeSnapshot = {
  readOnly?: boolean
  orderEnabled?: boolean
  setupPending?: string
  orderSetup?: { worker: boolean; server: boolean; paired: boolean; enabled: boolean; password: boolean }
  chartTickets?: ChartTicket[]
  gatePrice?: number | null
  gateLeverage?: number | null
  gateMode?: 'CROSS' | 'ISOLATED'
  account: {
    balance: number
    available: number
    equity: number
    positionMargin: number
    orderMargin: number
  }
  position: Position | null
  orders: Order[]
  fills: Fill[]
  history: History[]
  events: ExchangeEvent[]
  eventsPending: boolean
  syncedAt: number
  streaming: boolean
}

export function syncProblem(reason: unknown): string {
  if (typeof reason !== 'string') return ''
  const messages: Record<string, string> = {
    api_denied: 'EC2가 조회 서명을 거절했어요. 양쪽 PROXY_SECRET과 서버 시각을 확인해 주세요.',
    stale: 'EC2에 최신 Gate 계좌 정보가 없어요. Gate 동기화 상태를 확인해 주세요.',
    invalid_data: '계좌 응답 형식이 올바르지 않아 수치를 숨겼어요.',
    timeout: 'EC2 응답이 늦어 조회를 중단했어요.',
    vpc_binding: '계좌 서비스에 VPC 연결이 설정되지 않았어요.',
    vpc_error: 'Worker에서 EC2로 연결하지 못했어요.',
    worker_error: 'Worker에서 계좌 조회를 처리하지 못했어요.',
    client_timeout: '차트가 서버 응답을 기다리다 시간이 초과됐어요.',
    connection_refused: 'EC2 연결이 거절됐어요. VPC의 HTTP 포트와 API 실행 상태를 확인해 주세요.',
    dns_error: '터널에서 대상 주소를 찾지 못했어요. VPC 주소와 QUIC 연결을 확인해 주세요.',
  }
  if (Object.hasOwn(messages, reason)) return messages[reason] + ' (' + reason + ')'
  if (/^api_http_[1-5]\d\d$/.test(reason)) return '계좌 API 응답 오류 · HTTP ' + reason.slice(-3)
  if (/^(connection|destination|proxy|dns|tls|http)_[a-z_]{1,32}$|^rate_limited$/.test(reason))
    return 'VPC 연결 오류 · ' + reason
  return ''
}

// The summary is visible even when the Gate tab is closed. A partial snapshot
// must not break the chart or be mistaken for an empty position.
export function hasAccountSummary(data: ExchangeSnapshot | null | undefined) {
  const account = data?.account
  if (
    !account ||
    !data ||
    !Number.isSafeInteger(data.syncedAt) ||
    data.syncedAt <= 0 ||
    data.syncedAt > 8.64e15 ||
    !Array.isArray(data.orders) ||
    !Array.isArray(data.history) ||
    !Array.isArray(data.fills) ||
    !Array.isArray(data.events)
  ) {
    return false
  }
  if (
    ![
      account.balance,
      account.equity,
      account.available,
      account.positionMargin,
      account.orderMargin,
    ].every(Number.isFinite)
  )
    return false
  const p = data.position
  return (
    p === null ||
    (!!p &&
      (p.side === 'LONG' || p.side === 'SHORT') &&
      (p.marginMode === 'CROSS' || p.marginMode === 'ISOLATED') &&
      (p.leverage === null || Number.isFinite(p.leverage)) &&
      Number.isFinite(p.quantity) &&
      p.quantity > 0 &&
      Number.isFinite(p.entryPrice) &&
      Number.isFinite(p.unrealizedPnl))
  )
}
