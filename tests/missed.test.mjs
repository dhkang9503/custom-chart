import assert from 'node:assert/strict'
import test from 'node:test'
import {
  analyseMissed,
  minute,
  threeR,
  fromKst,
  kstInput,
  reviewWindow,
  fibPrices,
} from '../src/missed.ts'
import { DAY } from '../src/model.ts'
import { sizePlan } from '../src/risk.ts'
import {
  isItem,
  isTrade,
  pendingNotes,
  metrics,
  phaseTime,
  isPaperTrade,
  importGate,
} from '../src/journal.ts'

const plan = {
  entry: 100,
  stop: 95,
  target: 130,
  leverage: 10,
  budget: 5,
  entryRate: 0.05,
  exitRate: 0.05,
  takerRate: 0.05,
}
const short = { ...plan, stop: 105, target: 70 }
const at = fromKst('2026-02-01T00:02')
const missed = { kind: '미체결', reason: '돌아오지 않아 주문 취소', at, since: at - 3 * minute }
const record = {
  id: 'review-1',
  created: at + minute,
  side: 'LONG',
  period: '5m',
  plan,
  missed,
  archived: true,
}
const bars = [
  [120, 105],
  [112, 103],
  [115, 104],
  [131, 99],
  [135, 91],
].map(([h, l], k) => ({ h, l, t: missed.since + k * minute }))
const now = at + 2 * minute + 33000

test('a review is never a fill or live order and stays out of trade metrics', () => {
  assert.equal(isItem(record), true)
  assert.equal(isTrade(record), false)
  assert.equal(isPaperTrade(record), false)
  assert.deepEqual(pendingNotes([], [record]), [record])
  assert.deepEqual(metrics([record]), metrics([]))
  const b = importGate(
    { items: [record], drawings: [] },
    {
      syncedAt: now,
      orders: [],
      fills: [],
      history: [],
      position: { side: 'LONG', quantity: 1, entryPrice: 100 },
    },
    '5m',
  )
  assert.equal(b.items.length, 2)
  assert.equal(b.items[0], record)
  assert.ok(b.items[1].observed)
  for (const bad of [
    { paper: true },
    { planId: 'some' },
    { plan: undefined },
    { observed: { at, quantity: 1, entry: 100 } },
    { openedAt: at },
    { missed: null },
    { closed: { id: 't', at, pnl: 0, side: 'LONG' } },
  ])
    assert.equal(isItem({ ...record, ...bad }), false)
  for (const bad of [
    { kind: '매수' },
    { since: at },
    { at: 0 },
    { at: 1.5 },
    { reason: [] },
    { reason: 'a'.repeat(4001) },
    { fibId: 'gone' },
  ])
    assert.equal(isItem({ ...record, missed: { ...missed, ...bad } }), false)
})

test('review timestamps are KST, separate from chart anchors and from save time', () => {
  assert.equal(kstInput(missed.since), '2026-01-31T23:59')
  assert.equal(phaseTime(record, 'entry', now), missed.since)
  assert.equal(phaseTime(record, 'exit', now), at)
  assert.equal(phaseTime(record, 'holding', now), now)
  assert.equal(phaseTime(record, 'holding', now, at - 1000), at)
  assert.equal(phaseTime(record, 'holding', at + 4 * DAY), at + DAY)
  assert.deepEqual(reviewWindow(missed, now), { from: missed.since, to: at + minute * 2 })
  assert.equal(reviewWindow({ ...missed, since: at - 10 * DAY }, now).from, at)
})

test('compare waiting prices only until cancellation, report later touches without simulating fills', () => {
  const a = analyseMissed(plan, missed, bars, now)
  assert.equal(a.extreme, 103)
  assert.equal(a.closestAt, bars[1].t)
  assert.equal(a.reached(plan.entry), false)
  assert.equal(a.reached(threeR(plan)), true)
  assert.deepEqual(a.first, { at, level: '익절가' })
  const reversed = bars.map((c) => ({ ...c, h: 200 - c.l, l: 200 - c.h }))
  const s = analyseMissed(short, missed, reversed, now)
  assert.equal(s.extreme, 97)
  assert.equal(s.reached(100), false)
  assert.equal(s.reached(97), true)
  assert.equal(s.first.level, '익절가')
  const stopFirst = bars.with(3, { ...bars[3], h: 111, l: 94 })
  assert.equal(analyseMissed(plan, missed, stopFirst, now).first.level, '손절가')
  const both = bars.with(3, { ...bars[3], l: 95 })
  assert.equal(analyseMissed(plan, missed, both, now).first.level, '같은 봉')
  const noStart = analyseMissed(plan, { ...missed, since: undefined }, bars.slice(3), now)
  assert.equal(noStart.reached(110), undefined)
  assert.equal(noStart.first.level, '익절가')
  assert.equal(analyseMissed(plan, missed, bars.slice(1), now), undefined)
  assert.equal(analyseMissed(plan, missed, bars.with(0, bars[1]), now), undefined)
  assert.equal(analyseMissed(plan, missed, bars.slice(0, 3), at).first, undefined)
})

test('fee-adjusted 3R limit rounds inward for long and short entries', () => {
  for (const p of [
    plan,
    short,
    { ...plan, entryRate: 0.02, exitRate: 0.07 },
    { ...short, exitRate: 0.01 },
  ]) {
    const entry = threeR(p)
    assert.ok(sizePlan({ ...p, entry }).netR >= 3)
    assert.ok(sizePlan({ ...p, entry: entry + (p.stop < p.entry ? 0.1 : -0.1) }).netR < 3)
  }
  assert.equal(threeR({ ...plan, entry: 99.9, stop: 99.8, target: 100 }), undefined)
})

test('the selected snapshot Fibonacci respects the flipped axis', () => {
  const fib = { id: 'f', tool: 'fib', points: [{ p: 100 }, { p: 200 }] }
  assert.deepEqual(fibPrices(fib), { zero: 200, one: 100, mid: 150, retrace: 138.2 })
  assert.deepEqual(fibPrices({ ...fib, flip: true }), { zero: 100, one: 200, mid: 150, retrace: 161.8 })
  assert.equal(isItem({ ...record, snapshot: [fib], missed: { ...missed, fibId: 'f' } }), true)
})
