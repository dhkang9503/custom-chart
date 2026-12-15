import test from 'node:test'
import assert from 'node:assert/strict'
import {
  aggregate,
  bucket,
  coordinates,
  DAY,
  HOUR,
  ratios,
  snap,
  SPLIT,
  START,
  transform,
} from '../src/model.ts'
import { hit } from '../src/draw.ts'

const first = { t: START, o: 100, h: 120, l: 70, c: 99, v: 5 }
test('All intervals use UTC boundaries, including Monday and the 3H interval', () => {
  assert.equal(bucket(START + DAY * 6, 7 * DAY), START)
  assert.equal(bucket(START + 5 * HOUR, 3 * HOUR), START + 3 * HOUR)
  const rows = [first, { ...first, t: START + HOUR, h: 144, l: 86, c: 110, v: 9 }]
  assert.deepEqual(aggregate(rows, 2 * HOUR)[0], [
    { ...first, h: 144, c: 110, v: 14, highAt: START + HOUR, lowAt: START, closeAt: START + HOUR },
  ])
  assert.equal(first.h, 120)
  const [week] = aggregate(rows, 7 * DAY)
  const weekly = coordinates(
    200,
    200,
    { center: START, span: 28 * DAY },
    { mid: 100, range: 200 },
    7 * DAY,
  )
  const pivot = snap({ x: 100, y: 56 }, weekly, week, 'weak').point
  assert.equal(pivot.t, START + HOUR)
  assert.equal(weekly.xy(pivot).x, 100)
  assert.equal(co.xy(pivot).x, 101)
})
test('The complete Nov 7 weekly candle is available in both cycles', () => {
  const bars = [-1, 0, 23, 24, 167, 168].map((i) => ({ ...first, t: SPLIT + i * HOUR }))
  const [past, present] = aggregate(bars, 7 * DAY)
  assert.equal(past.at(-1).v, 20)
  assert.equal(present[0].v, 20)
})
const anchors = [
  [
    { t: 100, p: 80 },
    { t: 200, p: 120 },
  ],
  [
    { t: 800, p: 120 },
    { t: 830, p: 200 },
  ],
]
test('Dual anchors preserve both endpoints, price range, and copy in reverse', () => {
  const forward = transform(anchors, 0, 'map')
  const reverse = transform(anchors, 1, 'map')
  assert.deepEqual(anchors[0].map(forward.point), anchors[1])
  const beyond = { t: 350, p: 60 }
  assert.deepEqual(reverse.point(forward.point(beyond)), beyond)
  const v = forward.view({ span: 200, center: 150, scale: { mid: 100, range: 100 } })
  assert.deepEqual(v, { span: 60, center: 815, scale: { mid: 160, range: 200 } })
  assert.equal(transform(anchors, 0, 'sync').timeRatio, 1)
  assert.equal(transform([anchors[0], anchors[1].slice().reverse()], 0, 'map'), null)
})
const co = coordinates(200, 200, { center: START, span: 200 * HOUR }, { mid: 100, range: 200 })
test('Weak snap is limited to 10 CSS pixels and strong snap always uses a candle', () => {
  assert.equal(snap({ x: 100, y: 70 }, co, [first], 'weak').point.p, 120)
  assert.equal(snap({ x: 100, y: 69 }, co, [first], 'weak').snapped, false)
  assert.equal(snap({ x: 100, y: 69 }, co, [first], 'strong').point.p, 120)
  assert.equal(snap({ x: 100, y: 79 }, co, [first], 'off').point.p, 121)
})

test('Weak magnet can reach the nearest wick across adjacent candles and retain the free cursor', () => {
  const neighbour = { ...first, t: START + 4 * HOUR, h: 148, highAt: START + 5 * HOUR }
  const bars = [first, neighbour]
  const pos = { x: 100, y: 53 }
  const weak = snap(pos, co, bars, 'weak')
  assert.deepEqual(weak.point, { t: neighbour.highAt, p: 148, snapped: true })
  assert.deepEqual(weak.raw, snap(pos, co, bars, 'off').point)
  assert.equal(snap(pos, co, bars, 'strong').point.p, first.h)
  assert.equal(snap({ x: 96, y: 59 }, co, bars, 'weak').snapped, false)
})
test('Fibonacci levels stop at both anchors, including saved rays and reversed copies', () => {
  assert.deepEqual(ratios, [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1])
  const d = {
    tool: 'fib',
    points: [
      { t: START, p: 50 },
      { t: START + 40 * HOUR, p: 150 },
    ],
    ray: true,
    flip: true,
  }
  for (const fib of [
    d,
    { tool: 'fib', points: d.points },
    { ...d, points: d.points.slice().reverse(), projected: true },
  ]) {
    assert.equal(hit([fib], co, { x: 120, y: 100 }).index, -1)
    assert.equal(hit([fib], co, { x: 120, y: 15 }), undefined)
    assert.equal(hit([fib], co, { x: 80, y: 100 }), undefined)
    assert.equal(hit([fib], co, { x: 190, y: 100 }), undefined)
  }
})

test('Fibonacci right extension applies only to the chosen drawing and all seven levels', () => {
  const points = [
    { t: START, p: 50 },
    { t: START + 40 * HOUR, p: 150 },
  ]
  const other = { tool: 'fib', id: 'other', points }
  for (const reversed of [false, true]) {
    for (const flip of [false, true]) {
      const fib = {
        ...other,
        id: 'extended',
        points: reversed ? points.slice().reverse() : points,
        projected: reversed,
        flip,
        extendRight: true,
      }
      for (const ratio of ratios) {
        const y = co.y(50 + ratio * 100)
        assert.equal(hit([fib, other], co, { x: co.w - 1, y }).d, fib)
        assert.equal(hit([fib], co, { x: 80, y }), undefined)
        assert.equal(hit([{ ...fib, extendRight: false }], co, { x: 190, y }), undefined)
      }
      assert.equal(hit([fib], co, { x: 190, y: 15 }), undefined)
    }
  }
})

test('Extended Fibonacci levels remain selectable after panning past both endpoints', () => {
  const fib = {
    tool: 'fib',
    extendRight: true,
    points: [{ t: START - 200 * HOUR, p: 50 }, { t: START - 150 * HOUR, p: 150 }],
  }
  assert.equal(hit([fib], co, { x: 10, y: 100 }).index, -1)
  assert.equal(hit([{ ...fib, extendRight: false }], co, { x: 10, y: 100 }), undefined)
})
