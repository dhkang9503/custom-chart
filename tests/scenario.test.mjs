import test from 'node:test'
import assert from 'node:assert/strict'
import { DAY } from '../src/model.ts'
import {
  closed,
  readLegacy,
  kst,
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
test('legacy caches load without a drawing revision or active trade', () => {
  const drawings = [{ id: 'fixture', tool: 'horizontal' }]
  const doc = { drawings, plans: [trade, macro], records: [{ ended: 1 }] }
  const base = structuredClone(doc)
  assert.equal(validPlans(doc.plans), false)
  readLegacy(doc)
  readLegacy(base)
  assert.equal(doc.drawings, drawings)
  assert.deepEqual(doc, { plans: [macro], drawings })
  assert.deepEqual(doc, base)
  assert.ok(validPlans(doc.plans))
  assert.equal(closed(macro), false)
  assert.equal(closed({ ...macro, archived: true }), true)
  assert.equal(parsePrice('44,950.5'), 44950.5)
  assert.equal(kst(now), '2026-02-01T04:00')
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
test('macro edits merge by id and duplicate ids are rejected', () => {
  const merged = reconcile([macro], [macro, {...macro, id:'b'}], [macro, {...macro, id:'c'}])
  assert.ok(validPlans(merged))
  assert.equal(merged.length, 3)
  assert.equal(validPlans([macro, macro]), false)
  assert.equal(validPlans([{...macro, risk: 3}]), false)
})
