import assert from 'node:assert/strict'
import test from 'node:test'
import { DrawingRoom } from '../worker/index.js'
import { projectedPnl, sizePlan } from '../src/risk.ts'
import { importGate, metrics, phaseTime, journalView, isItem, pendingNotes } from '../src/journal.ts'
import { journalRange, gateHistory, setJournalStart } from '../src/journalRange.ts'
import { bucket, periods, HOUR } from '../src/model.ts'

const plan = {
  entry: 46000,
  stop: 46140,
  target: 45530,
  leverage: 10,
  budget: 10,
  entryRate: 0.05,
  exitRate: 0.05,
  takerRate: 0.05,
}
const draft = {
  id: 'example',
  created: 12345678,
  period: '5m',
  side: 'SHORT',
  plan,
  thesis: '저항',
  tags: ['저항'],
}
const near = (a, b) => assert.ok(Math.abs(a - b) < 0.00001, [a, b].join(' vs '))

test('calculator sizes DOWN at the stop, charges both fees, reserves Gate order cost', () => {
  const r = sizePlan(plan)
  assert.equal(r.side, 'SHORT')
  assert.equal(r.quantity, 0.0537)
  assert.ok(r.loss <= plan.budget)
  assert.ok(((r.quantity + 0.0001) * r.loss) / r.quantity > plan.budget)
  assert.equal(r.netR.toFixed(2), '2.28')
  assert.equal(r.margin.toFixed(2), '247.02')
  assert.equal(r.initial.toFixed(2), '248.38')
  assert.equal(r.orderCost.toFixed(2), '249.61')
  near(projectedPnl(plan, plan.stop).pnl, -r.loss)
  near(projectedPnl(plan, plan.target).pnl, r.profit)
  const other = sizePlan({ ...plan, leverage: 5 })
  near(other.margin, r.margin * 2)
  near(other.loss, r.loss)
  assert.equal(other.quantity, r.quantity)
})

test('long and maker exit assumptions do not change taker reservation rules', () => {
  const p = { ...plan, stop: 45000, entry: 46000, target: 49000, entryRate: 0.02, exitRate: 0.02 }
  const r = sizePlan(p)
  assert.equal(r.side, 'LONG')
  near(r.reserve, r.notional * 0.0005)
  near(r.orderCost, r.margin + r.notional * 0.001)
  near(r.lossFees, (46000 + 45000) * r.quantity * 0.0002)
  for (const change of [
    { entry: 0 },
    { target: 46000 },
    { budget: 0.01 },
    { leverage: 0 },
    { exitRate: -1 },
    { entryRate: NaN },
    { stop: 47000 },
  ])
    assert.ok(sizePlan({ ...p, ...change }).error)
})

test('native minute boundaries and replay clock use actual times', () => {
  for (const minutes of [5, 15, 30]) {
    const step = periods[minutes + 'm']
    assert.equal(step, minutes * 60000)
    assert.equal(bucket(3 * HOUR + step - 1, step), 3 * HOUR)
    const v = journalView(step, 3 * HOUR, 350)
    assert.ok(v.center + v.span / 2 > 3 * HOUR)
  }
  const item = { ...draft, openedAt: 12000, closed: { at: 18000 } }
  assert.equal(phaseTime(item, 'entry'), 12000)
  assert.equal(phaseTime(item, 'holding'), 15000)
  assert.equal(phaseTime(item, 'exit'), 18000)
})

test('holding replay keeps the selected instant as live time advances and clamps to corrected boundaries', () => {
  const item = { ...draft, openedAt: 12000 }
  const selected = phaseTime(item, 'holding', 24000)
  assert.equal(phaseTime(item, 'holding', 36000, selected), 18000)
  assert.equal(phaseTime(item, 'holding', 36000, 21123), 21123)
  assert.equal(phaseTime(item, 'holding', 36000, 11000), 12000)
  assert.equal(phaseTime({ ...item, closed: { at: 20000 } }, 'holding', 36000, 21123), 20000)
})

test('a previous close in the same second is not a new entry, even without close size', () => {
  for (const side of ['LONG', 'SHORT']) {
    const add = side === 'LONG' ? 'BUY' : 'SELL'
    const reduce = side === 'LONG' ? 'SELL' : 'BUY'
    const history = [{ id: 'prev', side: side === 'LONG' ? 'SHORT' : 'LONG', at: 60000, pnl: 1 }]
    const snap = {
      syncedAt: 3000000,
      position: { side, entryPrice: 50010, quantity: 0.021 },
      orders: [],
      history,
      fills: [
        { at: 60700, side: add, quantity: 0.08, closedQuantity: null },
        { at: 1840000, side: add, quantity: 0.01, closedQuantity: 0 },
        { at: 1840010, side: add, quantity: 0.007, closedQuantity: null },
        { at: 2000000, side: add, quantity: 0.009, closedQuantity: 0 },
        { at: 2400000, side: reduce, quantity: 0.005, closedQuantity: 0.005 },
      ],
    }
    const fresh = importGate({ items: [], drawings: [] }, snap, '15m')
    const trade = fresh.items[1]
    assert.equal(trade.openedAt, 1840000)
    assert.equal(bucket(phaseTime(trade, 'entry'), periods['15m']), 1800000)
    const saved = {
      ...trade, id: 'original', created: 60700, openedAt: 60700,
      title: 'test', tags: ['지지'], memo: 'note', planId: draft.id, snapshot: [],
      observed: { at: 1850000, entry: 50000, quantity: 0.017, stop: 49000, target: 52000 },
    }
    const book = { drawings: [], items: [draft, fresh.items[0], saved] }
    const repaired = importGate(book, snap, '1H')
    assert.deepEqual(repaired.items, [draft, fresh.items[0], { ...saved, created: 1840000, openedAt: 1840000 }])
    assert.equal(importGate(repaired, snap, '15m'), repaired)
    assert.equal(importGate(repaired, { ...snap, fills: snap.fills.slice(2) }, '15m'), repaired)
    const late = [{ at: 2800000, side: add, quantity: snap.position.quantity }]
    assert.equal(importGate(repaired, { ...snap, fills: late }, '15m'), repaired)
  }
})

test('only the opening portion of a reversal counts and a pure close cannot start a position', () => {
  const snap = {
    syncedAt: 120000,
    position: { side: 'LONG', entryPrice: 50000, quantity: 0.02 },
    history: [{ id: 'prev', side: 'SHORT', at: 60000, pnl: 1 }],
    orders: [],
    fills: [{ at: 60000, side: 'BUY', quantity: 0.05, closedQuantity: 0.03 }],
  }
  const book = { items: [], drawings: [] }
  assert.equal(importGate(book, snap, '15m').items[1].openedAt, 60000)
  snap.fills = [{ at: 60100, side: 'BUY', quantity: 0.02, closedQuantity: 0.02 }]
  assert.equal(importGate(book, snap, '15m').items[1].openedAt, snap.syncedAt)
})

test('closed Gate records use the exchange opening time without duplicating saved notes', () => {
  const closed = { id: 'closed', side: 'SHORT', openedAt: 80000, at: 90000, pnl: 2 }
  const saved = { ...draft, openedAt: 50000, closed, memo: 'saved' }
  const snap = { position: null, history: [closed] }
  const fixed = importGate({ items: [saved], drawings: [] }, snap, '15m')
  assert.deepEqual(fixed.items, [{ ...saved, openedAt: 80000 }])
  assert.equal(importGate(fixed, snap, '15m'), fixed)
})

test('repeated sync, partial fills, and final close preserve original thesis, initial orders and drawings', () => {
  const snap = {
    syncedAt: 200000,
    position: { side: 'SHORT', quantity: 1, entryPrice: 45000 },
    orders: [{ kind: 'SL', side: 'BUY', triggerPrice: 46000, closeAll: true }],
    history: [],
    fills: [
      { at: 155000, side: 'SELL', quantity: 0.25 },
      { at: 150000, side: 'SELL', quantity: 0.75 },
    ],
  }
  const open = importGate({ drawings: [], items: [draft] }, snap, '5m')
  const record = open.items[1]
  assert.ok(isItem(record))
  record.planId = draft.id
  record.memo = '테스트'
  snap.position.quantity = 2
  snap.orders[0].triggerPrice = 47000
  snap.orders.push({ kind: 'TP', side: 'BUY', triggerPrice: 43000, closeAll: true })
  const change = importGate(open, snap, '15m')
  assert.equal(change.items[1].observed.stop, 46000)
  assert.equal(change.items[1].observed.target, 43000)
  const h = {
    side: 'SHORT',
    id: 'stable',
    at: 300000,
    openedAt: 150000,
    entryPrice: 45100,
    exitPrice: 44600,
    pnl: 49.5,
    fee: -1,
    funding: 0.5,
  }
  const flat = { ...snap, position: null, history: [h] }
  const closed = importGate(change, flat, '15m')
  assert.equal(closed.items.length, 2)
  assert.equal(closed.items[1].memo, '테스트')
  assert.equal(closed.items[1].planId, draft.id)
  assert.ok(isItem(closed.items[1]))
  assert.equal(importGate(closed, flat, '15m'), closed)
  assert.equal(metrics(closed.items).pnl, 49.5)
  assert.equal(metrics(closed.items).measured, 1)
  assert.equal(metrics(closed.items).n, 1)
})

test('simultaneous imports reapply only automatic rows and keep human notes', () => {
  const row = {
    ...draft,
    plan: undefined,
    thesis: '',
    tags: [],
    observed: { at: 120000, entry: 46000, quantity: 1 },
  }
  const noted = { ...row, id: 'noted', memo: 'note' }
  assert.deepEqual(pendingNotes([], [row, noted, draft]), [noted, draft])
  assert.deepEqual(pendingNotes([row], [row]), [row])
  const live = {
    syncedAt: 110000,
    position: { side: 'SHORT', quantity: 1, entryPrice: 46000 },
    history: [],
    orders: [],
    fills: [],
  }
  const book = { items: [{ ...row, closed: { at: 150000 } }], drawings: [] }
  assert.equal(importGate(book, live, '15m'), book)
})

function journalRoom() {
  const data = new Map()
  const tx = {
    get: async (k) => structuredClone(data.get(k)),
    put: async (k, v) => data.set(k, structuredClone(v)),
    delete: async (k) => data.delete(k),
    list: async ({ prefix }) => new Map([...data].filter(([k]) => k.startsWith(prefix))),
  }
  const room = new DrawingRoom({ storage: { transaction: (fn) => fn(tx) } })
  const send = (action, fields = {}) =>
    room.fetch(
      new Request('https://room.local/', {
        method: 'POST',
        body: JSON.stringify({ action, key: 'a'.repeat(32), ...fields }),
      }),
    )
  return { data, send }
}

test('only a current, unlinked paper trade may be deleted, leaving all other room data intact', async () => {
  const { send } = journalRoom()
  await send('create')
  const active = { ...draft, id: 'active', paper: true }
  const closed = { ...active, id: 'finished', closed: { id: 'finished', side: 'SHORT', at: 23456789, pnl: 12 } }
  const linked = { ...active, id: 'linked' }
  const gate = { ...closed, id: 'gate', paper: false, planId: linked.id }
  const drawings = [{ id: 'old', side: 1, tool: 'horizontal', points: [{ t: 1234, p: 40000 }] }]
  const kept = [draft, gate, linked]
  const changes = [...kept, active, closed]
  assert.equal((await send('journalSave', { revision: 0, changes, drawings })).status, 200)
  const remove = (id, revision, extra = {}) => send('journalDeletePaper', { id, revision, ...extra })
  assert.equal((await remove(active.id, 1, { key: 'b'.repeat(32) })).status, 403)
  for (const id of [draft.id, gate.id, linked.id, 'unknown', '../room'])
    assert.equal((await remove(id, 1, { paper: true })).status, 400)
  assert.equal((await remove(active.id, 0)).status, 409)
  assert.deepEqual(await (await send('journalRead')).json(), { revision: 1, drawings, items: changes })
  assert.deepEqual(await (await remove(active.id, 1)).json(), { removed: active.id, revision: 2 })
  assert.equal((await send('journalSave', { revision: 1, changes: [active] })).status, 409)
  assert.equal((await remove(closed.id, 1)).status, 409)
  assert.equal((await remove(closed.id, 2)).status, 200)
  assert.deepEqual(await (await send('journalRead')).json(), { revision: 3, drawings, items: kept })
})

test('journal private CAS never rewrites the existing room, even on stale saves', async () => {
  const { data, send } = journalRoom()
  const item = { id: 'old', side: 1, tool: 'horizontal', points: [{ t: 1234, p: 40000 }] }
  await send('create')
  await send('save', { drawings: [item], revision: 1 })
  const original = structuredClone(data.get('room'))
  assert.equal((await send('journalRead', { key: 'b'.repeat(32) })).status, 403)
  assert.equal(
    (await send('journalSave', { revision: 0, changes: [draft], drawings: [{ ...item, id: 'new' }] }))
      .status,
    200,
  )
  assert.equal(
    (await send('journalSave', { revision: 1, changes: [{ ...draft, id: '../room' }] })).status,
    400,
  )
  assert.equal(
    (await send('journalSave', { revision: 1, changes: [], drawings: [{ ...item, side: 0 }] })).status,
    400,
  )
  assert.equal(
    (await send('journalSave', { revision: 1, changes: [{ ...draft, snapshot: [{}] }] })).status,
    400,
  )
  assert.equal((await send('journalSave', { revision: 0, changes: [], drawings: [] })).status, 409)
  const got = await (await send('journalRead')).json()
  assert.deepEqual(got.items, [draft])
  assert.equal(got.drawings[0].id, 'new')
  assert.deepEqual(data.get('room'), original)
  assert.deepEqual((await (await send('read')).json()).drawings, [item])
})

test('two linked devices round-trip position drawings and a separate saved plan', async () => {
  const { send } = journalRoom()
  const key = 'b'.repeat(32)
  const ticket = 'c'.repeat(32)
  await send('create')
  await send('invite', { ticket })
  await send('join', { key, ticket })
  const { entry, stop, target, ...risk } = plan
  const position = {
    id: 'idea', side: 1, tool: 'position', risk,
    points: [entry, target, stop].map((p, t) => ({ p, t })),
  }
  const drawings = [position]
  const changes = [{ ...draft, snapshot: [] }]
  assert.equal((await send('journalSave', { revision: 0, drawings, changes })).status, 200)
  assert.deepEqual(await (await send('journalRead', { key })).json(), { revision: 1, drawings, items: changes })
  const updated = [{ ...position, risk: { ...risk, leverage: 5 } }]
  assert.equal((await send('journalSave', { key, revision: 1, drawings: updated, changes: [] })).status, 200)
  assert.deepEqual(await (await send('journalRead')).json(), { revision: 2, drawings: updated, items: changes })
  assert.equal((await send('save', { revision: 1, drawings })).status, 200)
  assert.deepEqual((await (await send('read', { key })).json()).drawings, drawings)
})

test('unfilled reviews stay in the shared journal after the original position is removed', async () => {
  const { send } = journalRoom()
  await send('create')
  const { entry, target, stop, ...risk } = plan
  const position = {
    id: 'position', tool: 'position', side: 1, risk,
    points: [entry, target, stop].map((p, index) => ({ t: 1000 * index, p })),
  }
  const item = {
    ...draft, snapshot: [position], archived: true,
    missed: { kind: '폐기', at: 12600000, reason: '조건 무효화' },
  }
  const save = (revision, drawings, changes) => send('journalSave', { revision, drawings, changes })
  assert.equal((await save(0, [position], [item])).status, 200)
  assert.equal((await save(1, [], [])).status, 200)
  assert.equal((await save(2, [], [{ ...item, paper: true }])).status, 400)
  assert.equal((await save(1, [], [{ ...item, title: 'stale' }])).status, 409)
  assert.deepEqual(await (await send('journalRead')).json(), { revision: 2, drawings: [], items: [item] })
})

function completed(id, at, pnl) {
  return {
    id, side: 'SHORT', created: at - 600, period: '5m',
    closed: { id: 'history-' + id, openedAt: at - 600, at, pnl, fee: -0.2, funding: 0.01, side: 'SHORT' },
  }
}

test('the selected Gate trade or its successor starts all lists and statistics without changing the book', () => {
  const old = { ...completed('old', 1000, 2), planId: draft.id, adherence: '이탈', tags: ['old'] }
  const edge = { ...completed('edge', 2100, -7), review: 'kept for later' }
  const newest = { ...completed('newest', 3000, -7), adherence: '지켰다' }
  const open = { ...draft, id: 'active', created: 3200, observed: { at: 3200 } }
  const stale = { ...open, id: 'stale', created: 30 }
  const missed = { ...draft, id: 'missed', missed: { at: 20 } }
  const paper = { ...completed('paper', 900, 10), paper: true }
  const items = [edge, missed, old, newest, draft, paper, open, stale]
  const before = structuredClone(items)
  const range = journalRange(setJournalStart(items, { id: edge.id, include: false }))
  assert.deepEqual(range.items, [missed, newest, paper, open])
  assert.deepEqual(range.trades, [newest])
  assert.equal(range.first, newest)
  const stats = metrics(range.items.filter(i => !i.paper))
  assert.equal(stats.n, 1)
  assert.equal(stats.pnl, -7)
  assert.equal(stats.fees, 0.2)
  assert.equal(stats.funding, 0.01)
  assert.equal(stats.kept, 1)
  assert.equal(stats.rated, 1)
  assert.equal(stats.measured, 0)
  assert.equal(stats.win, 0)
  const including = journalRange(setJournalStart(items, { id: edge.id, include: true }))
  assert.deepEqual(including.items, [{...edge,journalStart:'include'}, missed, newest, paper, open])
  assert.equal(including.first.id, edge.id)
  assert.deepEqual(journalRange(items).items, before)
  assert.deepEqual(items, before)
})

test('range remains stable across new closes, late imports, and raw Gate fills in the same second', () => {
  const edge = completed('edge', 2000, 1)
  const start = { id: edge.id, include: false }
  const marked = setJournalStart([edge], start)
  const blank = journalRange(marked)
  assert.equal(blank.first, undefined)
  assert.deepEqual(blank.items, [])
  const next = completed('next', 2600, 1)
  const older = completed('old', 1000, 2)
  const raw = {
    history: [older.closed, next.closed, edge.closed],
    fills: [{at:1800}, {at:2100, quantity:1, closedQuantity:1}, {at:2200, quantity:1, closedQuantity:0}],
    events: [{at:900}, {at:2300}], position: null, orders: [{id:'live'}],
  }
  const imported = importGate({ items: marked, drawings: [] }, raw, '15m')
  const result = journalRange(imported.items)
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0].closed.id, next.closed.id)
  const visible = gateHistory(raw, result.boundary, true)
  assert.deepEqual(visible.history, [next.closed])
  assert.deepEqual(visible.fills, [raw.fills[2]])
  assert.deepEqual(visible.events, [raw.events[1]])
  assert.equal(visible.orders, raw.orders)
  assert.deepEqual(gateHistory(raw, undefined, false).fills, [])
  assert.equal(gateHistory(raw, undefined, true), raw)
  assert.equal(raw.history.length, 3)
})

test('the shared journal persists range markers as normal edits and restores all notes', async () => {
  const { send } = journalRoom()
  await send('create')
  const prior = completed('a', 1000, -1)
  const target = { ...completed('b', 2000, -4), memo:'original note' }
  const latest = completed('c', 3000, 8)
  const items = [prior, target, latest]
  const save = (revision, changes, extra = {}) => send('journalSave', { revision, changes, ...extra })
  const read = async () => (await send('journalRead')).json()
  assert.equal((await save(0, items)).status, 200)
  for (const invalid of [{...draft}, {...target, paper:true}]) {
    assert.equal((await save(1, [{...invalid, journalStart:'after'}])).status, 400)
  }
  assert.equal((await save(1, [{...target, journalStart:'bad'}])).status, 400)
  assert.equal(setJournalStart(items, {id:'missing',include:true}), undefined)
  const marked = setJournalStart(items, {id:target.id, include:true})
  const changes = marked.filter((v,i) => v !== items[i])
  assert.deepEqual(changes, [{ ...target, journalStart:'include' }])
  assert.equal((await save(1, changes, {key:'b'.repeat(32)})).status, 403)
  assert.equal((await save(1, changes)).status, 200)
  assert.equal((await save(1, [target])).status, 409)
  const remote = (await read()).items
  assert.deepEqual(remote, marked)
  const range = journalRange(remote)
  assert.deepEqual(range.items.map(i=>i.id), ['b','c'])
  assert.deepEqual(range.trades.map(i=>i.id), ['c','b'])
  assert.equal(metrics(range.items).pnl, 4)
  const updated = setJournalStart(remote, {id:latest.id, include:true})
  assert.equal((await save(2, updated.filter((v,i)=>v!==remote[i]))).status, 200)
  const moved = (await read()).items
  assert.deepEqual(journalRange(moved).items.map(i=>i.id), ['c'])
  const reset = setJournalStart(moved)
  assert.equal((await save(3, reset.filter((v,i)=>v!==moved[i]))).status, 200)
  assert.deepEqual((await read()).items, items)
})

test('later Gate imports update trade details without moving the shared start', () => {
  const start = {...completed('b', 2000, 1), journalStart:'include', review:'kept'}
  const history = [{...start.closed, pnl: 4}, completed('a', 1000, -1).closed, completed('c', 4500, 3).closed]
  const book = importGate({items:[start],drawings:[]}, {history, fills:[]}, '5m')
  const range = journalRange(book.items)
  assert.equal(range.first.review,'kept')
  assert.equal(range.first.journalStart,'include')
  assert.equal(range.trades.length,2)
  assert.equal(metrics(range.items).pnl,7)
})
