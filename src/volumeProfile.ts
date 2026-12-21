import { bucket, DAY, HOUR, lowerBound, type Candle } from './model.ts'

export const profiles = {
  screen: { name: '화면 매물대', color: '#bb96ff', rows: 48, limit: 5 },
  fourHour: { name: '4H 매물대', color: '#70cbff', rows: 96, limit: 3, minStrength: 0.2 },
} as const
export type Profile = keyof typeof profiles
export type VolumeZone = {
  source: Profile
  low: number
  high: number
  volume: number
  rank: number
  poc?: number
  // Side rank is for the tooltip only. Both sides share one POC and intensity scale.
  fourHour?: { side: 'above' | 'below' | 'inside'; sideRank: number; strength: number }
}

// Anchor the longer profile to the last visible candle, including during replay.
// Only complete groups of four consecutive UTC hours are eligible.
export function fourHourBars(hourly: Candle[], cutoff: number) {
  const end = bucket(cutoff, 4 * HOUR)
  const result: Candle[] = []
  for (let i = lowerBound(hourly, end - 14 * DAY); i + 3 < hourly.length; i++) {
    const first = hourly[i]
    if (first.t >= end) break
    if (first.t % (4 * HOUR) || hourly[i + 3].t !== first.t + 3 * HOUR) continue
    const group = hourly.slice(i, i + 4)
    result.push({
      t: first.t, o: first.o, c: group[3].c,
      h: Math.max(...group.map(b => b.h)), l: Math.min(...group.map(b => b.l)),
      v: group.reduce((total, b) => total + b.v, 0),
    })
    i += 3
  }
  return result
}

// OHLCV has no trade-by-price breakdown. Distribute each candle's BTC volume
// by its overlap with each price row. Integer tenths keep tick boundaries stable.
export function volumeRows(bars: Candle[], count: number) {
  let low = Infinity, high = -Infinity
  for (const b of bars) {
    if (b.v <= 0) continue
    low = Math.min(low, Math.round(b.l * 10))
    high = Math.max(high, Math.round(b.h * 10))
  }
  if (high < low) return []
  const width = Math.max(1, Math.ceil((high - low) / count))
  const n = Math.max(1, Math.ceil((high - low) / width))
  const sums = new Float64Array(n)
  const index = (price: number) => Math.min(n - 1, Math.floor((price - low) / width))
  for (const b of bars) {
    if (b.v <= 0) continue
    const from = Math.round(b.l * 10), to = Math.round(b.h * 10)
    if (from === to) {
      sums[index(from)] += b.v
      continue
    }
    const last = index(to)
    for (let i = index(from); i <= last; i++) {
      const edge = low + i * width
      const overlap = Math.min(to, edge + width) - Math.max(from, edge)
      sums[i] += b.v * overlap / (to - from)
    }
  }
  return Array.from(sums, (volume, i) => ({
    low: (low + i * width) / 10,
    high: Math.min(high, low + (i + 1) * width) / 10,
    volume,
  }))
}

function rankedPeaks(bars: Candle[], source: Profile) {
  const bins = volumeRows(bars, profiles[source].rows)
  const peaks: number[] = []
  // A flat shelf is a single peak. Avoid filling the chart with adjacent rows.
  for (let i = 0; i < bins.length; i++) {
    const start = i, v = bins[i].volume
    while (bins[i + 1]?.volume === v) i++
    if (v > (bins[start - 1]?.volume ?? 0) && v > (bins[i + 1]?.volume ?? 0))
      peaks.push(Math.floor((start + i) / 2))
  }
  peaks.sort((a, b) => bins[b].volume - bins[a].volume)
  const selected: number[] = []
  for (const i of peaks) {
    if (selected.every(j => Math.abs(j - i) >= 3)) selected.push(i)
    if (source === 'screen' && selected.length === profiles.screen.limit) break
  }
  return selected.map((i, index) => {
    const row = bins[i]
    const poc = index === 0 ? Math.round((row.low + row.high) * 5) / 10 : undefined
    return { ...row, source, rank: index + 1, poc }
  })
}

export function volumeZones(bars: Candle[], source: Profile, price = bars.at(-1)?.c): VolumeZone[] {
  const peaks = rankedPeaks(bars, source)
  if (source === 'screen') return peaks
  if (price === undefined || !Number.isFinite(price) || !peaks.length) return []

  const { limit, minStrength } = profiles.fourHour
  const count = { above: 0, below: 0, inside: 0 }
  const zones: VolumeZone[] = []
  for (const peak of peaks) {
    const strength = peak.volume / peaks[0].volume
    if (strength < minStrength) break
    // An exact touch on either edge counts as inside, without using either quota.
    const side = price < peak.low ? 'above' : price > peak.high ? 'below' : 'inside'
    if (count[side] >= (side === 'inside' ? 1 : limit)) continue
    zones.push({ ...peak, fourHour: { side, sideRank: ++count[side], strength } })
  }
  return zones
}
