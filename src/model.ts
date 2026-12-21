import type { PositionSettings } from './position.ts'

export const HOUR = 3600000
export const DAY = HOUR * 24
export const START = Date.UTC(2020, 2, 9)
export const SPLIT = Date.UTC(2022, 10, 7)
// Include the complete weekly bar labelled Nov 7, even when drilling into its hourly candles.
export const PAST_END = SPLIT + 7 * DAY
export const cyclePeriods = {
  '1H': HOUR,
  '2H': 2 * HOUR,
  '3H': 3 * HOUR,
  '4H': 4 * HOUR,
  '1D': DAY,
  '1W': DAY * 7,
}
export const periods = { '5m': HOUR / 12, '15m': HOUR / 4, '30m': HOUR / 2, ...cyclePeriods }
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
export type Tool = 'pointer' | 'fib' | 'line' | 'horizontal' | 'box' | 'channel' | 'measure' | 'position'
export const boxTones = {
  support: { name: '지지', color: '#a3ed67' },
  resistance: { name: '저항', color: '#ff6243' },
  watch: { name: '관찰', color: '#ffc45e' },
  reference: { name: '참고', color: '#9daac0' },
  blue: { name: '파랑', color: '#6fa7ff' },
  violet: { name: '보라', color: '#c49bff' },
} as const
export type BoxTone = keyof typeof boxTones
export const boxLabelLimit = 32
export const isBoxTone = (value: unknown): value is BoxTone =>
  typeof value === 'string' && Object.hasOwn(boxTones, value)
export const validBoxLabel = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= boxLabelLimit &&
  !/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/u.test(value)
export type Drawing = {
  id: string
  side: Side
  tool: Exclude<Tool, 'pointer'>
  points: Point[]
  risk?: PositionSettings
  projected?: boolean
  ray?: boolean
  extendRight?: boolean
  tone?: BoxTone
  flip?: boolean
  boxTone?: BoxTone
  boxLabel?: string
}
export function boxCaption({ boxTone, boxLabel }: Drawing) {
  const label = boxLabel?.trim() || ''
  if (boxTone !== 'support' && boxTone !== 'resistance') return label
  const role = boxTones[boxTone].name
  if (!label) return role
  return label.includes(role) ? label : role + ' · ' + label
}
export function boxColor(d: Drawing) {
  return boxTones[d.boxTone ?? (d.projected ? 'violet' : 'blue')].color
}
export function drawingColor(d: Drawing) {
  if (d.tool === 'box') return boxColor(d)
  if (d.tone && isBoxTone(d.tone)) return boxTones[d.tone].color
  return d.projected ? '#c49bff' : d.tool === 'measure' ? '#75dccc' : '#6fa7ff'
}
export function extended(d: Drawing) {
  // One-point horizontals historically spanned the entire chart.
  if (d.tool === 'horizontal') return d.extendRight !== false
  return d.extendRight ?? (d.tool === 'line' && !!d.ray)
}
export function toggleExtension(d: Drawing): Drawing {
  const next = { ...d, extendRight: !extended(d) }
  if (d.tool === 'line') delete next.ray
  return next
}
export function boxStart(d: Drawing) {
  return Math.min(d.points[0].t, d.points[1].t)
}
// Only move the time coordinate. Preserve both prices and the original end handle
// so turning extension back off always leaves a finite, editable box.
export function withBoxStart(d: Drawing, time: number): Drawing {
  const [a,b] = d.points
  const left = a.t <= b.t ? 0 : 1
  const points = d.points.slice()
  points[left] = { ...points[left], t: time, snapped: true }
  if (time >= points[1-left].t)
    points[1-left] = { ...points[1-left], t: time + Math.max(HOUR, Math.abs(a.t-b.t)) }
  return { ...d, points }
}
export type Scale = { mid: number; range: number }
export type View = { center: number; span: number; scale?: Scale }
export type Anchors = Pair<Point[]>
export const anchorNames = 'ABCD'
export type AnchorRange = [first: number, last: number] // inclusive indices into the saved pairs
export const pointCount = { fib: 2, line: 2, horizontal: 1, box: 2, channel: 3, measure: 2, position: 3 }
export const opposite = (side: Side): Side => (side === 0 ? 1 : 0)
export const pair = <T>(fn: (s: Side) => T): Pair<T> => [fn(0), fn(1)]
export const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v))
export const date = (time: number) => new Date(time).toISOString().slice(0, 10).replaceAll('-', '.')
export const price = (p: number, decimals = 1) =>
  (Math.abs(p) < 0.5 * 10 ** -decimals ? 0 : p).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })
export const money = (n?: number | null) => n == null || !Number.isFinite(n) ? '—' : price(n, 2)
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
export function anchorRanges(count: number): AnchorRange[] {
  const result: AnchorRange[] = []
  for (let size = count; size >= 2; size--)
    for (let first = 0; first + size <= count; first++)
      result.push([first, first + size - 1])
  return result
}

export function activeAnchors(anchors: Anchors, range?: AnchorRange): Anchors {
  return range ? pair((s) => anchors[s].slice(range[0], range[1] + 1)) : anchors
}

export function displayPoint(point: Point, step: number): Point {
  return point.snapped ? { t: bucket(point.t, step), p: point.p } : point
}

// Magnet points keep the wick's original hour in storage. Match their displayed
// candles at this interval unless two pivots would collapse into one candle.
export function displayAnchors(anchors: Anchors, step: number): Anchors {
  const shown = pair((s) => anchors[s].map((p) => displayPoint(p, step)))
  if (shown.some((points) => points.some((p, i) => i > 0 && p.t <= points[i - 1].t)))
    return pair((s) => anchors[s].map(({ t, p }) => ({ t, p })))
  return shown
}

export function validLeg(a: Point, b: Point) {
  return b.t > a.t && Math.abs(b.p - a.p) >= 0.01
}

export function transform(anchors: Anchors, side: Side, mode: Mode) {
  const src = anchors[side], dst = anchors[opposite(side)]
  if (mode === 'free' || !src.length || !dst.length) return null
  if (mode === 'map' && (src.length < 2 || src.length > anchorNames.length || src.length !== dst.length))
    return null

  // Use the same leg for time and price, including copies and points beyond the last pivot.
  const legs: {
    timeRatio: number
    priceRatio: number
    time: (t: number) => number
    value: (p: number) => number
  }[] = []
  for (let i = 0; i < (mode === 'map' ? src.length - 1 : 1); i++) {
    const a = src[i], b = src[i + 1], c = dst[i], d = dst[i + 1]
    if (mode === 'map' && (!validLeg(a, b) || !validLeg(c, d) || (b.p > a.p) !== (d.p > c.p)))
      return null
    const timeRatio = mode === 'map' ? (d.t - c.t) / (b.t - a.t) : 1
    const priceRatio = mode === 'map' ? (d.p - c.p) / (b.p - a.p) : c.p / a.p
    legs.push({
      timeRatio,
      priceRatio,
      time: (t: number) => c.t + (t - a.t) * timeRatio,
      value: (p: number) => c.p + (p - a.p) * priceRatio,
    })
  }
  function leg(t: number) {
    let i = 0
    while (i + 1 < legs.length && t >= src[i + 1].t) i++
    return i
  }
  function point({ t, p }: Point): Point {
    const part = legs[leg(t)]
    return { t: part.time(t), p: part.value(p) }
  }

  // Across pivots, fit the visible swing envelope
  // instead of making the price scale jump when the centre crosses a pivot.
  function envelope(points: Point[], left: number, right: number) {
    const values = points.map((pt, i) => {
      const t = clamp(src[i].t, left, right)
      if (t === src[i].t) return pt.p
      const k = leg(t)
      const fraction = clamp((t - src[k].t) / (src[k + 1].t - src[k].t), 0, 1)
      return points[k].p + fraction * (points[k + 1].p - points[k].p)
    })
    const low = Math.min(...values)
    return { low, range: Math.max(...values) - low }
  }
  function view({ center, span, scale }: View): View {
    const left = center - span / 2, right = center + span / 2
    const first = legs[leg(left)], last = legs[leg(right)]
    if (first === last) {
      return {
        center: first.time(center),
        span: span * first.timeRatio,
        scale: mode === 'map' && scale
          ? { mid: first.value(scale.mid), range: scale.range * first.priceRatio }
          : undefined,
      }
    }
    const start = first.time(left), end = last.time(right)
    const mapped: View = { center: (start + end) / 2, span: end - start }
    if (scale) {
      const a = envelope(src, left, right), b = envelope(dst, left, right)
      const ratio = a.range && b.range ? b.range / a.range : first.priceRatio
      mapped.scale = { mid: b.low + (scale.mid - a.low) * ratio, range: scale.range * ratio }
    }
    return mapped
  }
  return {
    timeRatio: legs[0].timeRatio,
    priceRatio: legs[0].priceRatio,
    time: (t: number) => legs[leg(t)].time(t),
    value: (p: number, t: number) => legs[leg(t)].value(p),
    point,
    view,
  }
}
// In fractal mode the past chart shares the current chart's horizontal axis.
// Timestamps in the stored views, candles and drawings always stay in local time.
export type TimeAxis = {
  view: View
  toAxis: (t: number) => number
  fromAxis: (t: number) => number
}
export function localView(view: View, fromAxis: (t: number) => number): View {
  const left = fromAxis(view.center - view.span / 2)
  const right = fromAxis(view.center + view.span / 2)
  return { ...view, center: (left + right) / 2, span: right - left }
}

export function coordinates(w: number, h: number, view: View, scale: Scale, step = HOUR, axis?: TimeAxis) {
  const window = axis?.view ?? view
  const x = (t: number) => w * (0.5 + ((axis ? axis.toAxis(t) : t) - window.center) / window.span)
  const y = (p: number) => h * (0.5 - (p - scale.mid) / scale.range)
  const t = (pixel: number) => {
    const time = window.center + (pixel / w - 0.5) * window.span
    return axis ? axis.fromAxis(time) : time
  }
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

// Shared by the renderer and the position tool. Use the actual displayed
// endpoint (including bucketed wicks), not the order of the two clicks.
export function fibLevels(d: Drawing, co: Coords) {
  const [p,q] = d.flip ? [d.points[1],d.points[0]] : d.points
  const a = co.xy(p), b = co.xy(q)
  const left = Math.min(a.x,b.x)
  const right = Math.max(a.x,b.x,d.extendRight ? co.w : -Infinity)
  return ratios.map(r => {
    const level = q.p + r * (p.p - q.p)
    return { left, right, y: co.y(level), level }
  })
}

export function fibEndpoint(pos: XY, co: Coords, visible: Drawing[]) {
  let nearest = weakRadius
  let point: Point | undefined
  for (const d of visible) {
    if (d.tool !== 'fib' || d.points.length !== 2) continue
    for (const { left,right,y,level } of fibLevels(d,co)) {
      if (left > co.w || right < 0 || right > co.w || y < 0 || y > co.h) continue
      const dist = Math.hypot(pos.x-right,pos.y-y)
      if (dist > nearest) continue
      nearest = dist
      // This is not an OHLC wick. Do not re-bucket its time when zooming.
      point = { t: Math.round(co.t(right)), p: Math.round(level*10)/10 }
    }
  }
  return point && { point, dist: nearest }
}

export function snap(pos: XY, coords: Coords, data: Candle[], mode: Magnet, positionTargets?: Drawing[]) {
  const raw = { t: Math.round(coords.t(pos.x)), p: coords.p(pos.y) }
  const free = { point: raw, snapped: false, raw }
  if (mode === 'off' || (!data.length && mode === 'strong')) return free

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
  if (mode === 'weak' && positionTargets) {
    const fib = fibEndpoint(pos, coords, positionTargets)
    if (fib && fib.dist <= nearest) return { point: fib.point, snapped: true, raw }
  }
  if (!best || (mode === 'weak' && nearest > weakRadius)) return free
  return { point: best, snapped: true, raw }
}
