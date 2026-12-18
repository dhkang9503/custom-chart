import test from 'node:test'
import assert from 'node:assert/strict'
import worker, { DrawingRoom } from '../worker/index.js'
import { validDrawings } from '../worker/validation.js'
import { issueInvite, reconcile, sharedEdits, splitInvite } from '../src/room.ts'

const a = 'a'.repeat(32),
  b = 'b'.repeat(32),
  c = 'c'.repeat(32),
  ticket = 'd'.repeat(32),
  room = 'e'.repeat(32)
function store() {
  let data
  const storage = {
    transaction(fn) {
      return fn({
        get: async () => structuredClone(data),
        put: async (_, r) => {
          data = structuredClone(r)
        },
      })
    },
  }
  const server = new DrawingRoom({ storage })
  return {
    state: () => data,
    send: async (key, action, opts = {}) =>
      server.fetch(
        new Request('https://room.local/', {
          method: 'POST',
          body: JSON.stringify({ key, action, ...opts }),
        }),
      ),
  }
}
const item = (id, p) => ({
  id,
  side: 1,
  points: [{ p, t: 1739750400000, snapped: true }],
  tool: 'horizontal',
})
const x = item('one', 100),
  y = item('two', 200),
  z = item('one', 101)

test('server issues a one-use fourth link to any connected browser and keeps it out of snapshots', async () => {
  const { state, send } = store()
  await send(a, 'create')
  for (const key of [b, c]) {
    await send(a, 'invite', { ticket })
    await send(key, 'join', { ticket })
  }
  const pc = '4'.repeat(32)
  const outsider = await send(pc, 'invite')
  assert.equal(outsider.status, 403)
  assert.deepEqual(await outsider.json(), { error: 'not_member' })
  const original = await (await send(a, 'read')).json()
  assert.equal(original.count, 3)
  const response = await send(b, 'invite')
  assert.equal(response.status, 200)
  assert.match(response.headers.get('cache-control'), /no-store/)
  const first = await response.json()
  assert.deepEqual(Object.keys(first), ['ticket'])
  assert.match(first.ticket, /^[a-f0-9]{32}$/)
  assert.ok(!JSON.stringify(state()).includes(first.ticket))
  assert.deepEqual(await (await send(a, 'read')).json(), original)
  const second = await (await send(c, 'invite')).json()
  assert.notEqual(first.ticket, second.ticket)
  assert.equal((await send(pc, 'join', first)).status, 403)
  assert.equal((await send(pc, 'join', second)).status, 200)
  assert.equal(state().invite, undefined)
  const full = await send(a, 'invite')
  assert.equal(full.status, 409)
  assert.deepEqual(await full.json(), { error: 'room_full' })
  assert.equal((await send('5'.repeat(32), 'join', second)).status, 403)
})

test('the invite client distinguishes a full room, a revoked key and a non-app rejection', async (ctx) => {
  const member = { room, key: a }
  const cases = [
    [Response.json({ error: 'not_member' }, { status: 403 }), /연결이 해제/],
    [Response.json({ error: 'room_full' }, { status: 409 }), /자리가 찼어요/],
    [new Response('Forbidden', { status: 403 }), /발급 요청이 거부/],
    [Response.json({ ticket: 'invalid' }), /받지 못했어요/],
  ]
  for (const [result, pattern] of cases) {
    const mock = ctx.mock.method(globalThis, 'fetch', async (path, options) => {
      assert.equal(path, '/api/drawing-room')
      assert.deepEqual(JSON.parse(options.body), { ...member, action: 'invite' })
      return result
    })
    await assert.rejects(issueInvite(member), pattern)
    mock.mock.restore()
  }
})

test('four browser limit, expiry, one-use ticket, revocation and no returned credentials', async () => {
  const { state, send } = store()
  assert.equal((await send(b, 'read')).status, 403)
  assert.equal((await send(a, 'create')).status, 200)
  await send(a, 'invite', { ticket })
  assert.equal(JSON.stringify(state()).includes(ticket), false)
  state().deadline = Date.now() - 1
  assert.equal((await send(b, 'join', { ticket })).status, 403)
  await send(a, 'invite', { ticket })
  assert.equal((await send(b, 'join', { ticket })).status, 200)
  assert.equal((await send(c, 'join', { ticket })).status, 403)
  assert.equal((await send(c, 'save', { revision: 1, drawings: [x] })).status, 403)
  assert.equal((await send(c, 'create')).status, 403)
  assert.deepEqual(await (await send(b, 'read')).json(), { drawings: [], count: 2, revision: 1 })
  const tabletTicket = 'f'.repeat(32), extra = '1'.repeat(32)
  assert.equal((await send(b, 'invite', { ticket: a })).status, 403)
  assert.equal((await send(b, 'invite', { ticket: tabletTicket })).status, 200)
  assert.equal((await send(c, 'join', { ticket })).status, 403)
  assert.equal((await send(c, 'join', { ticket: tabletTicket })).status, 200)
  assert.equal((await send(c, 'join', { ticket: tabletTicket })).status, 200)
  assert.deepEqual(await (await send(a, 'read')).json(), { drawings: [], count: 3, revision: 1 })
  const pcTicket = '2'.repeat(32), fifth = '3'.repeat(32)
  assert.equal((await send(extra, 'join', { ticket: tabletTicket })).status, 403)
  assert.equal((await send(c, 'invite', { ticket: pcTicket })).status, 200)
  assert.equal((await send(extra, 'join', { ticket: pcTicket })).status, 200)
  assert.deepEqual(await (await send(extra, 'read')).json(), { drawings: [], count: 4, revision: 1 })
  assert.equal((await send(a, 'invite', { ticket })).status, 403)
  assert.equal((await send(fifth, 'join', { ticket: pcTicket })).status, 403)
  assert.equal((await send(fifth, 'read')).status, 403)
  assert.equal((await send(extra, 'save', { revision: 1, drawings: [x] })).status, 200)
  assert.deepEqual((await (await send(b, 'read')).json()).drawings, [x])
  assert.equal((await send(b, 'unlink', { expectedCount: 2 })).status, 409)
  assert.equal((await send(b, 'unlink')).status, 409)
  assert.equal((await send(b, 'unlink', { expectedCount: 3 })).status, 409)
  assert.equal((await send(b, 'unlink', { expectedCount: 4 })).status, 200)
  assert.equal((await send(extra, 'read')).status, 403)
  assert.equal((await send(c, 'read')).status, 403)
  assert.equal((await send(a, 'read')).status, 403)
  assert.equal((await send(a, 'join', { ticket })).status, 403)
  assert.equal((await send(b, 'read')).status, 200)
})
test('a new invitation can be revoked without disconnecting either existing member', async () => {
  const { send } = store()
  await send(a, 'create')
  await send(a, 'invite', { ticket })
  await send(b, 'join', { ticket })
  const second = 'f'.repeat(32)
  await send(b, 'invite', { ticket: second })
  assert.equal((await send(c, 'expireInvite')).status, 403)
  assert.equal((await send(a, 'expireInvite')).status, 200)
  assert.equal((await send(c, 'join', { ticket: second })).status, 403)
  for (const member of [a, b]) assert.equal((await (await send(member, 'read')).json()).count, 2)
})

test('wrong revision is rejected, member can edit and remove drawings', async () => {
  const { send } = store()
  await send(a, 'create')
  await send(a, 'invite', { ticket })
  await send(b, 'join', { ticket })
  await send(a, 'save', { revision: 1, drawings: [x] })
  const stale = await send(b, 'save', { revision: 1, drawings: [y] })
  assert.equal(stale.status, 409)
  assert.deepEqual(await stale.json(), { revision: 2, drawings: [x], count: 2 })
  assert.deepEqual(await (await send(b, 'read', { revision: 2 })).json(), { revision: 2, count: 2 })
  await send(b, 'save', { revision: 2, drawings: [z] })
  assert.deepEqual((await (await send(a, 'read')).json()).drawings, [z])
  await send(b, 'save', { revision: 3, drawings: [] })
  assert.deepEqual((await (await send(a, 'read')).json()).drawings, [])
})
test('distinct additions merge and same item edits require explicit choice', () => {
  assert.deepEqual(reconcile([], [x], [y]), [y, x])
  assert.deepEqual(reconcile([x], [z], [x, y]), [z, y])
  assert.deepEqual(reconcile([x], [], [x, y]), [y])
  assert.equal(reconcile([x], [z], []), undefined)
  assert.equal(reconcile([x], [], [z]), undefined)
  assert.deepEqual(reconcile([x], [z], [y], 'remote'), [y])
  assert.deepEqual(reconcile([x], [z], [y], 'local'), [y, z])
})
test('invalid and unrelated client data cannot enter a room', async () => {
  assert.ok(validDrawings([x, y]))
  for (const data of [
    [x, x],
    [{ ...x, side: 2 }],
    [{ ...x, tool: 'constructor' }],
    [{ ...x, points: [{ p: Infinity, t: 0 }] }],
    [{ ...x, foo: 1 }],
    [{ ...x, points: [] }],
    {},
  ]) {
    assert.equal(validDrawings(data), false)
  }
  assert.throws(() => splitInvite('not a link'))
  assert.deepEqual(splitInvite('https://example.net/#join=' + room + '.' + ticket), {
    room,
    ticket,
  })
  const req = new Request('https://chart.local/api/drawing-room', {
    method: 'POST',
    headers: { Origin: 'https://bad.local', 'Content-Type': 'application/json' },
    body: '{}',
  })
  assert.equal((await worker.fetch(req, {})).status, 403)
})
test('old tabs preserve plans, stale revisions and malformed plans cannot overwrite drawings', async () => {
  const { send } = store()
  const plan = {
    id: 'p',
    kind: 'macro',
    title: '주봉',
    reason: '',
    invalid: '',
    archived: false,
    period: '1W',
    created: 1,
    updated: 1,
    support: [],
    resistance: [],
    path: [],
  }
  await send(a, 'create')
  await send(a, 'invite', { ticket })
  await send(b, 'join', { ticket })
  assert.equal((await send(a, 'save', { revision: 1, drawings: [x], plans: [plan] })).status, 200)
  const stale = await send(b, 'save', { revision: 1, drawings: [y] })
  assert.equal(stale.status, 409)
  assert.deepEqual((await stale.json()).plans, [plan])
  await send(b, 'save', { revision: 2, drawings: [x, y] })
  assert.equal(
    (await send(a, 'save', { revision: 3, drawings: [], plans: [{ ...plan, period: '1m' }] }))
      .status,
    400,
  )
  assert.deepEqual(await (await send(a, 'read')).json(), {
    count: 2,
    revision: 3,
    drawings: [x, y],
    plans: [plan],
  })
  await send(a, 'save', { revision: 3, drawings: [x, y], plans: [] })
  assert.deepEqual((await (await send(b, 'read')).json()).plans, [])
})

test('styled boxes round-trip across members and reject invalid or unrelated styling', async () => {
  const box = { ...x, tool:'box', points:[...x.points,...y.points], boxLabel:'하락 0.5', boxTone:'resistance', extendRight:true }
  const {send} = store()
  await send(a,'create')
  await send(a,'invite',{ticket})
  await send(b,'join',{ticket})
  assert.equal((await send(a,'save',{revision:1,drawings:[box]})).status,200)
  assert.deepEqual((await (await send(b,'read')).json()).drawings,[box])
  for (const invalid of [
    {...box,boxTone:'constructor'}, {...box,boxTone:['support']}, {...box,boxTone:'#123456'},
    {...box,boxLabel:12}, {...box,boxLabel:'two\nlines'}, {...box,boxLabel:'x'.repeat(33)},
    {...box,boxLabel:'a\u202eb'}, {...x,boxTone:'support'}, {...x,boxLabel:'not a box'},
  ]) assert.equal(validDrawings([invalid]),false)
})

test('box-only edits leave an execution, alarm records and active plan untouched', async () => {
  const { send, state } = store()
  await send(a, 'create')
  const room = state()
  room.plans = [{ kind: 'trade', id: 'active', stage: '진입' }]
  room.execution = { id: 'running' }
  room.records = [{ id: 'active', cursor: 1234 }]
  const before = structuredClone(room)
  assert.deepEqual(await (await send(a, 'read')).json(), {count: 1, revision: 1, drawings: [], plans: []})
  assert.deepEqual(state(), before)
  assert.equal((await send(a, 'save', {revision:1, drawings:[x], plans:room.plans})).status, 400)
  const box = { ...x, tool:'box', points:[...x.points,...y.points], boxLabel:'1차 지지', boxTone:'support', extendRight:true }
  const change = sharedEdits({ drawings:[box], plans:structuredClone(room.plans) }, before)
  assert.deepEqual(change, { revision:1, drawings:[box] })
  assert.equal((await send(a, 'save', change)).status, 200)
  assert.deepEqual(state(), {...before, revision:2, drawings:[box]})
  assert.deepEqual(sharedEdits({ drawings:[box], plans:[] }, before).plans, [])
  assert.deepEqual(await (await send(a, 'save', {...change, drawings:[{...box,boxTone:1}]})).json(), {error:'drawings'})
  assert.deepEqual(await (await send(a, 'save', {...change, plans:[{}]})).json(), {error:'plans'})
})
