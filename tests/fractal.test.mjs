import test from 'node:test'
import assert from 'node:assert/strict'
import { activeAnchors, anchorNames, anchorRanges, transform } from '../src/model.ts'
import { validate } from '../src/workspace.ts'

const points = [
  [{ t: 100, p: 100 }, { t: 200, p: 200 }, { t: 400, p: 150 }, { t: 500, p: 190 }],
  [{ t: 800, p: 300 }, { t: 1000, p: 450 }, { t: 1100, p: 350 }, { t: 1400, p: 550 }],
]

test('Each selected range maps its pivots both ways without discarding any saved point', () => {
  const ranges = anchorRanges(4)
  assert.deepEqual(ranges.map(([a, b]) => anchorNames.slice(a, b + 1)),
    ['ABCD', 'ABC', 'BCD', 'AB', 'BC', 'CD'])
  for (const range of ranges) {
    const subset = activeAnchors(points, range)
    for (const side of [0, 1]) {
      const mapping = transform(subset, side, 'map')
      assert.deepEqual(subset[side].map(mapping.point), subset[1 - side])
    }
  }
  assert.equal(points[0].length, 4)
  assert.equal(points[1].length, 4)
})

test('The overlay, crosshair and reverse copies all use the leg at the source time', () => {
  const forward = transform(points, 0, 'map'), reverse = transform(points, 1, 'map')
  for (const [t, time, price] of [
    [50, 700, 412.5], [150, 900, 412.5], [300, 1050, 400],
    [450, 1250, 475], [600, 1700, 475],
  ]) {
    const source = { t, p: 175 }
    const mapped = forward.point(source)
    assert.deepEqual(mapped, { t: time, p: price })
    assert.deepEqual(mapped, { t: forward.time(t), p: forward.value(175, t) })
    assert.deepEqual(reverse.point(mapped), source)
  }
  const bcd = transform(activeAnchors(points, [1, 3]), 0, 'map')
  assert.deepEqual(bcd.point({ t: 150, p: 175 }), { t: 975, p: 400 })
})

test('Stopping at B, C or D extends only the last selected leg', () => {
  const targets = [1, 2, 3].map((end) =>
    transform(activeAnchors(points, [0, end]), 0, 'map').point({ t: 600, p: 200 }))
  assert.deepEqual(targets, [{ t: 1800, p: 450 }, { t: 1200, p: 450 }, { t: 1700, p: 600 }])
})

test('Linked views preserve both time boundaries and scale when spanning pivots', () => {
  const forward = transform(points, 0, 'map'), reverse = transform(points, 1, 'map')
  for (const [center, span] of [[300, 300], [300, 100], [250, 500], [400, 100]]) {
    const view = { center, span, scale: { mid: 150, range: 150 } }
    const mapped = forward.view(view)
    assert.equal(mapped.center - mapped.span / 2, forward.time(center - span / 2))
    assert.equal(mapped.center + mapped.span / 2, forward.time(center + span / 2))
    assert.deepEqual(reverse.view(mapped), view)
  }
})

test('Saved two-point workspaces still load and invalid ranges or pivots are rejected', () => {
  const doc = {
    period: '4H', mode: 'map', drawings: [], anchors: points,
    views: [{ center: 300, span: 400 }, { center: 1100, span: 600 }],
  }
  assert.ok(validate({ ...doc, anchors: activeAnchors(points, [0, 1]) }))
  assert.ok(validate({ ...doc, anchorRange: [1, 3] }))
  for (const range of [[0, 4], [1, 1], [2, 1], [0.1, 2], [1], null]) {
    assert.equal(validate({ ...doc, anchorRange: range }), false)
  }
  for (const bad of [
    [points[0], points[1].slice(0, 3)],
    points.map((a) => [...a, { t: 1700, p: 600 }]),
    [points[0], points[1].with(2, { t: 1000, p: 350 })],
    [points[0], points[1].with(2, { t: 1100, p: 450 })],
    [points[0], points[1].with(2, { t: 1100, p: 460 })],
  ]) {
    assert.equal(transform(bad, 0, 'map'), null)
    assert.equal(validate({ ...doc, anchors: bad }), false)
  }
})
