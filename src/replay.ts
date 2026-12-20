import { bucket, clamp, lowerBound, type Candle, type Coords, type Point } from './model.ts'

// UTC intervals, including Monday-based weeks, are shared with aggregate().
export function replayBars(bars: Candle[], step: number, at: number, includeBar: boolean) {
  const until = bucket(at, step) + (includeBar ? step : 0)
  return bars.slice(0, lowerBound(bars, until))
}

export type TradePoint = Point & { name: '진입' | '종료' }

export function tradeMarks(points: TradePoint[], bars: Candle[], co: Coords, step: number) {
  const { w, h } = co
  const marks = points.flatMap((point) => {
    const t = bucket(point.t, step)
    const bar = bars[lowerBound(bars, t)]
    // No interpolation across missing bars or beyond a strict replay cutoff.
    if (!bar || bar.t !== t) return []
    const x = co.x(t)
    const y = co.y(point.p)
    if (x < 0 || x > w || y < 0 || y > h) return []
    // A Gate average can legitimately be outside the Binance candle. Keep the
    // price exact, and bridge only the gap to the wick.
    const wick = co.y(clamp(point.p, bar.l, bar.h))
    return [{ point, x, y, wick, high: co.y(bar.h), low: co.y(bar.l) }]
  })
  return marks.map(({ point, x, y, wick, high, low }, i) => {
    const other = marks[1 - i]
    const near = other && Math.abs(x - other.x) < 42
    const above = near ? y < other.y || (y === other.y && i === 0) : point.name === '종료'
    // Offset the caption from the wick on short bars. On long bars keep it
    // close to the price, to the side of the candle body.
    const edge = above ? Math.min(high, y) : Math.max(low, y)
    const lateral = Math.abs(edge - y) > 32 || (above ? edge < 26 : edge > h - 26)
    const dx = Math.min(17, Math.max(1, (co.x(bucket(point.t, step) + step) - x) * 0.35)) + 23
    const sign = x > w - 60 ? -1 : x < 60 ? 1 : i === 0 ? -1 : 1
    const labelX = clamp(x + (lateral ? sign * dx : 0), 18, w - 18)
    const labelY = clamp((lateral ? y : edge) + (above ? -16 : 16), 11, h - 11)
    return { point, x, y, wick, labelX, labelY }
  })
}
