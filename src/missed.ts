import { DAY, HOUR, type Candle, type Drawing } from './model.ts'
import { direction, type RiskPlan } from './risk.ts'
import { tick } from './position.ts'

export const minute = 60_000
export type Missed = {
  kind: '미체결' | '폐기'
  since?: number
  at: number
  reason: string
  fibId?: string
}

export const kstInput = (t: number) => new Date(t + 9 * HOUR).toISOString().slice(0, 16)
export const fromKst = (s: string) => Date.parse(s + ':00+09:00')

export function validMissed(m: Missed, snapshot?: Drawing[]) {
  const validTime = (t: number) => Number.isSafeInteger(t) && t > 0 && t < 1e14 && t % minute === 0
  return (
    !!m &&
    (m.kind === '미체결' || m.kind === '폐기') &&
    validTime(m.at) &&
    (m.since === undefined || (validTime(m.since) && m.since < m.at)) &&
    typeof m.reason === 'string' &&
    m.reason.length <= 4000 &&
    (m.fibId === undefined ||
      (typeof m.fibId === 'string' &&
        Array.isArray(snapshot) &&
        snapshot.some((d) => d?.id === m.fibId && d.tool === 'fib')))
  )
}

// Solve net reward >= 3 * net loss, then round toward the admissible side of the tick.
export function threeR(p: RiskPlan) {
  const sign = direction(p) === 'LONG' ? 1 : -1
  const boundary =
    ((sign - p.exitRate / 100) * (p.target + 3 * p.stop)) / (4 * (sign + p.entryRate / 100))
  const limit = sign === 1 ? Math.floor(10 * boundary + 1e-8) / 10 : Math.ceil(10 * boundary - 1e-8) / 10
  return direction({ ...p, entry: limit }) === direction(p) ? limit : undefined
}

export function fibPrices(d: Drawing) {
  const [a, b] = d.points
  const zero = d.flip ? a.p : b.p
  const one = d.flip ? b.p : a.p
  return { zero, one, mid: tick((zero + one) / 2), retrace: tick(zero + 0.618 * (one - zero)) }
}

// Only completed 1-minute bars in [from, to). Gaps must never look like missed levels.
export function reviewWindow(m: Missed, now: number) {
  const to = Math.min(m.at + DAY, Math.floor(now / minute) * minute)
  const from = m.since != null && m.at - m.since <= 7 * DAY ? m.since : m.at
  return { from, to }
}

export function analyseMissed(plan: RiskPlan, m: Missed, candles: Candle[], now: number) {
  const { from, to } = reviewWindow(m, now)
  const long = direction(plan) === 'LONG'
  if (
    to < m.at ||
    candles.length !== (to - from) / minute ||
    candles.some(
      (c, i) =>
        c.t !== from + minute * i ||
        !Number.isFinite(c.h) ||
        !Number.isFinite(c.l) ||
        c.h < c.l ||
        c.l <= 0,
    )
  )
    return
  const before = candles.slice(0, (m.at - from) / minute)
  const closest = before.length
    ? before.reduce((best, c) => ((long ? c.l < best.l : c.h > best.h) ? c : best))
    : undefined
  const extreme = closest && (long ? closest.l : closest.h)
  const reached = (p: number) => (extreme === undefined ? undefined : long ? extreme <= p : extreme >= p)
  let first: { at: number; level: '익절가' | '손절가' | '같은 봉' } | undefined
  for (const c of candles.slice(before.length)) {
    const tp = long ? c.h >= plan.target : c.l <= plan.target
    const sl = long ? c.l <= plan.stop : c.h >= plan.stop
    if (tp || sl) {
      first = { at: c.t, level: tp && sl ? '같은 봉' : tp ? '익절가' : '손절가' }
      break
    }
  }
  return { extreme, closestAt: closest?.t, reached, first, to, complete: to === m.at + DAY }
}
