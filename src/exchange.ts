import type { Trade } from './scenario.ts'

export type Position = {
  side: 'LONG' | 'SHORT'
  quantity: number
  entryPrice: number
  leverage: number | null
  marginMode: 'ISOLATED' | 'CROSS'
  unrealizedPnl: number
}
type Order = {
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
type History = {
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
export type ExchangeDisplay = { visible: boolean; revision: number }
export type RiskDefault = { percent: number; revision: number }
export const defaultRisk = 3
export const validRisk = (value: unknown): value is number =>
  typeof value === 'number' && value >= 0.1 && value <= 5
export function isRiskDefault(value: unknown): value is RiskDefault {
  if (!value || typeof value !== 'object') return false
  const { percent, revision } = value as Partial<RiskDefault>
  return validRisk(percent) && Number.isSafeInteger(revision) && Number(revision) >= 0
}

export type ExchangeSnapshot = {
  display?: ExchangeDisplay
  risk?: RiskDefault
  canTrade?: boolean
  trading?: { active: Run | null; journal: RecordEntry[] }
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

// Only compare a one-way position with a matching plan. Never infer ownership
// of an order from its price or modify the recorded plan from this estimate.
export function comparePlan(data: ExchangeSnapshot, trade: Trade) {
  const { position: pos, orders, account } = data
  const buy = trade.side === 'LONG'
  const pending = orders.filter(
    (o) =>
      !o.reduceOnly &&
      o.kind === 'LIMIT' &&
      o.side === (buy ? 'BUY' : 'SELL') &&
      o.price >= trade.low &&
      o.price <= trade.high,
  )
  const left = pending.reduce((v, o) => v + o.remainingQuantity, 0)
  const opposite = pos && pos.side !== trade.side
  const quantity = opposite ? 0 : (pos?.quantity ?? 0)
  const total = quantity + left
  const cost = pending.reduce(
    (v, o) => v + o.price * o.remainingQuantity,
    quantity * (pos?.entryPrice ?? 0),
  )
  const direction = buy ? 1 : -1
  const atStop = (cost: number, qty: number) => Math.max(0, direction * (cost - trade.sl * qty))
  const currentLoss = atStop(quantity * (pos?.entryPrice ?? 0), quantity)
  const allLoss = atStop(cost, total)
  const limit = account.equity > 0 ? (account.equity * trade.risk) / 100 : null
  return {
    opposite,
    quantity,
    total,
    left,
    average: total ? cost / total : null,
    currentLoss,
    allLoss,
    limit,
  }
}

// Only these fields may affect a live order. Notes and chart drawings remain editable.
export function orderPlan(t: Trade) {
  const { id, side, low, high, tp, sl, risk, cancel, trigger, stage } = t
  return { id, side, low, high, tp, sl, risk, cancel, trigger, stage }
}

export type GridSettings = { count: number; leverage: number; shape: 'flat' | 'up' | 'down' }
export type Quote = {
  orders: { price: string; size: string; quantity: number }[]
  bestPrice: number
  immediateCount: number
  immediateQuantity: number
  quantity: number
  average: number
  margin: number
  loss: number
  profit: number
  equity: number
  riskLimit: number
  marginLimit: number
  mode: 'CROSS' | 'ISOLATED'
  previousLeverage: number
  feeBps: number
  slipBps: number
}
export type GuardStatus = 'waiting' | 'checking' | 'confirmed' | 'triggered' | 'unknown' | 'error'
export type Run = {
  stage: string
  pendingClose?: string
  ticket: string
  revision: number
  plan: ReturnType<typeof orderPlan>
  settings: GridSettings
  quote: Quote
  open: string[]
  held: number
  protected: boolean
  protection?: Record<'TP' | 'SL', GuardStatus>
  guardErrors?: Partial<Record<'TP' | 'SL', string>>
  retryGuards?: ('TP' | 'SL')[]
  warning?: string
  stopping?: string
  failed: number[]
}
export type RecordEntry = {
  guardErrors?: Run['guardErrors']
  ticket: string
  planId: string
  ended: number
  cause: string
  stage: string
  average: number
  loss: number
  profit: number
  result?: History
}
