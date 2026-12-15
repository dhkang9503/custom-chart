import test from 'node:test'
import assert from 'node:assert/strict'
import {
  activeAnchors, anchorNames, anchorRanges, coordinates, DAY, displayAnchors,
  HOUR, localView, START, transform,
} from '../src/model.ts'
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

test('The same screen column represents matching times across unequal legs at every zoom', () => {
  const scale = { mid: 160, range: 100 }
  for (const range of anchorRanges(4)) {
    const selected = activeAnchors(points, range)
    const forward = transform(selected, 0, 'map'), reverse = transform(selected, 1, 'map')
    for (const view of [{ center: 1110, span: 1900 }, { center: 990, span: 120 }, { center: 1150, span: 20 }]) {
      const axis = { view, toAxis: forward.time, fromAxis: reverse.time }
      const past = localView(view, reverse.time)
      const top = coordinates(1952, 450, past, scale, 1, axis)
      const bottom = coordinates(1952, 450, view, scale, 1)
      selected[0].forEach((p, i) => {
        assert.equal(top.xy(p).x, bottom.xy(selected[1][i]).x)
      })
      for (const x of [0, 120, 570, 1280, 1952]) {
        assert.ok(Math.abs(top.x(top.t(x)) - x) < 1e-8)
        assert.ok(Math.abs(forward.time(top.t(x)) - bottom.t(x)) < 1e-8)
      }
      assert.ok(Math.abs(top.t(0) - (past.center - past.span / 2)) < 1e-8)
      assert.ok(Math.abs(top.t(1952) - (past.center + past.span / 2)) < 1e-8)
    }
  }
})

test('Snapped wick guides align with their displayed candles across interval changes', () => {
  const anchors = [
    [1, 22, 47].map((d, i) => ({ t: START + d * DAY + 3 * HOUR, p: [20, 40, 30][i], snapped: true })),
    [4, 33, 51].map((d, i) => ({ t: START + d * DAY + 9 * HOUR, p: [50, 90, 60][i], snapped: true })),
  ]
  const snapshot = structuredClone(anchors)
  for (const step of [HOUR, 4 * HOUR, DAY, 7 * DAY]) {
    const display = displayAnchors(anchors, step)
    const map = transform(display, 0, 'map')
    const view = { center: START + 27 * DAY, span: 84 * DAY }
    const axis = { view, toAxis: map.time, fromAxis: transform(display, 1, 'map').time }
    const scale = { mid: 50, range: 100 }
    const upper = coordinates(330, 240, localView(view, axis.fromAxis), scale, step, axis)
    const lower = coordinates(330, 240, view, scale, step)
    anchors[0].forEach((p, i) => assert.equal(upper.xy(p).x, lower.xy(anchors[1][i]).x))
  }
  assert.deepEqual(anchors, snapshot)
  const close = [anchors[0].with(1, { ...anchors[0][1], t: START + 2 * DAY }), anchors[1]]
  const fallback = displayAnchors(close, 7 * DAY)
  assert.equal(fallback[0][1].t, close[0][1].t)
  assert.ok(transform(fallback, 0, 'map'))
})
