import { useEffect, useState } from 'react'
import { HOUR, START, SPLIT, bucket, type View, type Candle } from './model.ts'

type Feed = {
  data: Candle[]
  status: 'loading' | 'live' | 'rest' | 'offline' | 'gap'
  lastUpdate: number
}
type Row = (string | number)[]
const api = 'https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=1h'
const stream = 'wss://fstream.binance.com/market/ws/btcusdt@kline_1h'

function parse(row: Row, step = HOUR) {
  const [t, o, h, l, c, v] = row.slice(0, 6).map(Number)
  if (
    ![t, o, h, l, c, v].every(Number.isFinite) ||
    t % step ||
    t < START ||
    l <= 0 ||
    l > Math.min(o, c) ||
    h < Math.max(o, c) ||
    v < 0
  )
    throw Error('Invalid kline')
  return { t, o, h, l, c, v }
}
async function get(url: string, signal: AbortSignal): Promise<Row[]> {
  const response = await fetch(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(16000)]),
    cache: 'no-cache',
  })
  if (!response.ok) throw Error(String(response.status))
  const rows = await response.json()
  if (!Array.isArray(rows)) throw Error('Invalid response')
  return rows
}
// Journal comparisons use the same BTCUSDT feed, independently of chart zoom.
// Do not send plan prices, notes or account information to the market feed.
export async function reviewMinutes(from: number, to: number, signal: AbortSignal) {
  const step = 60000
  const candles: Candle[] = []
  for (let t = from; t < to; t += 1500 * step) {
    const end = Math.min(t + 1500 * step, to)
    const rows = await get(api.replace('interval=1h','interval=1m') +
      '&limit=1500&startTime=' + t + '&endTime=' + (end-1), signal)
    for (const row of rows) candles.push(parse(row, step))
  }
  return candles
}

export function useMarket(retry: number) {
  const [feed, setFeed] = useState<Feed>({ data: [], status: 'loading', lastUpdate: 0 })
  useEffect(() => {
    const aborter = new AbortController()
    const signal = aborter.signal
    const bars = new Map<number, Candle>()
    let socket: WebSocket | undefined
    let lastSocket = 0,
      lastRest = 0,
      lastCheck = 0,
      lastRender = 0
    let busy = false,
      gaps = true,
      connectedAt = 0
    const hour = () => Math.floor(Date.now() / HOUR) * HOUR
    function publish() {
      if (signal.aborted) return
      const now = Date.now()
      const data = Array.from(bars.values()).sort((a, b) => a.t - b.t)
      const missing = data.some((bar, i) => bar.t !== START + i * HOUR)
      const status: Feed['status'] = missing
        ? 'gap'
        : data.at(-1)?.t !== hour()
          ? 'offline'
          : now - lastSocket < 15000
            ? 'live'
            : now - lastRest < 90000
              ? 'rest'
              : 'offline'
      lastRender = now
      setFeed({ data, status, lastUpdate: Math.max(lastSocket, lastRest) })
    }
    async function fill() {
      if (busy || signal.aborted) return
      busy = true
      lastCheck = Date.now()
      try {
        // Refresh the tail first, including the last closed bar after a reconnect.
        const recent = await get(api + '&limit=48', signal)
        for (const row of recent) {
          const bar = parse(row)
          if (bar.t !== hour() || lastSocket < lastCheck) bars.set(bar.t, bar)
        }
        lastRest = Date.now()
        if (gaps) {
          for (let t = START; t < hour(); ) {
            if (bars.has(t)) {
              t += HOUR
              continue
            }
            let end = t + HOUR
            while (end < hour() && !bars.has(end) && end - t < 1500 * HOUR) end += HOUR
            const rows = await get(api + '&limit=1500&startTime=' + t + '&endTime=' + (end - 1), signal)
            for (const row of rows) {
              const bar = parse(row)
              bars.set(bar.t, bar)
            }
            if (!bars.has(t)) throw Error('Missing candles')
            t = end
          }
          gaps = false
        }
      } catch {
        gaps = true
      } finally {
        busy = false
        publish()
      }
    }
    function connect() {
      if (signal.aborted || document.hidden) return
      connectedAt = Date.now()
      const ws = new WebSocket(stream)
      socket = ws
      ws.onmessage = (event) => {
        if (socket !== ws || signal.aborted) return
        try {
          const k = JSON.parse(event.data).k
          const bar = parse([k.t, k.o, k.h, k.l, k.c, k.v])
          if (!bars.has(bar.t - HOUR)) gaps = true
          bars.set(bar.t, bar)
          lastSocket = Date.now()
          if (lastSocket - lastRender >= 900 || k.x) publish()
        } catch {
          /* A malformed event is replaced by a REST refresh. */
        }
      }
    }
    function tick() {
      if (signal.aborted || document.hidden) return
      const now = Date.now()
      if (now - Math.max(connectedAt, lastSocket) > 30000) {
        socket?.close()
        connect()
      }
      if (now - lastCheck > 60000 || ((gaps || now - lastSocket > 15000) && now - lastCheck > 15000))
        void fill()
    }
    function resume() {
      if (document.hidden) return
      gaps = true
      tick()
      void fill()
    }
    let timer = 0
    async function start() {
      try {
        const data = await get('/data/BTCUSDT-1h.json', signal)
        for (const row of data) {
          const bar = parse(row)
          bars.set(bar.t, bar)
        }
      } catch {
        /* Public REST API can supply missing history. */
      }
      if (signal.aborted) return
      if (bars.size) setFeed({ data: [...bars.values()], status: 'loading', lastUpdate: 0 })
      connect()
      timer = window.setInterval(tick, 5000)
      document.addEventListener('visibilitychange', resume)
      window.addEventListener('online', resume)
      void fill()
    }
    void start()
    return () => {
      aborter.abort()
      socket?.close()
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', resume)
      window.removeEventListener('online', resume)
    }
  }, [retry])
  return feed
}

// Minute klines are fetched for the visible window (including historical
// trades). Never synthesize intrabar OHLC from the one-hour archive.
const blank: Feed = { data: [], status: 'loading', lastUpdate: 0 }
export function useMinutes(step: number, view: View, retry: number) {
  const [result, set] = useState({ step, feed: blank })
  const windowStart = bucket(view.center - view.span / 2, step * 100)
  const windowEnd = bucket(view.center + view.span / 2, step * 100) + step * 100
  useEffect(() => {
    if (step >= HOUR) return
    const name = step / 60000 + 'm'
    const bars = new Map<number, Candle>()
    const abort = new AbortController()
    const { signal } = abort
    let ws: WebSocket | undefined
    let socketAt = 0,
      restAt = 0,
      check = 0,
      connected = 0,
      rendered = 0
    let busy = false,
      missing = true,
      failed = false
    const publish = () => {
      if (signal.aborted) return
      const now = Date.now()
      rendered = now
      const data = [...bars.values()].sort((a, b) => a.t - b.t)
      const status =
        failed && !data.length
          ? 'offline'
          : missing
            ? failed
              ? 'gap'
              : 'loading'
            : now - socketAt < 15000
              ? 'live'
              : now - restAt < 90000
                ? 'rest'
                : 'offline'
      set({ step, feed: { data, status, lastUpdate: Math.max(restAt, socketAt) } })
    }
    async function fetchBars(start: number, end: number) {
      const suffix = '&limit=1000&startTime=' + start + '&endTime=' + end
      const rows = await get(api.replace('interval=1h', 'interval=' + name) + suffix, signal)
      if (!rows.length) throw Error('Missing minute bars')
      for (const row of rows) {
        const b = parse(row, step)
        if (b.t < bucket(Date.now(), step) || socketAt < check) bars.set(b.t, b)
      }
      restAt = Date.now()
    }
    async function fill() {
      if (busy || signal.aborted || document.hidden) return
      busy = true
      check = Date.now()
      try {
        const now = bucket(check, step)
        const last = Math.min(now, windowEnd + step * 80)
        const first = Math.max(SPLIT, windowStart - step * 80)
        await fetchBars(now - step * 50, check)
        for (let at = last; at >= first; ) {
          if (bars.has(at)) {
            at -= step
            continue
          }
          const from = Math.max(first, at - step * 999)
          await fetchBars(from, at + step - 1)
          if (!bars.has(at)) throw Error('Missing minute bar')
          at = from - step
        }
        failed = false
        missing = false
        for (let at = first; at <= last; at += step)
          if (!bars.has(at)) {
            missing = true
            break
          }
      } catch {
        failed = true
      } finally {
        busy = false
        publish()
      }
    }
    function connect() {
      if (signal.aborted || document.hidden) return
      connected = Date.now()
      const socket = new WebSocket(stream.replace('kline_1h', 'kline_' + name))
      ws = socket
      ws.onmessage = (ev) => {
        if (signal.aborted || ws !== socket) return
        try {
          const k = JSON.parse(ev.data).k
          const bar = parse([k.t, k.o, k.h, k.l, k.c, k.v], step)
          if (!bars.has(bar.t - step)) missing = true
          bars.set(bar.t, bar)
          socketAt = Date.now()
          if (socketAt - rendered > 850 || k.x) publish()
        } catch {
          /* REST reconciles the next tick. */
        }
      }
    }
    const resume = () => {
      if (document.hidden) return
      if (Date.now() - Math.max(socketAt, connected) > 30000) {
        ws?.close()
        connect()
      }
      if (Date.now() - check > (missing || Date.now() - socketAt > 15000 ? 15000 : 60000)) void fill()
      if (Date.now() - rendered > 15000) publish()
    }
    const start = window.setTimeout(() => {
      connect()
      void fill()
    }, 140)
    const timer = window.setInterval(resume, 5000)
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('online', resume)
    return () => {
      abort.abort()
      ws?.close()
      clearInterval(timer)
      clearTimeout(start)
      document.removeEventListener('visibilitychange', resume)
      window.removeEventListener('online', resume)
    }
  }, [step, windowStart, windowEnd, retry])
  return result.step === step ? result.feed : blank
}
