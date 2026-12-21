// Only public BTCUSDT perpetual data. No exchange credentials, account APIs or
// order submission code are used by the alarm.
import { paperMarket } from './exchange.js'
import { isPaperTrade } from '../src/journal.ts'
import { projectedPnl, sizePlan } from '../src/risk.ts'

const key = 'paper:watch:1'
const minute = 60_000
const active = i => i && isPaperTrade(i) && !i.closed && !i.archived
const jobFor = i => ({ id: i.id, since: i.paperSince, next: Math.floor(i.paperSince/minute)*minute })

async function schedule(tx, jobs, delay) {
  await tx.put(key, jobs)
  if (!jobs.length) await tx.deleteAlarm()
  else if (delay || await tx.getAlarm() == null) await tx.setAlarm(Date.now() + (delay || 500))
}

// Before automatic fills, openedAt meant the instant a draft became a paper
// trade. Preserve that exact lower bound, without manufacturing an entry.
export async function paperQueue(tx) {
  let jobs = await tx.get(key)
  if (!jobs) {
    jobs = []
    for (const [name, i] of await tx.list({prefix:'journal/'})) {
      if (!active(i)) continue
      if (!i.paperSince) {
        i.paperSince = i.openedAt || i.created
        delete i.openedAt
        await tx.put(name, i)
      }
      jobs.push(jobFor(i))
    }
    if (jobs.length) await tx.put('journalRevision', ((await tx.get('journalRevision')) ?? 0) + 1)
    await schedule(tx, jobs)
  } else if (jobs.length && await tx.getAlarm() == null) {
    await tx.setAlarm(Date.now()+500)
  }
  return jobs
}

export async function updateQueue(tx, jobs, changes, removed) {
  const next = jobs.filter(j => j.id !== removed && !changes.some(i => i.id === j.id && !active(i)))
  for (const item of changes) {
    if (!active(item) || next.some(j => j.id === item.id)) continue
    next.push(jobFor(item))
  }
  if (removed || changes.some(i => i.paper) || jobs.length !== next.length) await schedule(tx, next)
}

export function advance(item, tick) {
  if (item.closed || tick.T < item.paperSince) return item
  const {plan, side} = item
  const sign = side === 'LONG' ? 1 : -1
  const price = Number(tick.p)
  if (!item.openedAt) {
    if (sign*(price-plan.entry) > 0) return item
    item = {...item, openedAt:tick.T}
  }
  const exit = sign*(price-plan.stop) <= 0 ? 'SL' : sign*(price-plan.target) >= 0 ? 'TP' : null
  if (!exit) return item
  const exitPrice = exit === 'SL' ? plan.stop : plan.target
  const {pnl, fee} = projectedPnl(plan, exitPrice)
  return {...item, paperExit:exit, closed:{
    id:item.id, openedAt:item.openedAt, at:tick.T, side, entryPrice:plan.entry, exitPrice,
    quantity:sizePlan(plan).quantity, pnl, fee:-fee, funding:0,
  }}
}

// Use the chart server's dedicated public-data client. Both transports
// use the same symbol, contract, candle interval and aggregate trade ids.
export function marketReader(env) {
  return async (endpoint, params) => {
    if (env?.CHART_API && env.PROXY_SECRET) {
      try {
        return await paperMarket(env, endpoint, params)
      } catch {
        // API rollout or outage. Keep checking the same public data directly.
      }
    }
    return publicData(endpoint, params)
  }
}

async function publicData(endpoint, params) {
  const url = new URL('https://fapi.binance.com/fapi/v1/'+endpoint)
  url.search = new URLSearchParams({symbol:'BTCUSDT', ...params})
  const response = await fetch(url.href, {signal:AbortSignal.timeout(8000)})
  if (!response.ok) throw Error('HTTP '+response.status)
  const data = await response.json()
  if (!Array.isArray(data)) throw Error('Invalid market feed')
  return data
}

// Klines cheaply eliminate untouched minutes, including during catch-up.
// On a touch, replay ordered trades, never assume an OHLC path. The first
// minute and the currently forming minute may contain pre-registration ticks.
async function scan(initial, job, until, read) {
  let item = initial
  const cursor = {...job, failed:false}
  const rows = await read('klines', {interval:'1m', startTime:job.next, endTime:Math.min(until,job.next+499*minute-1), limit:499})
  if (!rows.length) throw Error('No bars')
  let pages = 0
  for (const row of rows) {
    const [start,, high, low, last] = row
    if (start !== cursor.next || start > until || !(+high >= +last && +last >= +low && +low > 0))
      throw Error('Gap in bars')
    const end = Math.min(start+minute-1, until)
    const {entry,stop,target} = item.plan
    const touch = item.openedAt
      ? +high >= Math.max(target,stop) || +low <= Math.min(target,stop)
      : item.side === 'LONG' ? +low <= entry : +high >= entry
    if (touch) {
      const from = Math.max(start, item.paperSince, (cursor.checkedAt ?? 0)+1)
      for (;;) {
        if (pages++ >= 5) return {item, cursor}
        const ticks = await read('aggTrades', cursor.fromId != null
          ? {fromId:cursor.fromId, limit:1000}
          : {startTime:from, endTime:end, limit:1000})
        let past = false
        for (const tick of ticks) {
          if (!Number.isSafeInteger(tick.T) || !Number.isSafeInteger(tick.a) || !(Number(tick.p)>0) ||
              (cursor.fromId != null && tick.a < cursor.fromId)) throw Error('Invalid trade')
          if (tick.T > end) { past = true; break }
          if (tick.T < from) throw Error('Out of range')
          item = advance(item, tick)
          cursor.fromId = tick.a+1
          if (item.closed) return {item,cursor}
        }
        if (past || ticks.length < 1000) break
      }
    }
    delete cursor.fromId
    cursor.checkedAt = end
    cursor.price = +last
    if (end === start+minute-1) cursor.next += minute
  }
  return {item,cursor}
}

export async function runPaper(storage, read = publicData, now = Date.now()) {
  const jobs = await storage.get(key)
  if (!jobs?.length) return
  // Watchdog for transient outages, including an interrupted alarm handler.
  await storage.setAlarm(Date.now()+minute)
  const until = now-2500
  const requests = new Map()
  const cached = (method, params) => {
    const id = method + JSON.stringify(params)
    if (!requests.has(id)) requests.set(id, read(method,params))
    return requests.get(id)
  }
  const results = new Map()
  for (const job of jobs) {
    const original = await storage.get('journal/'+job.id)
    if (!active(original) || original.paperSince > until || job.checkedAt >= until) continue
    try {
      results.set(job.id, {original, ...await scan(original,job,until,cached)})
    } catch (error) {
      console.warn('Paper feed delayed', String(error))
      results.set(job.id, {original, item:original, cursor:{...job, failed:true}})
    }
  }
  await storage.transaction(async tx => {
    const next = []
    let changed = false
    for (const job of await tx.get(key) ?? []) {
      const item = await tx.get('journal/'+job.id)
      if (!active(item)) continue
      const result = results.get(job.id)
      // Re-read after network I/O. Keep concurrent note edits, never resurrect
      // a deleted or manually closed trade, or apply an obsolete simulation.
      if (!result || result.original.paperSince !== item.paperSince ||
          result.original.openedAt !== item.openedAt ||
          JSON.stringify(result.original.plan) !== JSON.stringify(item.plan)) {
        next.push(job)
        continue
      }
      const {openedAt,closed,paperExit} = result.item
      if (openedAt !== item.openedAt || closed) {
        await tx.put('journal/'+job.id,{...item,openedAt,...(closed && {closed,paperExit})})
        changed = true
      }
      if (!closed) next.push(result.cursor)
    }
    if (changed) await tx.put('journalRevision', ((await tx.get('journalRevision')) ?? 0)+1)
    const delay = next.some(j=>j.failed) ? 30_000 : next.some(j=>j.next < until-minute) ? 1000 : 15_000
    await schedule(tx, next, delay)
  })
}
