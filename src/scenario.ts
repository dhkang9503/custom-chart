import {
  anchorRanges,
  pair,
  type Drawing,
  HOUR,
  cyclePeriods, periods,
  transform,
  type AnchorRange,
  type Anchors,
  type Period,
  type Point,
  type View,
} from './model.ts'

type Common = {
  id: string
  title: string
  period: Period
  reason: string
  created: number
  updated: number
}
export type Fractal = { anchors: Anchors; anchorRange?: AnchorRange }
export type Macro = Common & {
  kind: 'macro'
  invalid: string
  support: number[]
  resistance: number[]
  path: Point[]
  fractal?: Fractal
  archived: boolean
}
export type Plan = Macro
export const closed = (p: Plan) => p.archived

// Normalize both halves of a cached workspace before comparing revisions.
// Retired plans must never cause a drawing reset or enqueue a shared save.
export function readLegacy(doc: { plans?: unknown; records?: unknown } | null) {
  if (doc && typeof doc === 'object') {
    if (Array.isArray(doc.plans)) doc.plans = doc.plans.filter(p => p?.kind !== 'trade')
    delete doc.records
  }
}

export function kst(t: number) {
  return new Date(t + 9 * HOUR).toISOString().slice(0, 16)
}
export function parsePrice(s: string) {
  const value = s.trim()
  return /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(value)
    ? Number(value.replaceAll(',', ''))
    : NaN
}
const money = (n: number) => Number.isFinite(n) && n > 0 && n < 1e9
const timestamp = (n: number) => Number.isFinite(n) && n > 0 && n < 1e13
const prices = (a: number[]) => Array.isArray(a) && a.length <= 8 && a.every(money)
const points = (ps: Point[]) =>
  Array.isArray(ps) &&
  ps.length <= 24 &&
  ps.every(
    (v, i) =>
      v &&
      timestamp(v.t) &&
      money(v.p) &&
      (!i || v.t > ps[i - 1].t) &&
      (v.snapped === undefined || v.snapped === true) &&
      Object.keys(v).every((k) => ['p', 't', 'snapped'].includes(k)),
  )
const common = ['id', 'kind', 'title', 'period', 'reason', 'created', 'updated']
const fields = {
  macro: [...common, 'invalid', 'support', 'resistance', 'path', 'fractal', 'archived'],
}
function validMap(f: Fractal) {
  return (
    !!f &&
    Object.keys(f).every((k) => ['anchors', 'anchorRange'].includes(k)) &&
    Array.isArray(f.anchors) &&
    f.anchors.length === 2 &&
    f.anchors.every(points) &&
    !!transform(f.anchors, 0, 'map') &&
    (f.anchorRange === undefined ||
      (Array.isArray(f.anchorRange) &&
        f.anchorRange.length === 2 &&
        anchorRanges(f.anchors[0].length).some(
          ([a, b]) => f.anchorRange![0] === a && f.anchorRange![1] === b,
        )))
  )
}
const shortText = (s: string) => typeof s === 'string' && s.length <= 800
export function problem(p: Plan): string {
  if (
    !p ||
    p.kind !== 'macro' ||
    typeof p.id !== 'string' ||
    !/^[\w-]{1,80}$/.test(p.id) ||
    typeof p.period !== 'string' ||
    !Object.hasOwn(cyclePeriods, p.period) ||
    !timestamp(p.created) ||
    !timestamp(p.updated) ||
    !shortText(p.reason) ||
    Object.keys(p).some((k) => !fields[p.kind].includes(k))
  )
    return '잘못된 시나리오 형식이에요.'
  if (typeof p.title !== 'string' || !p.title.trim() || p.title.length > 50)
    return '이름을 50자 이내로 입력해 주세요.'
  if (!shortText(p.invalid) || typeof p.archived !== 'boolean')
    return '무효화 조건을 확인해 주세요.'
  if (!prices(p.support) || !prices(p.resistance))
    return '지지선과 저항선에 각각 8개 이내의 가격을 입력해 주세요.'
  if (!points(p.path) || p.path.length === 1) return '예상 경로는 왼쪽부터 2~24점을 찍어 주세요.'
  if (p.fractal !== undefined && !validMap(p.fractal)) return '프랙탈 기준점이 올바르지 않아요.'
  return ''
}
export function validPlans(list: unknown): list is Plan[] {
  if (!Array.isArray(list) || list.length > 250 || list.some((p) => problem(p))) return false
  return (
    new Set(list.map((p) => p.id)).size === list.length &&
    new TextEncoder().encode(JSON.stringify(list)).length <= 96 * 1024
  )
}

// Fit the plan and the reference candle with horizontal room for the projected path.
export function planView(p: Plan, now: number, last?: number): View {
  const step = periods[p.period]
  const levels = [...p.support, ...p.resistance, ...p.path.map((v) => v.p)]
  if (last && !closed(p)) levels.push(last)
  const start = closed(p) ? p.created : now
  const times = p.path.map((v) => v.t)
  const lo = Math.min(start, ...times),
    hi = Math.max(start, ...times)
  const span = Math.max((hi - lo) * 1.6, step * 92)
  const center = lo + (hi - lo) / 2 - span * 0.09
  if (
    !levels.length ||
    (p.kind === 'macro' && !p.path.length && !p.support.length && !p.resistance.length)
  )
    return { span, center }
  const min = Math.min(...levels),
    max = Math.max(...levels)
  const distance = Math.max(max - min, max * 0.035, 1)
  return { span, center, scale: { mid: (max + min) / 2 - distance * 0.05, range: distance * 1.55 } }
}

// Opt-in shortcut for the two existing Fibonacci drawings. Use the widest
// rising leg and then the lowest subsequent falling leg endpoint on each pane.
export function drawingFractal(drawings: Drawing[]): Fractal | undefined {
  const anchors = pair((side) => {
    const fibs = drawings
      .filter((d) => d.side === side && d.tool === 'fib' && !d.projected)
      .map((d) => d.points.slice().sort((a, b) => a.t - b.t))
    const rise = fibs
      .filter(([a, b]) => b.p > a.p)
      .sort(([a, b], [x, y]) => y.p - x.p - (b.p - a.p))[0]
    if (!rise) return []
    const low = fibs
      .filter(([a, b]) => b.t > rise[1].t && b.p < a.p && b.p < rise[1].p)
      .map((v) => v[1])
      .sort((a, b) => a.p - b.p)[0]
    return low ? [...rise, low] : []
  })
  if (validMap({ anchors })) return { anchors }
}
