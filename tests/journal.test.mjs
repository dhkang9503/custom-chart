import assert from 'node:assert/strict'
import test from 'node:test'
import { DrawingRoom } from '../worker/index.js'
import { projectedPnl, sizePlan } from '../src/risk.ts'
import { importGate, metrics, phaseTime, journalView, isItem, pendingNotes } from '../src/journal.ts'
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

test('repeated sync, partial fills, and final close preserve original thesis, initial orders and drawings', () => {
  const snap = {
    syncedAt: 200000,
    position: { side: 'SHORT', quantity: 1, entryPrice: 45000 },
    orders: [{ kind: 'SL', side: 'BUY', triggerPrice: 46000, closeAll: true }],
    history: [],
    fills: [
      { at: 155000, side: 'SELL' },
      { at: 150000, side: 'SELL' },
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
