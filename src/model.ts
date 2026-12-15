export const HOUR = 3600000
export const DAY = HOUR * 24
export const START = Date.UTC(2020, 2, 9)
export const SPLIT = Date.UTC(2022, 10, 7)
// Include the complete weekly bar labelled Nov 7, even when drilling into its hourly candles.
export const PAST_END = SPLIT + 7 * DAY
export const periods = {
  '1H': HOUR,
  '2H': 2 * HOUR,
  '3H': 3 * HOUR,
  '4H': 4 * HOUR,
  '1D': DAY,
  '1W': DAY * 7,
}
export const ratios = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1]
export type Period = keyof typeof periods
export type Side = 0 | 1
export type Pair<T> = [T, T]
export type Candle = {
  t: number
  o: number
  h: number
  l: number
  c: number
  v: number
  highAt?: number
  lowAt?: number
  closeAt?: number
}
export type Point = { t: number; p: number; snapped?: true }
export type XY = { x: number; y: number }
export type Mode = 'free' | 'sync' | 'map'
export type Magnet = 'off' | 'weak' | 'strong'
export type Tool = 'pointer' | 'fib' | 'line' | 'horizontal' | 'box' | 'channel' | 'measure'
export type Drawing = {
  id: string
  side: Side
  tool: Exclude<Tool, 'pointer'>
  points: Point[]
  projected?: boolean
  ray?: boolean
  flip?: boolean
}
export type Scale = { mid: number; range: number }
export type View = { center: number; span: number; scale?: Scale }
export type Anchors = Pair<Point[]>
export const pointCount = { fib: 2, line: 2, horizontal: 1, box: 2, channel: 3, measure: 2 }
export const opposite = (side: Side): Side => (side === 0 ? 1 : 0)
export const pair = <T>(fn: (s: Side) => T): Pair<T> => [fn(0), fn(1)]
export const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v))
export const date = (time: number) => new Date(time).toISOString().slice(0, 10).replaceAll('-', '.')
export const price = (p: number, decimals = 1) =>
  (Math.abs(p) < 0.5 * 10 ** -decimals ? 0 : p).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })
export const percent = (p: number) => (p > 0 ? '+' : '') + p.toFixed(2) + '%'
export function bucket(time: number, step: number) {
  const offset = step === 7 * DAY ? 4 * DAY : 0 // weekly candles open on Monday at 00:00 UTC
  return Math.floor((time - offset) / step) * step + offset
}
export function aggregate(candles: Candle[], step: number): Pair<Candle[]> {
  const result: Pair<Candle[]> = [[], []]
  function add(list: Candle[], bar: Candle) {
    const t = bucket(bar.t, step)
    const last = list.at(-1)
    if (last?.t === t) {
      last.c = bar.c
      last.closeAt = bar.t
      if (bar.h > last.h) {
        last.h = bar.h
        last.highAt = bar.t
      }
      if (bar.l < last.l) {
        last.l = bar.l
        last.lowAt = bar.t
      }
      last.v += bar.v
    } else if (step === HOUR) list.push(bar)
    else list.push({ ...bar, t, highAt: bar.t, lowAt: bar.t, closeAt: bar.t })
  }
  for (const bar of candles) {
    if (bar.t < START) continue
    if (bar.t < PAST_END) add(result[0], bar)
    if (bar.t >= SPLIT) add(result[1], bar)
  }
  return result
}
export function fullView(side: Side, step: number, now = Date.now()): View {
  const start = side === 0 ? START : SPLIT
  const end = bucket(side === 0 ? PAST_END - 1 : now, step)
  const span = (end - start + step) * 1.065
  return { center: (start + end) / 2 + span * 0.008, span }
}
export function lowerBound(data: Candle[], time: number) {
  let l = 0,
    r = data.length
  while (l < r) {
    const mid = (l + r) >>> 1
    if (data[mid].t < time) l = mid + 1
    else r = mid
  }
  return l
}
export function closest(data: Candle[], time: number) {
  const i = lowerBound(data, time)
  if (i === 0) return data[0]
  if (i === data.length || time - data[i - 1].t < data[i].t - time) return data[i - 1]
  return data[i]
}
export function visibleBars(data: Candle[], view: View, step: number) {
  const from = lowerBound(data, view.center - view.span / 2 - step / 2)
  return data.slice(from, lowerBound(data, view.center + view.span / 2 + step / 2))
}
export function autoScale(bars: Candle[], volume: boolean): Scale {
  let low = Infinity,
    high = -Infinity
  for (const bar of bars) {
    high = Math.max(high, bar.h)
    low = Math.min(low, bar.l)
  }
  if (!bars.length) return { mid: 0, range: 1 }
  const diff = Math.max(1, high - low)
  return { mid: (low + high) / 2 - diff * (volume ? 0.082 : 0), range: diff * (volume ? 1.46 : 1.29) }
}
export function transform(anchors: Anchors, side: Side, mode: Mode) {
  const [a, b] = anchors[side],
    [c, d] = anchors[opposite(side)]
  if (!a || !c || mode === 'free') return null
  if (mode === 'map' && (!b || !d || a.t >= b.t || c.t >= d.t || (b.p - a.p) * (d.p - c.p) <= 0))
    return null
  const timeRatio = mode === 'map' ? (d.t - c.t) / (b.t - a.t) : 1
  const priceRatio = mode === 'map' ? (d.p - c.p) / (b.p - a.p) : c.p / a.p
  const time = (t: number) => c.t + (t - a.t) * timeRatio
  const value = (p: number) => c.p + (p - a.p) * priceRatio
  return {
    time,
    value,
    timeRatio,
    priceRatio,
    point: ({ t, p }: Point): Point => ({ t: time(t), p: value(p) }),
    view: (view: View): View => ({
      center: time(view.center),
      span: view.span * timeRatio,
      scale:
        mode === 'map' && view.scale
          ? { mid: value(view.scale.mid), range: view.scale.range * priceRatio }
          : undefined,
    }),
  }
}
export function coordinates(w: number, h: number, view: View, scale: Scale, step = HOUR) {
  const x = (t: number) => w * (0.5 + (t - view.center) / view.span)
  const y = (p: number) => h * (0.5 - (p - scale.mid) / scale.range)
  const t = (pixel: number) => view.center + (pixel / w - 0.5) * view.span
  const p = (pixel: number) => scale.mid - (pixel / h - 0.5) * scale.range
  return {
    x,
    y,
    t,
    p,
    w,
    h,
    scale,
    view,
    xy: (point: Point): XY => ({ x: x(point.snapped ? bucket(point.t, step) : point.t), y: y(point.p) }),
  }
}
export type Coords = ReturnType<typeof coordinates>
const weakRadius = 10

export function snap(pos: XY, coords: Coords, data: Candle[], mode: Magnet) {
  const raw = { t: Math.round(coords.t(pos.x)), p: coords.p(pos.y) }
  const free = { point: raw, snapped: false, raw }
  if (mode === 'off' || !data.length) return free

  // On a dense chart the closest wick can belong to a neighbouring candle.
  const candidates =
    mode === 'strong'
      ? [closest(data, raw.t)]
      : data.slice(
          lowerBound(data, Math.floor(coords.t(pos.x - weakRadius))),
          lowerBound(data, Math.ceil(coords.t(pos.x + weakRadius)) + 1),
        )
  let nearest = Infinity
  let best: Point | undefined
  for (const bar of candidates) {
    const dx = coords.x(bar.t) - pos.x
    for (const [value, stamp] of [
      [bar.h, bar.highAt],
      [bar.l, bar.lowAt],
      [bar.o, bar.t],
      [bar.c, bar.closeAt],
    ] as const) {
      const dist = Math.hypot(dx, coords.y(value) - pos.y)
      if (dist < nearest) {
        best = { t: stamp ?? bar.t, p: value, snapped: true }
        nearest = dist
      }
    }
  }
  if (!best || (mode === 'weak' && nearest > weakRadius)) return free
  return { point: best, snapped: true, raw }
}
