import test from 'node:test'
import assert from 'node:assert/strict'
import { DAY } from '../src/model.ts'
import {
  closed,
  reviewDue,
  kst,
  metrics,
  parsePrice,
  planView,
  problem,
  validPlans,
} from '../src/scenario.ts'
import { reconcile } from '../src/room.ts'

const now = Date.UTC(2026, 0, 31, 19)
const common = { period: '4H', reason: '', created: now, updated: now }
const macro = {
  ...common,
  id: 'm',
  kind: 'macro',
  title: '전체',
  invalid: '',
  support: [90],
  resistance: [140],
  path: [],
  archived: false,
}
const trade = {
  ...common,
  id: 't',
  kind: 'trade',
  parent: 'm',
  title: '단기',
  low: 100,
  high: 110,
  side: 'SHORT',
  tp: 85,
  sl: 115,
  risk: 3,
  stage: '대기',
  review: '',
  cancel: 80,
  trigger: '이하',
}
test('long and short use midpoint unless a valid weighted average is supplied', () => {
  assert.equal(problem(trade), '')
  assert.equal(metrics(trade).entry, 105)
  assert.equal(metrics(trade).ratio, 2)
  assert.equal(metrics({ ...trade, avg: 109 }).ratio, 4)
  const long = { ...trade, side: 'LONG', tp: 125, sl: 95, cancel: 130, trigger: '이상' }
  assert.equal(problem(long), '')
  assert.equal(metrics(long).ratio, 2)
  for (const item of [
    { ...long, tp: 110 },
    { ...long, sl: 100 },
    { ...trade, tp: 100 },
    { ...trade, sl: 110 },
    { ...trade, avg: 111 },
    { ...trade, low: 111 },
    { ...trade, risk: 0 },
    { ...trade, stage: 'auto' },
    { ...trade, tp: Infinity },
  ])
    assert.ok(problem(item))
})
test('price grouping and KST deadlines across month boundaries, manual lifecycle', () => {
  assert.equal(parsePrice(' 12,345.6 '), 12345.6)
  for (const value of ['12,34', '1e3', '', '0x10']) assert.ok(Number.isNaN(parsePrice(value)))
  assert.equal(kst(now), '2026-02-01T04:00')
  assert.equal(Date.parse(kst(now) + '+09:00'), now)
  const timed = { ...trade, cancel: undefined, deadline: now }
  assert.ok(problem({ ...timed, deadline: undefined }))
  assert.equal(problem(timed), '')
  assert.equal(reviewDue(timed, now - 1), false)
  assert.equal(reviewDue(timed, now), true)
  assert.equal(closed(timed), false)
  assert.equal(reviewDue(trade, now), false)
  assert.equal(reviewDue({ ...timed, deadline: now + DAY }, now), false)
  assert.ok(validPlans([macro, timed]))
  for (const stage of ['부분체결', '진입', '익절', '손절', '폐기']) {
    const t = { ...timed, stage }
    assert.equal(reviewDue(t, now), false)
    assert.equal(closed(t), ['익절', '손절', '폐기'].includes(stage))
  }
})
test('review reminders do not shift or widen a trade chart', () => {
  const view = planView(trade, now, 97)
  for (const deadline of [now - 30 * DAY, now + 30 * DAY]) {
    const timed = { ...trade, deadline }
    assert.deepEqual(planView(timed, now, 97), view)
    assert.equal(reviewDue(timed, now), deadline < now)
  }
})
test('a saved BCD range preserves both sets of four anchors and ordered path', () => {
  const a = [20, 40, 30, 35].map((p, i) => ({ t: now + i * DAY, p, snapped: true }))
  const b = a.map((v) => ({ ...v, t: v.t + 20 * DAY, p: v.p * 3 }))
  const fractal = { anchors: [a, b], anchorRange: [1, 3] }
  const item = { ...macro, fractal, path: b }
  assert.ok(validPlans([item]))
  for (const f of [
    { ...fractal, anchorRange: [2, 4] },
    { anchors: [a, b.slice(1)] },
    { anchors: [a, b.map((v) => ({ ...v, p: 200 - v.p }))] },
  ])
    assert.ok(problem({ ...item, fractal: f }))
  for (const path of [[a[0]], [a[0], a[0]], a.toReversed(), [null, null]])
    assert.ok(problem({ ...item, path }))
  const v = planView(item, now, 112)
  for (const { t, p } of b) {
    assert.ok(Math.abs(t - v.center) < v.span / 2)
    assert.ok(Math.abs(p - v.scale.mid) < v.scale.range / 2)
  }
})
test('linked plans merge by id, cannot orphan active children or silently overwrite shared edits', () => {
  const second = { ...trade, id: 't2' }
  const archive = { ...macro, archived: true }
  const merged = reconcile([macro], [macro, trade], [macro, second])
  assert.equal(merged.length, 3)
  assert.equal(validPlans(merged), false)
  assert.ok(validPlans(merged, true))
  assert.ok(validPlans([{ ...trade, parent: '' }]))
  assert.ok(validPlans([archive, { ...trade, stage: '폐기' }]))
  assert.equal(reconcile([trade], [{ ...trade, tp: 75 }], [{ ...trade, stage: '진입' }]), undefined)
  for (const list of [
    [macro, macro],
    [trade],
    [archive, trade],
    [{ ...macro, token: 'bad' }],
    Array.from({ length: 150 }, (_, i) => ({ ...macro, id: 'm' + i, reason: '가'.repeat(400) })),
  ])
    assert.equal(validPlans(list), false)
})
