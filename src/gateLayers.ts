import type { ExchangeSnapshot, Order, Position } from './exchange.ts'

export const layerNames = {
  position: '포지션',
  tp: '익절',
  sl: '손절',
  open: '미체결',
  fills: '과거 체결',
}
export type Layer = keyof typeof layerNames
export type Overlay = ExchangeSnapshot & { hidden: Layer[] }
export const protective = (o: Order) => o.kind === 'TP' || o.kind === 'SL'
export const orderPrice = (o: Order) => o.triggerPrice ?? o.price
export const quantityText = (q: number) => q.toLocaleString('en-US', { maximumFractionDigits: 8 })
export const orderTint = (o: Order) =>
  o.kind === 'TP' ? '#50e2ac' : o.kind === 'SL' ? '#ff7188' :
  o.side === 'BUY' ? '#ca9aff' : o.side === 'SELL' ? '#ffb25e' : '#c7d1e1'

export function orderName(o: Order, position: Position | null) {
  if (!protective(o)) {
    const side = o.side === 'SELL' ? '매도' : o.side === 'BUY' ? '매수' : ''
    return (o.kind === 'REDUCE' ? '감축 ' : o.kind === 'TRIGGER' ? '조건부 ' : '') + (side || '주문')
  }
  const sameSide = position && o.side === (position.side === 'SHORT' ? 'BUY' : 'SELL')
  const percent = sameSide && o.remainingQuantity > 0 && o.remainingQuantity <= position.quantity
    ? ' ' + Number((100 * o.remainingQuantity / position.quantity).toFixed(1)) + '%' : ''
  return o.kind + (o.closeAll ? ' 전체' : o.remainingQuantity > 0 ? ' 부분' + percent : ' 수량 미확인')
}

export type OrderGroup = { orders: Order[]; high: number; low: number; quantity: number }

// Both the canvas and the compact order strip use the same visible groups.
export function chartOrders(exchange: Overlay, y: (price: number) => number, height: number) {
  const groups = groupOrders(exchange.orders.filter(o =>
    !exchange.hidden.includes(o.kind === 'TP' ? 'tp' : o.kind === 'SL' ? 'sl' : 'open')
  ), y)
  return groups.filter(g => protective(g.orders[0]) || (y(g.low) >= 0 && y(g.high) <= height))
    .sort((a,b) => Number(protective(a.orders[0])) - Number(protective(b.orders[0])))
}

// Only combine neighboring labels with the same intent. The scale is measured
// in CSS pixels, so resizing a pane or zooming vertically also recalculates it.
export function groupOrders(orders: Order[], y: (price: number) => number, gap = 23) {
  const groups: OrderGroup[] = []
  const last = new Map<string, OrderGroup>()
  const sorted = orders.filter(o => Number.isFinite(orderPrice(o)) && orderPrice(o) > 0)
    .sort((a, b) => orderPrice(b) - orderPrice(a))
  for (const o of sorted) {
    const p = orderPrice(o)
    const key = [o.side, o.kind, o.reduceOnly, o.closeAll, o.triggerRule].join('/')
    let group = last.get(key)
    if (!group || protective(o) || Math.abs(y(p) - y(group.low)) >= gap) {
      group = { orders: [], high: p, low: p, quantity: 0 }
      groups.push(group)
      last.set(key, group)
    }
    group.low = p
    group.quantity = Number((group.quantity + o.remainingQuantity).toFixed(8))
    group.orders.push(o)
  }
  return groups
}
