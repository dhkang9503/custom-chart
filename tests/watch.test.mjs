import { missingPages, replayPages } from '../src/watch.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  legacyResult,
  probeMarket,
  checkTrade,
  applyResult,
  syncRecords,
  MINUTE as M,
  nextCheck,
} from '../src/watch.ts'
import { validPlans, drawingFractal } from '../src/scenario.ts'
import { DrawingRoom } from '../worker/index.js'
const start = Date.UTC(2026, 8, 1)
const short = {
  kind: 'trade',
  id: 't',
  parent: '',
  title: '반등',
  reason: '처음',
  created: start,
  updated: start,
  low: 100,
  high: 110,
  side: 'SHORT',
  tp: 85,
  sl: 115,
  risk: 3,
  period: '4H',
  stage: '대기',
  review: '',
  cancel: 80,
  trigger: '이하',
}
const rec = (t = short, time = start) => syncRecords([], [t], [], time)[0]
const bar = (at, lo = 86, hi = 98) => [at, 92, hi, lo, 90, 1, at + M - 1]
const ticks = (at, values) => values.map((p, i) => ({ p, T: at + i, a: i + 1 }))

test('first partial minute excludes prices before registration, later wick archives exactly once', async () => {
  const at = start + 20500
  const r = await checkTrade(short, rec(short, at), start + M + 4000, async (url) => {
    assert.ok(url.includes('startTime=' + at))
    return ticks(at, [92, 88, 93, 80, 100])
  })
  assert.deepEqual([r.min, r.max, r.exit, r.ended], [80, 93, 80, at + 3])
  const plans = applyResult([short], r)
  assert.equal(plans[0].stage, '폐기')
  assert.equal(r.original.stage, '대기')
  assert.equal(r.cause, '폐기선 도달')
  assert.deepEqual(plans, applyResult(plans, r))
  assert.ok(validPlans([...plans, { ...short, id: 'new' }]))
})
test('normal minute cancellation replays actual prices and does not use the closing price', async () => {
  const r = await checkTrade(short, rec(), start + M + 4000, async (url) =>
    url.startsWith('klines') ? [bar(start, 78)] : ticks(start, [88, 79, 78, 90]),
  )
  assert.equal(r.exit, 79)
  assert.equal(r.min, 79)
  assert.equal(r.ended, start + 1)
})
test('entry before cancellation, both touches within one OHLC, and manual fills prevent auto-discard', async () => {
  for (const first of [bar(start, 92 - 5, 100), bar(start, 78, 109)]) {
    const t = { ...short, deadline: start + 2 * M }
    const r = await checkTrade(t, rec(t), start + 2 * M + 4000, async () => [
      first,
      bar(start + M, 77),
    ])
    assert.equal(r.touched, start)
    assert.equal(r.ended, undefined)
    assert.equal(r.min, 77)
  }
  for (const stage of ['부분체결', '진입']) {
    const t = { ...short, stage }
    const r = await checkTrade(t, rec(t), start + M + 4000, async () => [bar(start, 75)])
    assert.equal(r.ended, undefined)
    assert.equal(r.min, 75)
  }
})
test('a review-only plan keeps watching past the reminder and can still reach entry', async () => {
  const t = { ...short, cancel: undefined, deadline: start + 9000 }
  const r = rec(t, start + 1)
  assert.equal(nextCheck(r, t.deadline), start + M + 3500)
  const q = await checkTrade(t, r, start + M + 4000, async () => [
    { a: 1, T: start + 1, p: 90 },
    { a: 2, T: t.deadline + 1, p: 104 },
  ])
  assert.equal(q.ended, undefined)
  assert.equal(q.touched, t.deadline + 1)
  assert.equal(q.cursor, start + M)
  assert.equal(applyResult([t], q)[0].stage, '대기')
  assert.equal(legacyResult([t], q)[0].stage, '대기')
})

test('rescheduling review preserves the cursor and cannot skip a price cancellation', async () => {
  const t = { ...short, deadline: start + M }
  const r = await checkTrade(t, rec(t), start + M + 4000, async () => [bar(start)])
  assert.equal(r.ended, undefined)
  assert.equal(r.cursor, t.deadline)
  assert.equal(nextCheck(r, start + M + 4000), start + 2 * M + 3500)
  for (const deadline of [undefined, start + 5 * M]) {
    const changed = { ...t, deadline, reason: 'new' }
    const [saved] = syncRecords([t], [changed], [r], start + M + 9000)
    assert.equal(saved, r)
    assert.equal(saved.original.deadline, t.deadline)
    assert.equal(saved.original.reason, '처음')
    const q = await checkTrade(changed, saved, start + 2 * M + 4000, async (url) =>
      url.startsWith('klines') ? [bar(start + M, 78)] : ticks(start + M, [88, 79]),
    )
    assert.equal(q.ended, start + M + 1)
    assert.equal(q.cause, '폐기선 도달')
    assert.equal(applyResult([changed], q)[0].stage, '폐기')
  }
})
test('a gap, invalid rows or HTTP error leave the last cursor intact for replay', async () => {
  for (const rows of [[], [bar(start + M)], [bar(start), bar(start + 2 * M)], [bar(start, 0)]]) {
    const r = await checkTrade(short, rec(), start + 3 * M + 4000, async () => rows)
    assert.ok(r.failure)
    assert.equal(r.cursor, start)
    assert.equal(r.ended, undefined)
  }
  const e = await checkTrade(short, rec(), start + M + 4000, async () => {
    throw Error('HTTP 429')
  })
  assert.equal(e.failure, 'HTTP 429')
  const ok = await checkTrade(short, e, start + M + 4000, async () => [bar(start)])
  assert.equal(ok.failure, undefined)
  assert.equal(ok.cursor, start + M)
})
test('trade pagination resumes by inclusive ID without skipping identical timestamps', async () => {
  const t = { ...short, side: 'LONG', trigger: '이상', cancel: 130, sl: 90, tp: 126 }
  let page = 0
  const get = async (url) => {
    if (page) assert.ok(url.includes('fromId=' + (page * 1000 + 1)))
    const base = page++ * 1000
    return Array.from({ length: 1000 }, (_, i) => ({
      a: base + i + 1,
      T: start + 777,
      p: page === 5 ? 130 : 120,
    }))
  }
  let r = await checkTrade(t, rec(t, start + 1), start + M + 4000, get)
  assert.equal(r.nextId, 4001)
  r = await checkTrade(t, r, start + M + 9000, get)
  assert.equal(r.exit, 130)
  assert.equal(r.ended, start + 777)
})
test('two cycles can use their drawn rising leg and later low, excluding projected copies', () => {
  const f = (side, p, q, t = 1, projected = false) => ({
    side,
    tool: 'fib',
    points: [
      { t, p },
      { t: t + 1, p: q },
    ],
    projected,
  })
  const a = drawingFractal(
    [0, 1].flatMap((side) => [
      f(side, 10, 150),
      f(side, 100, 65, 3),
      f(side, 80, 44, 6),
      f(side, 180, 20, 8, true),
    ]),
  )
  assert.deepEqual(
    a.anchors[0].map((p) => p.p),
    [10, 150, 44],
  )
  assert.equal(drawingFractal([]), undefined)
})
test('room alarm persists automatic closure with no clients and ignores stale saves', async (t) => {
  let data,
    alarm,
    now = start
  const tx = {
    get: async () => structuredClone(data),
    put: async (_, r) => {
      data = structuredClone(r)
    },
    getAlarm: async () => alarm,
    setAlarm: async (at) => {
      alarm = at
    },
    deleteAlarm: async () => {
      alarm = null
    },
  }
  const server = new DrawingRoom({ storage: { ...tx, transaction: (cb) => cb(tx) } })
  const send = (action, fields = {}) =>
    server.fetch(
      new Request('https://test/', {
        method: 'POST',
        body: JSON.stringify({ key: 'a'.repeat(32), action, ...fields }),
      }),
    )
  t.mock.method(Date, 'now', () => now)
  assert.equal((await (await send('create', { monitor: 1 })).json()).monitor, 1)
  const drawing = { id: 'one', side: 1, points: [{ p: 100, t: start }], tool: 'horizontal' }
  const payload = { revision: 1, drawings: [drawing], plans: [{ ...short, deadline: start + M }] }
  assert.equal(
    (await send('save', { ...payload, plans: [short, { ...short, id: '2' }] })).status,
    400,
  )
  await send('save', payload)
  assert.equal(data.revision, 2)
  now = alarm
  assert.equal(now, start + M + 3500)
  t.mock.method(globalThis, 'fetch', async (url) =>
    Response.json(url.includes('aggTrades') ? ticks(start, [89, 79]) : [bar(start, 79)]),
  )
  const diag = await (await send('read', { checkMarket: true })).json()
  assert.deepEqual(diag, { monitor: 1, ok: true, end: start + M })
  assert.equal(data.revision, 2)
  t.mock.method(globalThis, 'fetch', async () => Response.json([bar(start)]))
  await server.alarm()
  assert.equal(data.revision, 2)
  assert.equal(data.plans[0].stage, '대기')
  assert.equal(data.records[0].cursor, start + M)
  assert.equal(alarm, start + 2 * M + 3500)
  now = alarm
  t.mock.method(globalThis, 'fetch', async (url) =>
    Response.json(url.includes('aggTrades') ? ticks(start + M, [89, 79]) : [bar(start + M, 79)]),
  )
  await server.alarm()
  await server.alarm()
  assert.equal(data.revision, 3)
  assert.equal(data.plans[0].stage, '폐기')
  assert.equal(data.records[0].exit, 79)
  assert.equal((await send('save', { ...payload, revision: 2 })).status, 409)
  assert.deepEqual(data.drawings, [drawing])
  assert.equal((await (await send('read')).json()).records[0].original.reason, short.reason)
})
test('diagnostics reject an unrelated or incomplete minute and stale trades', async () => {
  for (const [c, a] of [
    [bar(start - M), ticks(start, [99])],
    [bar(start), []],
    [bar(start), ticks(start + M, [99])],
  ]) {
    const check = await probeMarket(start + M + 4000, async (url) =>
      url.startsWith('klines') ? [c] : a,
    )
    assert.equal(check.ok, false)
  }
})

test('legacy rooms can still share the closure and reason without losing review notes', async () => {
  const t = { ...short, review: '기존 메모' }
  const r = await checkTrade(t, rec(t, start + 1), start + M + 4000, async () =>
    ticks(start + 1, [89, 78]),
  )
  const [plan] = legacyResult([t], r)
  assert.equal(plan.stage, '폐기')
  assert.equal(plan.updated, start + 2)
  assert.match(plan.review, /기존 메모\n자동 폐기 · 폐기선 도달 · .* KST · 78/)
  const long = { ...t, review: '가'.repeat(800) }
  assert.equal(legacyResult([long], r)[0].review, long.review)
  assert.equal(legacyResult([long], r)[0].stage, '폐기')
})

test('backfill rejects stale/future pages, keeps a touched entry and uses the same cursor on retry', async () => {
  const t = { ...short, deadline: start + M },
    at = start + 2 * M + 4000
  const r = { ...rec(), failure: 'HTTP 403' }
  const packet = await missingPages(t, r, at, async () => [bar(start, 84, 102), bar(start + M, 75)])
  assert.equal((await replayPages(t, r, at, packet)).touched, start)
  for (const p of [
    { ...packet, id: 'x' },
    { ...packet, at: at + 1 },
    { ...packet, cursor: start + 1 },
    { ...packet, pages: [] },
    { ...packet, pages: [{ path: 'invalid', rows: [] }] },
    { ...packet, pages: [{ ...packet.pages[0], rows: [bar(start + M)] }] },
  ])
    assert.equal(await replayPages(t, r, at, p), undefined)
  assert.equal(await replayPages(t, { ...r, failure: undefined }, at, packet), undefined)
  assert.equal(
    await missingPages(t, r, at, async () => {
      throw Error('offline')
    }),
    undefined,
  )
  assert.equal(r.cursor, start)
})

test('only a paired device can help after a failed alarm, no stale or duplicate closure', async (t) => {
  let now = start + 5000,
    data,
    alarm
  const tx = {
    get: async () => structuredClone(data),
    put: async (_, r) => {
      data = structuredClone(r)
    },
    getAlarm: async () => alarm,
    setAlarm: async (v) => {
      alarm = v
    },
    deleteAlarm: async () => {
      alarm = null
    },
  }
  const server = new DrawingRoom({ storage: { ...tx, transaction: (fn) => fn(tx) } })
  const send = (action, fields = {}) =>
    server.fetch(
      new Request('https://test/', {
        method: 'POST',
        body: JSON.stringify({ action, key: 'a'.repeat(32), monitor: 1, ...fields }),
      }),
    )
  t.mock.method(Date, 'now', () => now)
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 403 }))
  await send('create')
  await send('save', { revision: 1, plans: [short], drawings: [] })
  now = alarm
  await server.alarm()
  assert.equal(data.records[0].failure, 'HTTP 403')
  assert.equal(alarm, now + M * 15)
  const snapshot = await (await send('read', { revision: 2 })).json()
  const startPage = await missingPages(short, snapshot.records[0], snapshot.watchTime, async () =>
    ticks(start + 5000, [90, 88]),
  )
  assert.equal(
    (await send('backfill', { key: 'b'.repeat(32), revision: 2, backfill: startPage })).status,
    403,
  )
  assert.equal((await send('backfill', { revision: 2, backfill: startPage })).status, 200)
  assert.equal(data.records[0].cursor, start + M)
  assert.equal(data.records[0].failure, 'HTTP 403')
  now += M
  const finalPage = await missingPages(short, data.records[0], now, async (url) =>
    url.startsWith('klines') ? [bar(start + M, 77)] : ticks(start + M, [90, 79, 78]),
  )
  await send('backfill', { revision: 2, backfill: finalPage })
  assert.equal(data.plans[0].stage, '폐기')
  assert.equal(data.records[0].exit, 79)
  assert.equal(data.records[0].original.reason, '처음')
  assert.equal(data.records[0].cause, '폐기선 도달')
  assert.equal(data.records[0].failure, undefined)
  assert.equal(alarm, null)
  assert.equal((await send('backfill', { revision: 2, backfill: finalPage })).status, 409)
  assert.equal(data.revision, 3)
})
