import test from 'node:test'
import assert from 'node:assert/strict'
import worker, { DrawingRoom } from '../worker/index.js'
import { validDrawings } from '../worker/validation.js'
import { reconcile, splitInvite } from '../src/room.ts'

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
