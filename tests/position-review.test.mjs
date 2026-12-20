import assert from 'node:assert/strict'
import test from 'node:test'
import { exitReview, finalOrder } from '../src/positionReview.ts'
import { importGate, isItem, reviewDrawings } from '../src/journal.ts'

const history = {
  id: 'closed', openedAt: 10000, at: 70000, side: 'LONG',
  entryPrice: 100, exitPrice: 109, quantity: 0.04, pnl: 0.3,
}
const fills = [
  { orderId: 'partial', side: 'SELL', at: 31000, quantity: 0.01, price: 103 },
  { orderId: 'final', side: 'SELL', at: 70600, quantity: 0.02, price: 112 },
  { orderId: 'entry', side: 'BUY', at: 10000, quantity: 0.04, price: 100 },
  { orderId: 'final', side: 'SELL', at: 69999, quantity: 0.01, price: 109 },
]
const record = {
  id: 'kept', side: 'LONG', created: 10000, period: '15m', openedAt: 10000,
  memo: 'unchanged', snapshot: [],
  observed: { at: 12000, entry: 100, quantity: 0.04, target: 120, stop: 90 },
}
const last = { at: 70600, quantity: 0.03, price: 111 }

test('a final order can span several fills and excludes other reductions and unrelated trades', () => {
  const other = [9000, 71000].map(at => ({ ...fills[0], at }))
  assert.deepEqual(finalOrder(history, [...other, ...fills]), last)
  const reversed = fills.map(f => ({...f, side: f.side === 'SELL' ? 'BUY' : 'SELL'}))
  const short = {...history, side: 'SHORT'}
  assert.deepEqual(finalOrder(short, reversed), last)
  reversed[1].quantity = 0.05
  reversed[1].closedQuantity = 0.02
  assert.deepEqual(finalOrder(short, reversed), last)
  const loss = exitReview({ closed: short, finalExit: last, observed: { stop: 118, target: 80 } })
  assert.equal(loss.levels.stop, 111)
  assert.equal(loss.labels.stop, '손절 체결')
  assert.equal(loss.labels.target, '초기 TP')
  const profit = exitReview({closed: {...short, entryPrice: 130}, finalExit: last})
  assert.equal(profit.labels.target, '익절 체결')
})

test('new and existing journal entries retain the verified closing order after fills expire', () => {
  const snap = { history: [history], position: null, fills }
  for (const item of [record, {...record, closed: history}]) {
    const saved = importGate({drawings: [], items: [item]}, snap, '15m')
    assert.deepEqual(saved.items, [{...record, closed: history, finalExit: last}])
    assert.ok(isItem(saved.items[0]))
    const result = exitReview(saved.items[0])
    assert.equal(result.levels.target, 111)
    assert.equal(result.labels.target, '익절 체결')
    assert.equal(result.levels.stop, 90)
    assert.equal(result.split, true)
    assert.equal(importGate(saved, snap, '15m'), saved)
    assert.equal(importGate(saved, {...snap, fills: []}, '15m'), saved)
  }
  assert.deepEqual(importGate({drawings: [], items: []}, snap, '15m').items[0].finalExit, last)
  const invalid = {...record, closed: history, finalExit: {...last, quantity: 0.2}}
  assert.equal(isItem(invalid), false)
})

test('partial or ambiguous history uses a labelled average, never a presumed protective fill', () => {
  assert.equal(finalOrder(history, fills.slice(1)), undefined)
  assert.equal(finalOrder({...history, exitPrice: 110}, fills), undefined)
  assert.equal(finalOrder({...history, at: 73000}, fills), undefined)
  assert.equal(finalOrder(history, [{...fills[0], at: 70600}, ...fills.slice(1)]), undefined)
  const item = {...record, closed: history}
  const fallback = exitReview(item)
  assert.equal(fallback.labels.target, '평균 종료')
  assert.equal(fallback.price, history.exitPrice)
  assert.equal(exitReview({...item, paper: true}), undefined)
  assert.equal(exitReview(record), undefined)
})

test('current channels supplement entry evidence without changing stored drawings or duplicating IDs', () => {
  const line = { id: 'saved', tool: 'line' }
  const channel = { id: 'channel', tool: 'channel', extendRight: true, tone: 'support' }
  const original = { id: 'edited', tool: 'line', tone: 'blue' }
  const edited = { ...original, tone: 'violet' }
  const saved = Object.freeze([line, original])
  const live = Object.freeze([channel, edited])
  assert.deepEqual(reviewDrawings(saved, live, true), [line, edited, channel])
  assert.equal(reviewDrawings(saved, live, false), saved)
  assert.deepEqual(reviewDrawings([], live, true), live)
  assert.equal(reviewDrawings(saved, [], true), saved)
})
