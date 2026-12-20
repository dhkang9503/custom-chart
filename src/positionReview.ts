import type { ExchangeSnapshot, History } from './exchange.ts'
import type { JournalItem } from './journal.ts'

type Fill = ExchangeSnapshot['fills'][number]
export type FinalExit = { at: number; price: number; quantity: number }
const units = (q: number) => Math.round(q * 1e8)

// Gate's position summary averages all reductions. Match the position's
// complete closing volume before attributing any fills to its final order.
export function finalOrder(h: History, fills: Fill[]): FinalExit | undefined {
  const start = h.openedAt
  if (!start || !h.quantity || h.quantity <= 0 || !fills.length) return
  const side = h.side === 'LONG' ? 'SELL' : 'BUY'
  // Position history can have whole seconds while individual fills have ms.
  const end = h.at % 1000 === 0 ? h.at + 999 : h.at
  const exits = fills.filter(f => f.side === side && f.at >= start && f.at <= end)
    .sort((a, b) => b.at - a.at)
  const last = exits[0]
  if (!last?.orderId || Math.abs(last.at - h.at) >= 1000) return
  let total = 0, cost = 0, size = 0, value = 0
  for (const f of exits) {
    // A reversal can close one position and open the other in one fill.
    const q = units(f.closedQuantity || f.quantity)
    if (!Number.isSafeInteger(q) || q <= 0 || !Number.isFinite(f.quantity) || q > units(f.quantity) || !(f.price > 0)) return
    total += q
    cost += q * f.price
    if (f.orderId === last.orderId) {
      size += q
      value += q * f.price
    } else if (f.at === last.at) return // two closing orders with no reliable ordering
  }
  if (total !== units(h.quantity) || !Number.isFinite(cost)) return
  if (h.exitPrice && Math.abs(cost / total - h.exitPrice) > 0.11) return
  return { at: last.at, price: value / size, quantity: size / 1e8 }
}

// Keep executed prices separate from protective order triggers and plan prices.
export function exitReview(item: JournalItem) {
  const h = item.closed
  if (!h || item.paper) return
  const final = item.finalExit
  const price = final?.price ?? h.exitPrice
  const entry = h.entryPrice ?? item.observed?.entry
  const change = entry && price ? (price - entry) * (h.side === 'LONG' ? 1 : -1) : 0
  const name = !final ? '평균 종료' : change > 0 ? '익절 체결' : change < 0 ? '손절 체결' : '종료 체결'
  const split = !!(final && h.quantity && units(final.quantity) < units(h.quantity))
  return {
    price, split,
    levels: change < 0
      ? { stop: price ?? undefined, target: item.observed?.target }
      : { target: price ?? undefined, stop: item.observed?.stop },
    labels: change < 0 ? { stop: name, target: '초기 TP' } : { target: name, stop: '초기 SL' },
  }
}
