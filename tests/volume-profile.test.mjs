import test from 'node:test'
import assert from 'node:assert/strict'
import { DAY, HOUR, coordinates, visibleBars } from '../src/model.ts'
import { render, up } from '../src/draw.ts'
import { fourHourBars, profiles, volumeRows, volumeZones } from '../src/volumeProfile.ts'

const end = Date.UTC(2025, 6, 1)
const bar = (l, h, v, t = end) => ({ t, o: l, h, l, c: h, v })

test('estimated volume is conserved across partial bins, exact ticks and zero-range candles', () => {
  const rows = volumeRows([bar(10, 14, 40), bar(10.5, 12.5, 20), bar(14, 14, 4)], 4)
  assert.deepEqual(rows.map(r => r.volume), [15, 20, 15, 14])
  assert.equal(rows.reduce((s, r) => s + r.volume, 0), 64)
  assert.deepEqual(volumeRows([bar(100, 100, 7)], 48), [{low: 100, high: 100, volume: 7}])
  assert.deepEqual(volumeZones([], 'screen'), [])
  assert.deepEqual(volumeZones([bar(50, 100, 0)], 'fourHour'), [])
  assert.equal(volumeZones([bar(100, 148, 48)], 'screen').length, 1)
})

test('profiles rank distinct shelves, mark a single POC and respect independent limits', () => {
  const bars = [bar(100, 196, 96), ...[15, 30, 80, 10, 50, 90, 60].map((v, i) => bar(103+i*12, 103+i*12, v))]
  for (const source of ['screen', 'fourHour']) {
    const zones = volumeZones(bars, source)
    assert.equal(zones.length, source === 'screen' ? 5 : 3)
    assert.equal(zones.filter(z => z.poc !== undefined).length, 1)
    assert.ok(zones[0].low <= 163 && zones[0].high >= 163)
    assert.ok(zones[0].poc >= zones[0].low && zones[0].poc <= zones[0].high)
    zones.forEach((z, i) => {
      assert.equal(z.source, source)
      assert.equal(z.rank, i + 1)
      if (i) assert.ok(z.volume < zones[i - 1].volume)
    })
  }
})

test('screen profile moves with a 15m viewport and excludes off-screen volume', () => {
  const step = HOUR / 4
  const bars = Array.from({length: 24}, (_, i) =>
    i < 12 ? bar(100, 110, 20, end + i * step) : bar(200, 210, 1e5, end + i * step))
  const profile = (n, size) => volumeZones(visibleBars(bars, {center: end + n * step, span: size * step}, step), 'screen')
  assert.ok(profile(6, 8)[0].poc < 110)
  assert.ok(profile(18, 8)[0].poc > 200)
  assert.ok(profile(6, 24)[0].poc > 200)
})

test('4H profile uses 14 days of closed UTC groups, excluding gaps and future replay data', () => {
  const hours = Array.from({length: 16 * 24}, (_, i) => {
    const t = end - 15 * DAY + i * HOUR
    return t < end ? bar(100, 110, 2, t) : bar(900, 999, 1e8, t)
  })
  const bars = fourHourBars(hours, end + 4 * HOUR - 1)
  assert.equal(bars.length, 84)
  assert.equal(bars[0].t, end - 14 * DAY)
  assert.deepEqual(bars.at(-1), bar(100, 110, 8, end - 4 * HOUR))
  assert.deepEqual(fourHourBars(hours, end), bars)
  assert.equal(fourHourBars(hours.filter(b => b.t !== end - 2 * HOUR), end).length, 83)
  assert.equal(fourHourBars(hours, end + 4 * HOUR).at(-1).v, 4e8)
  assert.deepEqual(fourHourBars([], end), [])
})

test('both profiles paint shaded zones behind candles and only stroke their POC', () => {
  const events = []
  const ctx = new Proxy({
    measureText: () => ({width: 20}),
    fillRect(x, y, w, h) { events.push([this.fillStyle, x, y, w, h]) },
    setLineDash(dash) { this.dash = dash },
    stroke() { events.push([this.strokeStyle, this.dash]) },
  }, {get: (o, k) => o[k] ?? (() => {})})
  const co = coordinates(600, 320, {center: end, span: 24 * HOUR}, {mid: 100, range: 40})
  const zones = ['screen', 'fourHour'].flatMap(source => [1, 2, 4].map(rank => ({
    source, low: 100 + rank, high: 101 + rank, rank, poc: rank === 1 ? 101.5 : undefined,
  })))
  globalThis.window = {devicePixelRatio: 1}
  try {
    render({getContext: () => ctx}, {co, bars: [bar(99, 103, 3)], step: HOUR, drawings: [], anchors: [], zones})
    const candle = events.findIndex(e => e[0] === up)
    assert.ok(candle > 0)
    for (const {color} of Object.values(profiles)) {
      for (const alpha of ['2e', '1f', '0f'])
        assert.ok(events.slice(0, candle).some(e => e[0] === color + alpha && e[3] === co.w))
      const strokes = events.filter(([style, dash]) => Array.isArray(dash) && style.startsWith(color))
      assert.deepEqual(strokes, [[color + 'bf', [2, 4]]])
    }
  } finally { delete globalThis.window }
})
