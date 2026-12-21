import { clamp, type Coords, type Drawing, type Point, type XY } from './model.ts'
import { direction, sizeAtStop, sizePlan, type Levels, type RiskPlan } from './risk.ts'

// Store the resolved USDT limit. A balance update or a different device must
// not silently resize a drawing. The reference balance never goes on the wire.
export type PositionSettings = Omit<RiskPlan, keyof Levels> & { percent?: number }
export const priceKeys = ['entry', 'stop', 'target'] as const
export const positionLabels = ['진입가', '손절가', '익절가'] as const
// Completed drawings keep the original wire format on every device.
const storedKeys = ['entry', 'target', 'stop'] as const
export const tick = (p: number) => Number(p.toFixed(1))
export const baseRisk: PositionSettings = {
  leverage: 10,
  budget: 5,
  entryRate: 0.05,
  exitRate: 0.05,
  takerRate: 0.05,
}

export function settingsOf(plan: PositionSettings, percent?: number): PositionSettings {
  const { budget, leverage, entryRate, exitRate, takerRate } = plan
  return { budget, leverage, entryRate, exitRate, takerRate, ...(percent !== undefined && { percent }) }
}
export function positionPlan(d: Drawing): RiskPlan {
  const [entry, target, stop] = d.points
  return {
    ...settingsOf(d.risk ?? baseRisk),
    entry: entry?.p,
    target: target?.p,
    stop: stop?.p,
  }
}
export function withPlan(d: Drawing, plan: RiskPlan, percent?: number): Drawing {
  return {
    ...d,
    risk: settingsOf(plan, percent),
    points: d.points.map((p, i) => ({ ...p, p: plan[storedKeys[i]] })),
  }
}

export function validSettings(r: PositionSettings | undefined): boolean {
  return (
    !!r &&
    typeof r === 'object' &&
    Object.keys(r).every((k) => Object.hasOwn(baseRisk, k) || k === 'percent') &&
    Number.isFinite(r.leverage) &&
    r.leverage >= 1 &&
    r.leverage <= 125 &&
    Number.isFinite(r.budget) &&
    r.budget > 0 &&
    r.budget <= 1e9 &&
    (r.percent === undefined || (Number.isFinite(r.percent) && r.percent > 0 && r.percent <= 100)) &&
    [r.entryRate, r.exitRate, r.takerRate].every((n) => Number.isFinite(n) && n >= 0 && n <= 5)
  )
}

export function validPosition(d: Drawing) {
  if (d.tool !== 'position') return d.risk === undefined
  return (
    validSettings(d.risk) &&
    d.points.length === 3 &&
    d.points.every((p) => p.p > 0 && p.p < 1e9) &&
    !!direction(positionPlan(d))
  )
}

// Draft points follow the click order. At the third point, store the full
// target point (including its timestamp and magnet) ahead of the stop.
export function addPositionPoint(points: Point[], point: Point) {
  const next = { ...point, p: tick(point.p) }
  return points.length === 2 ? [points[0], next, points[1]] : [...points, next]
}

export function positionLevelIndex(d: Drawing, index: number) {
  return d.points.length === 2 && index === 1 ? 2 : index
}

export function positionResult(d: Drawing): ReturnType<typeof sizeAtStop> | ReturnType<typeof sizePlan> {
  if (d.points.length === 2) {
    const [entry, stop] = d.points
    return sizeAtStop({ ...(d.risk ?? baseRisk), entry: entry.p, stop: stop.p })
  }
  return sizePlan(positionPlan(d))
}

export function positionStepError(points: Point[]) {
  const entry = points[0]?.p
  const stop = points.length === 2 ? points[1].p : points[2]?.p
  const target = points[1]?.p
  if (points.some((p) => !Number.isFinite(p.p) || p.p <= 0 || p.p >= 1e9))
    return '유효한 가격을 선택해 주세요.'
  if (points.length >= 2 && entry === stop) return '손절가는 진입가와 다르게 찍어 주세요.'
  if (points.length === 3 && !direction({ entry, target, stop }))
    return stop < entry
      ? '롱 익절가는 진입가 위에 찍어 주세요.'
      : '숏 익절가는 진입가 아래에 찍어 주세요.'
}

// A touch crosshair remains on the last confirmed price. Do not render
// a second level until the next price is a valid preview.
export function previewPosition(d: Drawing, point: Point): Drawing {
  const points = addPositionPoint(d.points, point)
  return positionStepError(points) ? d : { ...d, points }
}

// Price drags only change price. Dragging a label that's offset from a tight
// stop uses the delta from pointer-down so the line doesn't jump to the finger.
export function dragPosition(d: Drawing, index: number, dp: number, dt: number): Drawing {
  const points = d.points.map((p, i) => {
    if (index < 0) return { p: tick(p.p + dp), t: Math.round(p.t + dt) }
    return index === i ? { ...p, p: tick(p.p + dp) } : p
  })
  return { ...d, points }
}

export function positionLayout(d: Drawing, co: Coords) {
  const xs = d.points.map((p) => co.xy(p).x)
  const left = xs[0]
  const right = d.extendRight ? co.w : Math.max(left + Math.min(172, co.w * 0.55), ...xs)
  const ys = d.points.map((p) => co.y(p.p))
  const top = Math.min(...ys),
    bottom = Math.max(...ys)
  if (co.w < 60 || co.h < 40 || left > co.w || right < 0 || bottom < 0 || top > co.h) return
  const labelWidth = Math.min(158, co.w - 6)
  const labelX = clamp(Math.min(right, co.w) - labelWidth - 3, 3, co.w - labelWidth - 3)
  const rows = ys
    .map((y, i) => ({ y, i }))
    .filter((v) => v.y >= 0 && v.y <= co.h)
    .sort((a, b) => a.y - b.y)
  const gap = Math.min(23, (co.h - 22) / Math.max(rows.length - 1, 1))
  let prev = -gap
  const labels = rows.map(({ i, y }, n) => {
    prev = clamp(y, Math.max(11, prev + gap), co.h - 11 - gap * (rows.length - n - 1))
    return { i, y: prev, x: labelX, width: labelWidth }
  })
  return { left, right, top, bottom, labels, ys }
}
type Shape = NonNullable<ReturnType<typeof positionLayout>>
export type PositionShapes = Map<string, Shape>

// Give the selected drawing first choice of space. Keep lower-priority
// prices aligned with their lines and compact them before dropping a label.
export function positionShapes(drawings: Drawing[], co: Coords, selected?: string) {
  const shapes: PositionShapes = new Map()
  const occupied: Shape['labels'] = []
  const ordered = drawings
    .filter((d) => d.tool === 'position')
    .reverse()
    .sort((a, b) => Number(b.id === selected) - Number(a.id === selected))
  for (const d of ordered) {
    const shape = positionLayout(d, co)
    if (!shape) continue
    shape.labels = shape.labels.filter((l) => {
      const near = occupied.filter((t) => Math.abs(t.y - l.y) < 22)
      const free = (x: number, w: number) =>
        near.every((t) => x + w + 2 <= t.x || x >= t.x + t.width + 2)
      if (!free(l.x, l.width)) {
        for (const width of [l.width, 99]) {
          const candidates = near
            .flatMap((t) => [t.x - width - 3, t.x + t.width + 3])
            .filter(
              (x) => x >= 2 && x + width <= co.w - 2 && x <= shape.right && x + width >= shape.left,
            )
            .sort((a, b) => Math.abs(a - l.x) - Math.abs(b - l.x))
          const x = candidates.find((v) => free(v, width))
          if (x !== undefined) {
            l.x = x
            l.width = width
            break
          }
        }
        if (!free(l.x, l.width)) return false
      }
      occupied.push(l)
      return true
    })
    shapes.set(d.id, shape)
  }
  return shapes
}
export function positionHit(d: Drawing, co: Coords, mouse: XY, shapes?: PositionShapes) {
  const geom = shapes ? shapes.get(d.id) : positionLayout(d, co)
  if (!geom) return
  const { left, right, top, bottom, labels, ys } = geom
  const tag = labels.find(
    (l) => mouse.x >= l.x && mouse.x <= l.x + l.width && Math.abs(mouse.y - l.y) <= 10,
  )
  if (tag) return { d, index: tag.i }
  if (mouse.x < left - 6 || mouse.x > right + 6) return
  const nearest = ys
    .map((y, i) => ({ i, dist: Math.abs(mouse.y - y) }))
    .sort((a, b) => a.dist - b.dist)[0]
  if (nearest.dist < 9) return { d, index: nearest.i }
  if (mouse.y > top && mouse.y < bottom) return { d, index: -1 }
}
