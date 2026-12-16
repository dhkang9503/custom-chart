import { closed, kst, validPlans, type Plan, type Trade } from './scenario.ts'

// Server-owned observation data is deliberately outside the editable plans.
// Cursors are exclusive right boundaries, in Binance UTC milliseconds.
export type Observation = {
  id: string
  original: Trade
  start: number
  cursor: number
  min?: number
  max?: number
  last?: number
  touched?: number
  ended?: number
  exit?: number
  cause?: '폐기선 도달' | '기한 만료' | '수동 종료'
  failure?: string
  nextId?: number
  until?: number
}
export const MINUTE = 60000
const floor = (t: number) => Math.floor(t / MINUTE) * MINUTE
const pending = (t: Trade, r: Observation) => t.stage === '대기' && !r.touched
export const isLive = (t: Plan): t is Trade => t.kind === 'trade' && !closed(t)
export const activeTrade = (plans: Plan[]) => plans.find(isLive)

export function syncRecords(old: Plan[], plans: Plan[], records: Observation[], now: number) {
  const before = new Map(old.filter((p): p is Trade => p.kind === 'trade').map((t) => [t.id, t]))
  const prior = new Map(records.map((r) => [r.id, r]))
  return plans
    .filter((p): p is Trade => p.kind === 'trade')
    .map((t) => {
      const prev = before.get(t.id)
      const r = prior.get(t.id)
      if (!r || !prev || (closed(prev) && !closed(t))) {
        const start = prev && !r ? Math.min(t.created, now) : now
        const fresh: Observation = { id: t.id, original: { ...t }, start, cursor: start }
        if (closed(t)) {
          fresh.ended = now
          fresh.cause = '수동 종료'
        }
        return fresh
      }
      if (closed(t)) {
        if (r.ended && t.stage === prev.stage) return r
        return { ...r, ended: now, cause: '수동 종료' as const, exit: r.last, failure: undefined }
      }
      // A change to the monitored prices is prospective. Editing notes, TP or SL
      // must not clear a possible fill or replay prices under a different rule.
      if (
        t.stage === '대기' &&
        (prev.stage !== '대기' ||
          (!r.touched &&
            (['low', 'high', 'trigger', 'cancel', 'deadline', 'side'] as const).some(
              (k) => prev[k] !== t[k],
            )))
      ) {
        return {
          ...r,
          cursor: now,
          touched: undefined,
          failure: undefined,
          nextId: undefined,
          until: undefined,
        }
      }
      return r
    })
}
export function nextCheck(t: Trade, r: Observation, now: number) {
  if (r.failure) return now + (/^HTTP (403|418|429|451)$/.test(r.failure) ? 15 * MINUTE : 30000)
  const target = Math.min(
    floor(r.cursor) + MINUTE,
    pending(t, r) && t.deadline ? t.deadline : Infinity,
  )
  return Math.max(now + 2200, target + 3500)
}
export type Reader = (path: string) => Promise<unknown[]>
export async function getMarket(path: string): Promise<unknown[]> {
  const res = await fetch('https://fapi.binance.com/fapi/v1/' + path, {
    signal: AbortSignal.timeout(9000),
    cache: 'no-store',
  })
  if (!res.ok) throw Error('HTTP ' + res.status)
  const data = await res.json()
  if (!Array.isArray(data)) throw Error('data')
  return data
}
// Both diagnostics exercise the exact API used by the watcher. A quiet
// three-second window is possible, so look for a trade in the entire minute.
export async function probeMarket(now: number, read: Reader = getMarket) {
  const end = floor(now - 3500)
  const window = 'startTime=' + (end - MINUTE) + '&endTime=' + (end - 1) + '&limit=1'
  try {
    const bars = await read('klines?symbol=BTCUSDT&interval=1m&' + window)
    const ticks = await read('aggTrades?symbol=BTCUSDT&' + window)
    const bar = bars[0]
    const tick = ticks[0] as { T: number; p: string; a: number } | undefined
    const ok =
      Array.isArray(bar) &&
      bar[0] === end - MINUTE &&
      bar[6] === end - 1 &&
      !!tick &&
      tick.T >= end - MINUTE &&
      tick.T < end &&
      Number.isSafeInteger(tick.a) &&
      Number(tick.p) > 0
    return { ok, end }
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error && /^HTTP \d+$/.test(e.message) ? e.message : '시세 응답 없음',
    }
  }
}

function observe(r: Observation, low: number, high: number, last: number) {
  r.min = Math.min(r.min ?? low, low)
  r.max = Math.max(r.max ?? high, high)
  r.last = last
}
function hit(t: Trade, low: number, high: number) {
  return t.cancel !== undefined && (t.trigger === '이하' ? low <= t.cancel : high >= t.cancel)
}
function zone(t: Trade, low: number, high: number) {
  return high >= t.low && low <= t.high
}
function finish(r: Observation, when: number, cause: Observation['cause']) {
  r.cause = cause
  r.ended = when
  r.exit = r.last
  delete r.nextId
  delete r.until
}

// A candle covering the registration instant could contain a pre-registration
// wick. Replay only trades within [cursor,end). For a barrier candle, also
// replay to record the actual price and stop collecting at the first touch.
async function replay(t: Trade, r: Observation, end: number, read: Reader) {
  const start = r.cursor
  let from = r.nextId
  for (let page = 0; page < 4; page++) {
    const query =
      from === undefined ? 'startTime=' + start + '&endTime=' + (end - 1) : 'fromId=' + from
    const trades = await read('aggTrades?symbol=BTCUSDT&' + query + '&limit=1000')
    let previous = start
    for (const item of trades) {
      const row = item as { a: number; T: number; p: string }
      const at = row.T,
        p = Number(row.p)
      if (
        !Number.isSafeInteger(row.a) ||
        (from !== undefined && row.a !== from) ||
        !Number.isSafeInteger(at) ||
        at < previous ||
        !Number.isFinite(p) ||
        p <= 0
      )
        throw Error('tick')
      if (at >= end) {
        r.cursor = end
        delete r.nextId
        delete r.until
        return
      }
      previous = at
      from = row.a + 1
      const low = Math.min(p, r.last ?? p),
        high = Math.max(p, r.last ?? p)
      observe(r, p, p, p)
      if (pending(t, r)) {
        if (zone(t, low, high)) r.touched = at
        else if (hit(t, p, p)) {
          finish(r, at, '폐기선 도달')
          r.cursor = at + 1
          return
        }
      }
    }
    if (trades.length < 1000) {
      if (!trades.length && !from && end - start > 3000) throw Error('empty')
      r.cursor = end
      delete r.nextId
      delete r.until
      return
    }
  }
  // A volatile minute can contain tens of thousands of trades. Continue on
  // the next alarm, by ID, including trades with identical timestamps.
  r.nextId = from
  r.until = end
}
async function advance(t: Trade, r: Observation, now: number, read: Reader) {
  if (closed(t) || r.ended) return
  const safe = now - 3000
  const deadline = pending(t, r) ? t.deadline : undefined
  const end = deadline && deadline <= safe ? deadline : floor(safe)
  if (r.until) await replay(t, r, r.until, read)
  else if (r.cursor < end) {
    if (floor(r.cursor) !== r.cursor || end - r.cursor < MINUTE) {
      await replay(t, r, Math.min(end, floor(r.cursor) + MINUTE), read)
    } else {
      const count = Math.min(499, Math.floor((end - r.cursor) / MINUTE))
      const rows = await read(
        'klines?symbol=BTCUSDT&interval=1m&startTime=' +
          r.cursor +
          '&endTime=' +
          (r.cursor + count * MINUTE - 1) +
          '&limit=' +
          count,
      )
      if (!rows.length || rows.length > count) throw Error('empty')
      for (const row of rows) {
        if (!Array.isArray(row) || row[0] !== r.cursor || row[6] !== r.cursor + MINUTE - 1)
          throw Error('gap')
        const [op, hi, lo, cl] = row.slice(1, 5).map(Number)
        if (
          ![op, hi, lo, cl].every((n) => n > 0 && Number.isFinite(n)) ||
          lo > Math.min(op, cl) ||
          hi < Math.max(op, cl)
        )
          throw Error('candle')
        if (pending(t, r)) {
          const entry = zone(t, Math.min(lo, r.last ?? lo), Math.max(hi, r.last ?? hi))
          const cancel = hit(t, lo, hi)
          // No inference of a fill or a loss from OHLC ordering.
          if (entry) r.touched = r.cursor
          else if (cancel) {
            await replay(t, r, r.cursor + MINUTE, read)
            if (!r.ended && !r.touched && !r.until) throw Error('missing trigger')
            break
          }
        }
        observe(r, lo, hi, cl)
        r.cursor += MINUTE
      }
    }
  }
  if (!r.ended && pending(t, r) && deadline && deadline <= safe && r.cursor >= deadline)
    finish(r, deadline, '기한 만료')
}
export async function checkTrade(
  t: Trade,
  prior: Observation,
  now: number,
  read: Reader = getMarket,
): Promise<Observation> {
  const next = { ...prior }
  delete next.failure
  try {
    await advance(t, next, now, read)
    return next
  } catch (error) {
    // All-or-nothing cursor, including on a gap in the middle of a batch.
    return {
      ...prior,
      failure:
        error instanceof Error && /^HTTP \d+$/.test(error.message) ? error.message : '시세 누락',
    }
  }
}
export function applyResult(plans: Plan[], r: Observation): Plan[] {
  if (!r.ended || !r.cause || r.cause === '수동 종료') return plans
  return plans.map((t) =>
    t.kind === 'trade' && t.id === r.id && t.stage === '대기'
      ? { ...t, stage: '폐기', updated: r.ended! }
      : t,
  )
}

// A previous Worker may still be serving a room during a rollout. It can
// sync plan edits but cannot store observations. Preserve the reason in the
// existing review field as well so both devices see why the plan ended.
export function legacyResult(plans: Plan[], r: Observation): Plan[] {
  const updated = applyResult(plans, r)
  if (!r.ended || updated === plans) return updated
  const note =
    '자동 폐기 · ' +
    r.cause +
    ' · ' +
    kst(r.ended).replace('T', ' ') +
    ' KST' +
    (r.exit === undefined ? '' : ' · ' + r.exit)
  const annotated = updated.map((p) =>
    p.id === r.id && p.kind === 'trade'
      ? { ...p, review: [p.review, note].filter(Boolean).join('\n') }
      : p,
  )
  return validPlans(annotated) ? annotated : updated
}

// Only a paired editor can supply missing public bars. The Worker replays the
// bounded pages against its own cursor, plan and clock. Clients cannot set
// lifecycle fields, edit the original plan, or replace unrelated records.
type Page = { path: string; rows: number[][] }
export type Backfill = {
  id: string
  at: number
  cursor: number
  nextId?: number
  pages: Page[]
}
export async function missingPages(
  t: Trade,
  prior: Observation,
  at: number,
  read: Reader = getMarket,
) {
  if (!prior.failure || prior.ended) return
  const pages: Page[] = []
  const next = await checkTrade(t, prior, at, async (path) => {
    const data = await read(path)
    const rows = path.startsWith('klines?')
      ? data.map((item) => (item as unknown[]).slice(0, 7).map(Number))
      : data.map((item) => {
          const tick = item as { a: number; T: number; p: string }
          return [tick.a, tick.T, Number(tick.p)]
        })
    pages.push({ path, rows })
    return data
  })
  if (next.failure || !pages.length || JSON.stringify(pages).length > 204 * 1024) return
  return { id: t.id, at, cursor: prior.cursor, nextId: prior.nextId, pages }
}
export async function replayPages(t: Trade, prior: Observation, now: number, packet: Backfill) {
  if (
    !prior.failure ||
    prior.ended ||
    t.id !== packet?.id ||
    prior.cursor !== packet.cursor ||
    prior.nextId !== packet.nextId ||
    !Number.isSafeInteger(packet.at) ||
    packet.at > now ||
    packet.at < prior.cursor ||
    now - packet.at > 120000 ||
    !Array.isArray(packet.pages) ||
    !packet.pages.length ||
    packet.pages.length > 5
  )
    return
  let i = 0
  const result = await checkTrade(t, prior, packet.at, async (path) => {
    const page = packet.pages[i++]
    const bars = path.startsWith('klines?')
    if (
      path !== page?.path ||
      !Array.isArray(page.rows) ||
      page.rows.length > 1000 ||
      !page.rows.every(
        (v) => Array.isArray(v) && v.length === (bars ? 7 : 3) && v.every(Number.isFinite),
      )
    )
      throw Error('incomplete')
    return bars ? page.rows : page.rows.map(([a, T, p]) => ({ a, T, p }))
  })
  if (i !== packet.pages.length || result.failure) return
  return result
}
