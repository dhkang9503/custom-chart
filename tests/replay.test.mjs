import assert from 'node:assert/strict'
import test from 'node:test'
import { bucket, coordinates, periods } from '../src/model.ts'
import { replayBars, tradeMarks } from '../src/replay.ts'

const fill = Date.parse('2025-03-23T22:09:11+09:00')
const point = { name: '종료', t: fill, p: 103 }
const makeBar = (t) => ({ t, o: 98, c: 101, h: 105, l: 97, v: 2 })
const chart = (t, step) =>
  coordinates(840, 420, { center: t, span: 24 * step }, { mid: 100, range: 20 }, step)

test('replay includes the execution candle, never the next, and matches its center at all intervals', () => {
  for (const step of Object.values(periods)) {
    const start = bucket(fill, step)
    const bars = [start - step, start, start + step].map(makeBar)
    const co = chart(start, step)
    const shown = replayBars(bars, step, fill, true)
    assert.deepEqual(shown, bars.slice(0, 2))
    const [mark] = tradeMarks([point], shown, co, step)
    assert.equal(mark.x, co.x(start))
    assert.notEqual(mark.x, co.x(fill))
    assert.equal(mark.y, co.y(point.p))
    assert.equal(mark.y, mark.wick)
    const prior = replayBars(bars, step, fill, false)
    assert.deepEqual(prior, [bars[0]])
    assert.deepEqual(tradeMarks([point], prior, co, step), [])
    assert.deepEqual(tradeMarks([point], [bars[0], bars[2]], co, step), [])
  }
})

test('UTC boundaries match KST times, including exact opens and Monday weekly bars', () => {
  const step = periods['15m']
  const start = Date.parse('2025-03-23T13:00:00Z')
  assert.equal(bucket(fill, step), start)
  assert.equal(bucket(fill, periods['5m']), start + 300000)
  assert.equal(bucket(fill, periods['1W']), Date.parse('2025-03-17T00:00:00Z'))
  const bars = [start - step, start].map(makeBar)
  assert.deepEqual(replayBars(bars, step, start, true), bars)
  assert.deepEqual(replayBars(bars, step, start, false), [bars[0]])
  assert.deepEqual(replayBars(bars, step, start - 1, true), [bars[0]])
})

test('same-candle trade labels separate and Gate prices outside a wick are not overwritten', () => {
  const step = periods['15m']
  const t = bucket(fill, step)
  const bars = [makeBar(t)]
  const co = chart(t, step)
  const entry = { name: '진입', t: fill - 50000, p: 108 }
  const [a, b] = tradeMarks([entry, { ...point, p: 108 }], bars, co, step)
  assert.equal(a.x, b.x)
  assert.equal(a.y, co.y(108))
  assert.equal(a.wick, co.y(105))
  assert.ok(Math.abs(a.labelY - b.labelY) >= 20)
  const [low] = tradeMarks([{ ...point, p: 95 }], bars, co, step)
  assert.equal(low.y, co.y(95))
  assert.equal(low.wick, co.y(97))
})
