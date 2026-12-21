import { sizeTicket } from './ticket.ts'
import { clamp, DAY, HOUR, periods, type Drawing, type Period, type View } from './model.ts'
import { type ExchangeSnapshot, type History } from './exchange.ts'
import { orderPrice } from './gateLayers.ts'
import { finalOrder, type FinalExit } from './positionReview.ts'
import { validMissed, type Missed } from './missed.ts'
import { sizePlan, type RiskPlan } from './risk.ts'

export type Stage = 'entry' | 'holding' | 'exit'
export type JournalItem = {
  id: string
  created: number
  side: 'LONG' | 'SHORT'
  period: Period
  title?: string
  tags?: string[]
  thesis?: string
  invalidation?: string
  memo?: string
  review?: string
  lesson?: string
  adherence?: '지켰다' | '일부 변경' | '이탈'
  plan?: RiskPlan
  snapshot?: Drawing[]
  // Only an explicit user action connects a saved draft to a Gate trade.
  planId?: string
  gateOrderId?: string
  paper?: boolean
  paperSince?: number
  paperExit?: 'TP' | 'SL'
  archived?: boolean
  missed?: Missed
  // Gate first observation and final summary are kept apart from editable notes.
  observed?: { at: number; entry: number; quantity: number; stop?: number; target?: number }
  openedAt?: number
  closed?: History
  finalExit?: FinalExit
  journalStart?: 'include' | 'after'
}

export type Book = { drawings: Drawing[]; items: JournalItem[] }
export const emptyBook: Book = { drawings: [], items: [] }
export const isTrade = (i: JournalItem) => !!i.observed || !!i.closed
export const isPaperTrade = (i: JournalItem) =>
  i.paper === true && !!i.plan && !i.observed && (!i.closed || i.closed.id === i.id)
export const startAt = (i: JournalItem) => i.missed?.since || i.missed?.at || i.openedAt || i.closed?.openedAt || i.paperSince || i.created
export const planOf = (i: JournalItem, items: JournalItem[]) => items.find((p) => p.id === i.planId) ?? i
export const sideName = (s: JournalItem['side']) => (s === 'LONG' ? '롱' : '숏')
export const stages = { entry: '진입', holding: '보유', exit: '종료' }
export const localStamp = (t: number) =>
  new Date(t + 9 * HOUR).toISOString().slice(5, 16).replace('T', ' ').replace('-', '/')
export const setupOptions = [
  '매물대',
  '피보나치',
  '프랙탈',
  '삼각수렴',
  '돌파',
  '되돌림',
  '지지',
  '저항',
  '채널',
  '휩쏘',
]
export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

// Keep entry evidence immutable. The current journal can supply newer or edited
// channels while retaining saved drawings which have since been removed.
export function reviewDrawings(saved: Drawing[], current: Drawing[], includeCurrent: boolean) {
  if (!includeCurrent || !current.length) return saved
  const byId = new Map(saved.map(d => [d.id, d]))
  for (const d of current) byId.set(d.id, d)
  return [...byId.values()]
}

export function journalView(step: number, at = Date.now(), width = 1000): View {
  const span = step * (width < 640 ? 72 : 144)
  return { center: at - span * 0.34, span }
}

export function phaseTime(item: JournalItem, phase: Stage, now = Date.now(), holdAt?: number) {
  if (item.missed && phase === 'holding') {
    const end = Math.min(now, item.missed.at + DAY)
    return holdAt ? clamp(holdAt, item.missed.at, end) : end
  }
  const end = item.missed?.at ?? item.closed?.at ?? now
  const start = Math.min(startAt(item), end)
  if (phase === 'entry') return start
  if (phase === 'exit') return end
  return holdAt ? clamp(holdAt, start, end) : Math.floor((start + end) / 2)
}

export function currentRecord(items: JournalItem[], snapshot: ExchangeSnapshot) {
  const pos = snapshot.position
  if (!pos) return
  const last = Math.max(0, ...snapshot.history.map((h) => h.at))
  return items.find((i) => !i.closed && i.side === pos.side && i.observed && i.observed.at > last)
}

// A buy can close a short just after the second recorded in position history.
// Undo fills in integer BTC units until the one-way position was flat or flipped.
// If the recent fill window is incomplete, keep the saved start time.
function openingTime(snapshot: ExchangeSnapshot, lastClose: number) {
  const pos = snapshot.position
  if (!pos) return
  const openingSide = pos.side === 'LONG' ? 'BUY' : 'SELL'
  const units = (btc: number) => Math.round(btc * 1e8)
  let remaining = units(pos.quantity)
  const fills = snapshot.fills.filter((f) => f.at >= lastClose && f.at > 0).sort((a, b) => b.at - a.at)
  for (const f of fills) {
    const size = units(f.quantity)
    if (!Number.isSafeInteger(size) || size <= 0) return
    if (f.side !== openingSide) {
      remaining += size
      continue
    }
    const closed = units(f.closedQuantity ?? 0)
    if (closed >= size) return
    remaining -= size - closed
    if (remaining === 0) return f.at
    if (remaining < 0 || closed > 0) return
  }
}

// Match only a trade observed while this position was open. An old unclosed
// record must never absorb a later trade merely because the direction matches.
export function importGate(book: Book, snapshot: ExchangeSnapshot, period: Period): Book {
  const items = [...book.items]
  let changed = false
  const history = snapshot.history
    .filter((h) => h.id && Number.isFinite(h.pnl) && h.at > 0 && ['LONG', 'SHORT'].includes(h.side))
    .sort((a, b) => a.at - b.at)
  for (const [index, h] of history.entries()) {
    const i = items.findIndex((v) => !v.paper && v.closed?.id === h.id)
    const finalExit = items[i]?.finalExit ?? finalOrder(h, snapshot.fills ?? [])
    const execution = finalExit ? { finalExit } : {}
    if (i >= 0) {
      const openedAt = h.openedAt || items[i].openedAt
      if (items[i].finalExit !== finalExit || items[i].openedAt !== openedAt || !same(items[i].closed, h)) {
        items[i] = { ...items[i], openedAt, closed: h, ...execution }
        changed = true
      }
      continue
    }
    const previous = history[index - 1]?.at ?? 0
    const live = items.findIndex(
      (v) =>
        !v.closed &&
        v.observed &&
        v.side === h.side &&
        v.observed.at > previous &&
        v.observed.at <= h.at + 999 &&
        (h.openedAt
          ? v.observed.at >= h.openedAt - 999
          : Math.abs((h.entryPrice ?? 0) - v.observed.entry) < 0.11),
    )
    if (live >= 0) items[live] = { ...items[live], openedAt: h.openedAt || items[live].openedAt, closed: h, ...execution }
    else
      items.push({
        id: 'gate-' + h.side + '-' + h.at + '-' + (h.openedAt || 0),
        created: h.openedAt || h.at,
        side: h.side,
        period: '15m',
        openedAt: h.openedAt || undefined,
        closed: h,
        ...execution,
      })
    changed = true
  }
  const pos = snapshot.position
  if (
    pos &&
    snapshot.syncedAt > Math.max(0, ...items.map((i) => (!i.paper && i.closed ? i.closed.at : 0)))
  ) {
    const last = history.at(-1)?.at ?? 0
    const first = openingTime(snapshot, last)
    const observed = currentRecord(items, snapshot)
    const protection = (kind: 'TP' | 'SL') => {
      const orders = snapshot.orders.filter(
        (o) => o.kind === kind && o.side === (pos.side === 'LONG' ? 'SELL' : 'BUY'),
      )
      const order = orders.find((o) => o.closeAll) ?? (orders.length === 1 ? orders[0] : undefined)
      return order ? orderPrice(order) : undefined
    }
    const stop = protection('SL'),
      target = protection('TP')
    if (!observed) {
      const openedAt = first ?? snapshot.syncedAt
      items.push({
        id: 'open-' + pos.side + '-' + (first ?? last),
        created: openedAt,
        side: pos.side,
        openedAt,
        period,
        observed: { at: snapshot.syncedAt, entry: pos.entryPrice, quantity: pos.quantity, stop, target },
        snapshot: book.drawings,
      })
      changed = true
    } else if (observed.observed) {
      const old = observed.observed
      // The sync clock has second precision. Never move the start to a later scale-in.
      const repair = first !== undefined && first <= old.at + 999 && first !== observed.openedAt
      if (repair || (!old.stop && stop) || (!old.target && target)) {
        items[items.indexOf(observed)] = {
          ...observed,
          ...(repair && { openedAt: first, created: first }),
          observed: { ...old, stop: old.stop ?? stop, target: old.target ?? target },
        }
        changed = true
      }
    }
  }
  // Link an immutable order plan to the opening execution, never to a later
  // position with the same side or price. Plan notes and manual links win.
  for (const ticket of snapshot.chartTickets ?? []) {
    if (!ticket.orderId || items.some(i => i.gateOrderId === ticket.orderId)) continue
    const first = ticket.firstFill ?? snapshot.fills?.filter(f => f.orderId === ticket.orderId)
      .sort((a,b) => a.at-b.at)[0]?.at
    if (!first) continue
    const side = ticket.plan.entry > ticket.plan.stop ? 'LONG' : 'SHORT'
    const candidates = items.filter(i => isTrade(i) && !i.paper && i.side === side &&
      Math.abs((i.openedAt || i.closed?.openedAt || 0) - first) <= 999 &&
      (!i.closed || i.closed.at >= first - 999))
    if (candidates.length !== 1) continue
    const i = candidates[0]
    if (i.planId || i.plan || i.gateOrderId) continue
    items[items.indexOf(i)] = { ...i, gateOrderId: ticket.orderId, plan: ticket.plan, period: ticket.period }
    changed = true
  }
  return changed ? { ...book, items } : book
}

// Re-apply automatic imports against the latest room after a simultaneous write.
// A second browser may have observed the same opening seconds earlier or
// matched a closing row to an existing journal ID. Never discard edited notes.
export function pendingNotes(base: JournalItem[], local: JournalItem[]) {
  const saved = new Set(base.map((i) => i.id))
  return local.filter(
    (i) =>
      saved.has(i.id) ||
      !isTrade(i) ||
      i.paper ||
      i.journalStart ||
      i.planId ||
      i.title ||
      i.tags?.length ||
      i.thesis ||
      i.invalidation ||
      i.memo ||
      i.review ||
      i.lesson ||
      i.adherence,
  )
}

// Apply server-owned progress before comparing notes in a three-way merge.
// Concurrent edits to the same notes still require conflict resolution.
export function paperProgress(items: JournalItem[], remote: JournalItem[]) {
  const changed = new Map(remote.filter(i => i.paperSince).map(i => [i.id,i]))
  return items.map(i => {
    const v = changed.get(i.id)
    if (!i.paper || !v || i.paperSince !== v.paperSince || i.closed || !same(i.plan,v.plan)) return i
    // Keep field order stable for the document's JSON equality comparison.
    const fields = Object.entries(v).filter(([k]) => ['openedAt','closed','paperExit'].includes(k))
    return { ...i, ...Object.fromEntries(fields) }
  })
}

export function metrics(items: JournalItem[]) {
  const done = items.filter((i) => i.closed)
  const n = done.length
  const pnl = done.reduce((sum, i) => sum + i.closed!.pnl, 0)
  const rated = done.filter((i) => i.adherence)
  const risks = done.flatMap((i) => {
    const plan = planOf(i, items).plan
    const sized = plan && (i.gateOrderId && !i.planId ? sizeTicket(plan) : sizePlan(plan))
    return sized && !('error' in sized) ? [i.closed!.pnl / sized.loss] : []
  })
  return {
    n,
    pnl,
    average: n ? pnl / n : null,
    win: n ? (done.filter((i) => i.closed!.pnl > 0).length * 100) / n : null,
    fees: done.reduce((s, i) => s + Math.abs(i.closed!.fee ?? 0), 0),
    funding: done.reduce((s, i) => s + (i.closed!.funding ?? 0), 0),
    kept: rated.filter((i) => i.adherence === '지켰다').length,
    rated: rated.length,
    meanR: risks.length ? risks.reduce((a, b) => a + b, 0) / risks.length : null,
    measured: risks.length,
  }
}

export function isItem(v: JournalItem) {
  if (
    !v ||
    typeof v.id !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,90}$/.test(v.id) ||
    !['LONG', 'SHORT'].includes(v.side) ||
    !Object.hasOwn(periods, v.period) ||
    typeof v.period !== 'string' ||
    !(v.created > 0 && Number.isSafeInteger(v.created) && v.created < 1e14)
  )
    return false
  for (const key of ['title', 'thesis', 'invalidation', 'memo', 'review', 'lesson', 'planId'] as const)
    if (v[key] !== undefined && (typeof v[key] !== 'string' || v[key].length > 4000)) return false
  if (
    v.tags !== undefined &&
    (!Array.isArray(v.tags) ||
      v.tags.length > 25 ||
      v.tags.some((t) => typeof t !== 'string' || t.length > 40))
  )
    return false
  if (v.plan !== undefined && (!v.plan || sizePlan(v.plan).side !== v.side)) return false
  if (v.gateOrderId !== undefined && (!isTrade(v) || v.paper || !v.plan ||
      typeof v.gateOrderId !== 'string' || !/^\d{1,24}$/.test(v.gateOrderId))) return false
  if (v.missed !== undefined && (!v.plan || v.planId !== undefined || v.paper || v.closed !== undefined ||
      v.observed !== undefined || v.openedAt !== undefined || !validMissed(v.missed, v.snapshot))) return false
  if (v.adherence !== undefined && !['지켰다', '일부 변경', '이탈'].includes(v.adherence)) return false
  if (v.paper !== undefined && typeof v.paper !== 'boolean') return false
  if (v.journalStart !== undefined &&
      (!v.closed || v.paper || (v.journalStart !== 'include' && v.journalStart !== 'after'))) return false
  if (v.archived !== undefined && typeof v.archived !== 'boolean') return false
  const timestamp = (n: number) => Number.isSafeInteger(n) && n >= 0 && n < 1e14
  if (v.paperSince !== undefined && (!isPaperTrade(v) || !timestamp(v.paperSince) || v.paperSince <= 0 ||
    (v.openedAt !== undefined && v.openedAt < v.paperSince) || (v.closed && !v.openedAt))) return false
  if (v.paperExit !== undefined && (!v.paperSince || !v.closed || !['TP','SL'].includes(v.paperExit))) return false
  const number = (n: unknown) => n == null || Number.isFinite(n)
  if (v.openedAt != null && !timestamp(v.openedAt)) return false
  const h = v.closed,
    o = v.observed
  const last = v.finalExit
  if (last !== undefined && (!h || v.paper || !last || !timestamp(last.at) || Math.abs(last.at - h.at) >= 1000 ||
    !Number.isFinite(last.price) || last.price <= 0 || !Number.isFinite(last.quantity) ||
    last.quantity <= 0 || (h.quantity != null && last.quantity > h.quantity))) return false
  if (
    h !== undefined &&
    (!h ||
      h.side !== v.side ||
      typeof h.id !== 'string' ||
      !timestamp(h.at) ||
      !timestamp(h.openedAt ?? 0) ||
      !Number.isFinite(h.pnl) ||
      ![h.entryPrice, h.exitPrice, h.fee, h.funding, h.quantity].every(number))
  )
    return false
  return (
    o === undefined ||
    (!!o &&
      timestamp(o.at) &&
      Number.isFinite(o.entry) &&
      Number.isFinite(o.quantity) &&
      number(o.stop) &&
      number(o.target))
  )
}
