import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, createHash, randomBytes } from 'node:crypto'
import worker, { DrawingRoom } from '../worker/index.js'
import { readExchange } from '../worker/exchange.js'
import { comparePlan } from '../src/exchange.ts'

const id = () => randomBytes(16).toString('hex')
const digest = (value) => createHash('sha256').update(value).digest('hex')
const time = () => Math.floor(Date.now() / 1000)
const room = id(),
  key = id(),
  peer = id()
const member = digest(key)
const chart = 'https://chart.invalid'
const payload = () => ({
  exchange: 'gate',
  symbol: 'BTCUSDT',
  syncedAt: Date.now(),
  fresh: true,
  account: { equity: 690 },
  position: null,
  orders: [],
  fills: [],
  history: [],
})
const request = (path, body = { room, key }, headers = {}) => {
  const json = JSON.stringify(body)
  return new Request(chart + '/api/' + path, {
    method: 'POST',
    body: json,
    headers: {
      Origin: chart,
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(json)),
      ...headers,
    },
  })
}
function setup() {
  const data = new Map([['room', { members: [member, digest(peer)], revision: 7, drawings: [] }]])
  const storage = {
    get: async (k) => data.get(k),
    put: async (k, v) => data.set(k, v),
    transaction: (f) => f(storage),
  }
  const env = {
    EXCHANGE_ROOM_ID: room,
    EXCHANGE_DEVICE_IDS: member,
    PROXY_SECRET: id() + id(),
    EXCHANGE_API_ORIGIN: 'https://api.invalid',
    ROOMS: {
      idFromName: (r) => r,
      get: (r) => {
        assert.equal(r, room)
        return {
          fetch: (url, options) =>
            new DrawingRoom({ storage }, env).fetch(new Request(url, options)),
        }
      },
    },
  }
  return { env, data, storage }
}
function webhook(env, events, delta = 0) {
  const nonce = id(),
    stamp = String(time() + delta)
  const body = { events }
  const mac = createHmac('sha256', env.PROXY_SECRET)
    .update([stamp, nonce, 'POST', '/api/exchange/events', JSON.stringify(body)].join('\n'))
    .digest('hex')
  return request('exchange/events', body, {
    'X-Chart-Time': stamp,
    'X-Chart-Nonce': nonce,
    'X-Chart-Signature': mac,
  })
}

test('a shared chart invitation alone does not grant account access', async () => {
  const { env, data } = setup()
  const get = (args, headers) => worker.fetch(request('exchange/snapshot', args, headers), env)
  assert.equal((await get({ key: peer, room })).status, 403)
  assert.equal((await get({ key, room: id() })).status, 403)
  assert.equal((await get({ key, room }, { Origin: 'https://evil.invalid' })).status, 403)
  assert.equal((await worker.fetch(request('exchange/orders/new'), env)).status, 404)
  assert.equal((await worker.fetch(request('exchange/snapshot'), {})).status, 503)
  data.get('room').members = [digest(peer)]
  assert.equal((await get()).status, 403)
  assert.equal(
    (await worker.fetch(request('drawing-room', { key: peer, room, action: 'exchange' }), env))
      .status,
    400,
  )
})

test('GET allowlist, signed request and response isolation, including revocation in flight', async () => {
  const { env, data, storage } = setup()
  const call = (name, send) => readExchange(storage, env, member, name, send)
  for (const name of ['account', 'positions', 'orders', 'fills', 'history', 'health', 'snapshot']) {
    const result = await call(name, async (url, options) => {
      const path = '/v1/' + name + '?symbol=BTCUSDT'
      assert.equal(url, env.EXCHANGE_API_ORIGIN + path)
      assert.equal(options.method, 'GET')
      assert.equal(options.redirect, 'manual')
      const h = options.headers
      const mac = createHmac('sha256', env.PROXY_SECRET)
        .update([h['X-Chart-Time'], h['X-Chart-Nonce'], 'GET', path, ''].join('\n'))
        .digest('hex')
      assert.equal(mac, h['X-Chart-Signature'])
      assert.ok(!JSON.stringify(options).includes(key))
      return Response.json({ ...payload(), positions: [], secret: 'do not forward' })
    })
    assert.equal(result.status, 200)
    assert.match(result.headers.get('cache-control'), /no-store/)
    const body = await result.json()
    assert.ok(!('secret' in body))
    if (name !== 'account' && name !== 'snapshot') assert.ok(!('account' in body))
  }
  const revoked = await call('snapshot', async () => {
    data.get('room').members = []
    return Response.json(payload())
  })
  assert.equal(revoked.status, 403)
})

test('stale, insecure, failed or malformed API responses do not reach the browser', async () => {
  const { env, storage } = setup()
  for (const response of [
    Response.json({ ...payload(), fresh: false }),
    Response.json({ ...payload(), syncedAt: 0 }),
    Response.json({ ...payload(), position: undefined }),
    Response.json({ message: 'private error' }, { status: 401 }),
  ]) {
    const res = await readExchange(storage, env, member, 'snapshot', async () => response)
    assert.equal(res.status, 503)
    assert.deepEqual(await res.json(), { error: 'unavailable' })
  }
  env.EXCHANGE_API_ORIGIN = 'http://invalid'
  let called = false
  const res = await readExchange(storage, env, member, 'snapshot', async () => {
    called = true
  })
  assert.equal(res.status, 503)
  assert.equal(called, false)
})

test('signed webhook retries are idempotent and never touch shared plan revisions or leak events', async () => {
  const { env, data, storage } = setup()
  const events = [{ id: digest(id()), at: Date.now(), type: 'FILLED', other: 'ignored' }]
  const send = (req) => worker.fetch(req, env)
  assert.equal((await send(webhook(env, events, -70))).status, 403)
  assert.equal((await send(webhook(env, [{ ...events[0], type: 'other' }]))).status, 403)
  assert.equal((await send(webhook({ ...env, PROXY_SECRET: id() }, events))).status, 403)
  for (let i = 0; i < 2; i++)
    assert.deepEqual(await (await send(webhook(env, events))).json(), { accepted: 1 })
  assert.equal(data.get('room').revision, 7)
  assert.equal(data.get('exchange-events').length, 1)
  const shared = await (
    await send(request('drawing-room', { room, key: peer, action: 'read' }))
  ).json()
  assert.deepEqual(shared, { revision: 7, count: 2, drawings: [] })
  const res = await readExchange(storage, env, member, 'snapshot', async () =>
    Response.json(payload()),
  )
  const body = await res.json()
  assert.equal(body.events[0].id, events[0].id)
  assert.equal(body.events[0].other, undefined)
})

test('risk comparison uses remaining entry quantities only, with direction and zone filters', () => {
  const order = {
    side: 'BUY',
    kind: 'LIMIT',
    price: 43000,
    remainingQuantity: 0.02,
    filledQuantity: 0.01,
  }
  const snapshot = {
    ...payload(),
    position: { side: 'LONG', entryPrice: 43100, quantity: 0.01 },
    orders: [
      order,
      { ...order, price: 42900 },
      { ...order, side: 'SELL' },
      { ...order, reduceOnly: true },
      { ...order, kind: 'TRIGGER' },
    ],
  }
  const t = { side: 'LONG', low: 43000, high: 43130, sl: 42650, risk: 3 }
  const a = comparePlan(snapshot, t)
  assert.equal(a.left, 0.02)
  assert.equal(a.currentLoss, 4.5)
  assert.equal(a.allLoss, 11.5)
  assert.equal(a.limit, 20.7)
  const short = { ...t, side: 'SHORT', sl: 43500 }
  assert.equal(comparePlan(snapshot, short).opposite, true)
  assert.equal(comparePlan({ ...snapshot, position: null }, short).allLoss, 10)
})
