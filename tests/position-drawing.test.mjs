import assert from 'node:assert/strict'
import test from 'node:test'
import { hit } from '../src/draw.ts'
import {
  addPositionPoint,
  baseRisk,
  positionResult,
  positionLevelIndex,
  priceKeys,
  dragPosition,
  positionHit,
  positionPlan,
  positionShapes,
  positionStepError,
  previewPosition,
  validPosition,
  withPlan,
} from '../src/position.ts'
import {
  newPositionRisk,
  readPreferences,
  rememberPreferences,
  riskSettings,
} from '../src/positionDefaults.ts'
import { sizeAtStop, sizePlan } from '../src/risk.ts'
import { validDrawings } from '../worker/validation.js'

const long = {
  id: 'long',
  side: 1,
  tool: 'position',
  risk: baseRisk,
  points: [
    { p: 50000, t: 20 },
    { p: 50300, t: 200 },
    { p: 49900, t: 190 },
  ],
}
const short = withPlan(
  { ...long, id: 'short' },
  { ...positionPlan(long), target: 49700, stop: 50100, leverage: 5, budget: 8 },
  1,
)
const coords = {
  w: 320,
  h: 400,
  xy: ({ t, p }) => ({ x: t, y: 200 - (p - 50000) / 2 }),
  y: (p) => 200 - (p - 50000) / 2,
}

test('the touch crosshair can stay in place after confirmation without duplicating levels', () => {
  for (const d of [long, short]) {
    const [entry, target, stop] = d.points
    const first = { ...d, points: [entry] }
    assert.equal(previewPosition(first, { ...entry, p: entry.p + 0.03 }), first)
    const second = previewPosition(first, stop)
    assert.deepEqual(second.points, [entry, stop])
    assert.equal(positionLevelIndex(second, 1), 2)
    assert.equal(previewPosition(second, stop), second)
    assert.equal(previewPosition(second, entry), second)
    assert.deepEqual(previewPosition(second, target), d)
    assert.equal(first.points.length, 1)
    assert.equal(second.points.length, 2)
  }
})

test('entry, stop and target resolve direction on either side and allow a retry of just the last price', () => {
  for (const d of [long, short]) {
    assert.equal(positionStepError(d.points.slice(0, 1)), undefined)
    const [entry, target, stop] = d.points
    const partial = addPositionPoint([entry], stop)
    assert.equal(positionStepError(partial), undefined)
    assert.equal(positionStepError(addPositionPoint(partial, target)), undefined)
    assert.match(positionStepError(addPositionPoint(partial, stop)), /익절가/)
    assert.match(positionStepError(addPositionPoint(partial, entry)), /익절가/)
    assert.ok(validPosition(d))
    const r = sizePlan(positionPlan(d))
    assert.equal(r.side, d.id.toUpperCase())
    assert.ok(r.loss <= d.risk.budget && r.netR < r.grossR)
  }
  assert.match(positionStepError([long.points[0], long.points[0]]), /손절가/)
  assert.ok(positionStepError([{ p: 0 }]))
})

test('stop-first sizing matches saved long and short drawings without a target or a change to stored order', () => {
  assert.deepEqual(priceKeys, ['entry', 'stop', 'target'])
  for (const d of [long, short]) {
    const [entry, target, stop] = d.points
    const first = addPositionPoint([], entry)
    const partial = addPositionPoint(first, stop)
    const pending = { ...d, points: partial }
    assert.equal(validDrawings([pending]), false)
    const r = positionResult(pending)
    const result = sizePlan(positionPlan(d))
    assert.equal(r.side, d.id.toUpperCase())
    assert.ok(r.quantity > 0 && r.initial > 0 && r.loss <= d.risk.budget)
    assert.equal('profit' in r || 'netR' in r, false)
    assert.deepEqual(r, sizeAtStop({ ...d.risk, entry: entry.p, stop: stop.p }))
    for (const field of Object.keys(r)) assert.equal(r[field], result[field])
    const completed = { ...d, points: addPositionPoint(partial, target) }
    assert.deepEqual(completed, d)
    assert.deepEqual(positionResult(completed), result)
    assert.deepEqual(withPlan(d, positionPlan(d), d.risk.percent), d)
    const fartherTarget = { ...target, p: 2 * target.p - entry.p }
    const changed = positionResult({ ...d, points: addPositionPoint(partial, fartherTarget) })
    assert.equal(changed.initial, r.initial)
    assert.equal(changed.quantity, r.quantity)
    assert.ok(changed.netR > result.netR)
  }
})

test('stop-only sizing respects minimum quantity and rejects zero risk distance', () => {
  const args = { ...baseRisk, entry: 50000, stop: 49900 }
  assert.ok(sizeAtStop({ ...args, stop: args.entry }).error)
  assert.ok(sizeAtStop({ ...args, stop: NaN }).error)
  assert.ok(sizeAtStop({ ...args, budget: 0.001 }).error)
  const r = sizeAtStop(args)
  assert.equal(r.quantity, 0.0333)
  assert.equal(r.initial.toFixed(2), '167.33')
  assert.equal(r.loss.toFixed(2), '4.99')
})

test('dragging stops preserves risk, changing leverage changes margin, and moving the entire shape preserves distances', () => {
  const moved = dragPosition(long, 2, -80.04, 100)
  const r = sizePlan(positionPlan(long))
  const updated = sizePlan(positionPlan(moved))
  assert.ok(updated.quantity < r.quantity && updated.loss <= baseRisk.budget)
  assert.equal(moved.points[2].p, 49820)
  assert.equal(moved.points[2].t, long.points[2].t)
  assert.equal(moved.points[0], long.points[0])
  assert.deepEqual(moved.risk, long.risk)
  const lower = sizePlan(positionPlan(withPlan(long, { ...positionPlan(long), leverage: 5 })))
  assert.equal(lower.quantity, r.quantity)
  assert.equal(lower.margin, 2 * r.margin)
  const box = dragPosition(short, -1, 12.53, 20)
  assert.deepEqual(
    box.points,
    short.points.map(({ p, t }) => ({ p: p + 12.5, t: t + 20 })),
  )
  assert.equal(box.risk.percent, 1)
  assert.ok(!validPosition(dragPosition(long, 2, 101, 0)))
  assert.equal(positionPlan(short).percent, undefined)
})

test('shared validation rejects unsupported settings, private balances and crossed levels', () => {
  assert.equal(validDrawings([long, short]), true)
  for (const patch of [
    { leverage: 0 },
    { budget: 0 },
    { entryRate: 6 },
    { exitRate: -1 },
    { takerRate: NaN },
    { percent: 101 },
    { balance: 500 },
  ]) {
    assert.equal(validDrawings([{ ...long, risk: { ...baseRisk, ...patch } }]), false)
  }
  assert.equal(validDrawings([{ ...long, risk: undefined }]), false)
  assert.equal(validDrawings([{ ...long, tool: 'channel' }]), false)
  assert.equal(validDrawings([{ id: long.id, side: 1, tool: 'channel', points: long.points }]), true)
  assert.equal(validDrawings([dragPosition(short, 1, 320, 0)]), false)
})
test('nearby tags and compact labels use the same hit targets as the painted prices', () => {
  const tight = withPlan(long, { ...positionPlan(long), stop: 49999, target: 50001 })
  const shapes = positionShapes([tight, short], coords, 'short')
  const tags = [...shapes.values()].flatMap((s) => s.labels)
  assert.equal(shapes.get('short').labels.length, 3)
  assert.ok(tags.length >= 4)
  for (const [id, s] of shapes)
    for (const l of s.labels) {
      assert.ok(l.x >= 0 && l.x + l.width <= coords.w)
      const point = { x: l.x + 15, y: l.y }
      for (const b of tags)
        if (b !== l) assert.ok(Math.abs(b.y - l.y) >= 21 || l.x + l.width <= b.x || b.x + b.width <= l.x)
      assert.equal(positionHit(id === 'long' ? tight : short, coords, point, shapes)?.index, l.i)
    }
  assert.equal(hit([long], coords, { x: 30, y: 100 }).index, -1)
  assert.equal(hit([long], coords, { x: 30, y: 50 }).index, 1)
  assert.equal(hit([long], coords, { x: 30, y: 250 }).index, 2)
  assert.equal(hit([long], coords, { x: 280, y: 120 }), undefined)
})
test('preferences remember explicit limits without persisting prices or changing earlier drawings', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const data = new Map()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (k) => data.get(k), setItem: (k, v) => data.set(k, v) },
  })
  try {
    assert.deepEqual(newPositionRisk().risk, baseRisk)
    for (const unit of ['USDT', '%']) {
      data.set('risk.v1.personal', JSON.stringify({ unit, risk: '', balance: '1000', leverage: '8' }))
      assert.deepEqual(newPositionRisk(), { risk: { ...baseRisk, leverage: 8 } })
    }
    const prefs = {
      ...readPreferences(),
      unit: '%',
      risk: '1.5',
      manual: true,
      balance: '400',
      leverage: '4',
      entry: '50000',
    }
    assert.equal(rememberPreferences(prefs, 6), true)
    assert.equal(JSON.parse(data.get('risk.v1.personal')).entry, undefined)
    const first = newPositionRisk().risk
    assert.equal(first.budget, 6)
    assert.equal(first.percent, 1.5)
    assert.equal(first.leverage, 4)
    assert.equal(riskSettings(prefs, 500).budget, 7.5)
    assert.equal(first.budget, 6)
    rememberPreferences({ ...prefs, balance: '' }, 6)
    const offline = newPositionRisk()
    assert.equal(offline.risk.budget, 6)
    assert.ok(offline.notice)
    assert.equal(offline.risk.percent, undefined)
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
    else delete globalThis.localStorage
  }
})
