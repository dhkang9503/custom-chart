import test from 'node:test'
import assert from 'node:assert/strict'
import { sizeTicket } from '../src/ticket.ts'
import { importGate, isItem, metrics } from '../src/journal.ts'

const plan = {
  entry: 45519,
  stop: 45411,
  target: 46853.4,
  leverage: 10,
  budget: 5,
  entryRate: 0.05,
  exitRate: 0.05,
  takerRate: 0.05,
}

test('Gate ticket floors basic margin before rounding contracts and fee estimates', () => {
  const r = sizeTicket(plan)
  assert.equal(r.rawMargin.toFixed(2), '147.94')
  assert.equal(r.marginLimit, 147)
  assert.equal(r.quantity, 0.0322)
  assert.equal(r.margin.toFixed(2), '146.57')
  assert.equal(r.orderCost.toFixed(2), '148.04')
  assert.equal(r.loss.toFixed(2), '4.94')
  assert.equal(r.profit.toFixed(2), '41.48')
  assert.ok(sizeTicket({ ...plan, budget: 0.001 }).error)
  assert.ok(sizeTicket({ ...plan, budget: 0.02, leverage: 125 }).error)
  assert.ok(sizeTicket({ ...plan, target: 45522 }).error)
  for (const leverage of [1, 5, 10, 125]) {
    for (const side of [1, -1]) {
      const item = sizeTicket({
        ...plan,
        entry: 50000,
        stop: 50000 - 320 * side,
        target: 50000 + 750 * side,
        leverage,
      })
      assert.ok(item.margin <= item.marginLimit + 1e-9)
      assert.ok(item.marginLimit - item.margin < 5 / leverage + 1e-9)
      assert.ok(item.loss <= 5)
      assert.ok(item.profit > 0 && item.orderCost > item.initial)
    }
  }
})

test('journal attaches the frozen order to its actual opening fill, including after closure', () => {
  const at = 1760000000000
  const ticket = { drawingId: 'abc', orderId: '132', firstFill: null, plan, period: '15m' }
  const position = { side: 'LONG', quantity: 0.016, entryPrice: 45519 }
  const fills = [{ id: 'f', at, orderId: '132', quantity: 0.016, side: 'BUY', price: 45519 }]
  const snap = { syncedAt: at + 4200, position, history: [], orders: [], fills, chartTickets: [ticket] }
  const empty = { items: [], drawings: [] }
  const live = importGate(empty, snap, '1H')
  const item = live.items[0]
  assert.ok(isItem(item))
  assert.equal(item.gateOrderId, '132')
  assert.equal(item.period, '15m')
  assert.deepEqual(item.plan, plan)
  item.memo = '보유 메모'
  const closed = {
    ...snap,
    position: null,
    history: [
      {
        id: 'h',
        openedAt: at,
        at: at + 12000,
        side: 'LONG',
        pnl: 4.94,
        entryPrice: 45519,
        exitPrice: 45800,
        fee: 0,
        funding: 0,
        quantity: 0.016,
      },
    ],
  }
  const result = importGate(live, closed, '1H')
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0].memo, '보유 메모')
  assert.ok(isItem(result.items[0]))
  assert.equal(metrics(result.items).n, 1)
  const restored = importGate(
    empty,
    { ...closed, fills: [], chartTickets: [{ ...ticket, firstFill: at }] },
    '1H',
  )
  assert.equal(restored.items[0].gateOrderId, '132')
  const other = importGate(empty, { ...closed, chartTickets: [{ ...ticket, orderId: '99' }] }, '1H')
  assert.equal(other.items[0].gateOrderId, undefined)
  other.items[0].planId = 'manual'
  assert.equal(importGate(other, closed, '1H').items[0].planId, 'manual')
  assert.equal(importGate(other, closed, '1H').items[0].gateOrderId, undefined)
})
