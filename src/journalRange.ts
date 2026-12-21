import type { ExchangeSnapshot, History } from './exchange.ts'
import { startAt, type JournalItem } from './journal.ts'

// Select a real, closed position, never a row number, local day or rounded PnL.
export type GateStart = { id: string; include: boolean }

export function validGateStart(value: unknown): value is GateStart {
  if (!value || typeof value !== 'object') return false
  const v = value as GateStart
  return typeof v.id === 'string' && /^[a-zA-Z0-9_-]{1,90}$/.test(v.id) &&
    typeof v.include === 'boolean' && Object.keys(v).length === 2
}

type ClosedTrade = JournalItem & { closed: History }
const byClose = (a: History, b: History) =>
  a.at - b.at || (a.openedAt || 0) - (b.openedAt || 0) || a.id.localeCompare(b.id)

export function journalRange(items: JournalItem[], start?: GateStart) {
  const trades = items.filter((i): i is ClosedTrade => !!i.closed && !i.paper)
    .sort((a,b) => byClose(b.closed, a.closed))
  const anchor = start && trades.find(i => i.id === start.id)
  if (!anchor) return { items, trades, start: undefined, first: undefined, boundary: undefined }

  const includes = (h: History) => byClose(h, anchor.closed) >= (start.include ? 0 : 1)
  const first = trades.filter(i => includes(i.closed)).at(-1)
  const lastHidden = trades.find(i => !includes(i.closed))
  // Preserve the opening fills, even if the previous exit was in the same second.
  const from = first?.closed.openedAt || first?.openedAt ||
    (lastHidden ? lastHidden.closed.at + 1 : 0)
  const excluded = new Set<string>()
  for (const i of items) {
    if (i.paper || i.missed) continue
    if (i.closed ? !includes(i.closed) : i.observed && startAt(i) < from) {
      excluded.add(i.id)
      // A linked plan must not resurface as a new draft when its trade is hidden.
      if (i.planId) excluded.add(i.planId)
    }
  }
  return {
    items: items.filter(i => !excluded.has(i.id)), trades, first, start,
    boundary: { includes, from, lastClose: lastHidden?.closed.at },
  }
}

// Filtering is display-only. The importer must see the complete history for
// fill matching, including the previous close when a position reverses.
export function gateHistory<T extends ExchangeSnapshot>(
  data: T, boundary: ReturnType<typeof journalRange>['boundary'], ready: boolean,
): T {
  if (!ready) return { ...data, fills: [], history: [], events: [] }
  if (!boundary) return data
  const { from, includes, lastClose } = boundary
  const end = lastClose && lastClose % 1000 === 0 ? lastClose + 999 : lastClose
  return {
    ...data,
    history: data.history.filter(includes),
    fills: data.fills.filter(f => f.at >= from &&
      !(end && f.at <= end && f.closedQuantity === f.quantity)),
    events: data.events.filter(e => e.at >= from),
  }
}
