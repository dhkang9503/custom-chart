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
export type ExchangeSnapshot = {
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
