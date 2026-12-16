import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, createHash, randomBytes } from 'node:crypto'
import worker, { DrawingRoom } from '../worker/index.js'
import { readExchange, tradeCommand, syncExecution } from '../worker/exchange.js'
import { comparePlan, hasAccountSummary, syncProblem } from '../src/exchange.ts'

const id = () => randomBytes(16).toString('hex')
const digest = (value) => createHash('sha256').update(value).digest('hex')
const time = () => Math.floor(Date.now() / 1000)
const room = id(),
  key = id(),
  peer = id()
const member = digest(key)
const chart = 'https://chart.invalid'
const api = 'http://127.0.0.1:8789'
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
    PROXY_SECRET: id() + id(),
    CHART_API: { fetch: async () => assert.fail('Unexpected call to EC2') },
    ROOMS: {
      idFromName: (r) => r,
      get: (r) => {
        assert.equal(r, room)
        return {
          fetch: (url, options) => new DrawingRoom({ storage }, env).fetch(new Request(url, options)),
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

test('an unused invitation, a different room or a revoked key cannot read the account', async () => {
  const { env, data } = setup()
  const get = (args, headers) => worker.fetch(request('exchange/snapshot', args, headers), env)
  const ticket = id()
  await worker.fetch(request('drawing-room', { room, key, action: 'invite', ticket }), env)
  assert.equal((await get({ key: ticket, room })).status, 403)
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

test('all four browsers see the same Gate data and a shared, versioned chart preference', async () => {
  const { env, data } = setup()
  const keys = [key, peer, id(), id()]
  data.get('room').members = keys.map(digest)
  const original = structuredClone(data.get('room'))
  const accountData = {
    account: { equity: 780 },
    position: { side: 'LONG', quantity: 0.01, entryPrice: 48670.5 },
    orders: [{ kind: 'TP' }, { kind: 'SL' }],
    fills: [{ id: 'trade' }],
    history: [{ id: 'closed' }],
    trading: { active: { id: 'pc' }, journal: [{ id: 'previous' }] },
  }
  let reads = 0
  env.CHART_API.fetch = async (url, options) => {
    assert.equal(options.method, 'GET')
    assert.equal(url, api + '/v1/snapshot?symbol=BTCUSDT')
    reads++
    return Response.json({ ...payload(), ...accountData, display: { visible: false, revision: 99 } })
  }
  const toggle = (key, visible, revision) =>
    worker.fetch(request('exchange/display', { room, key, command: { visible, revision } }), env)
  async function checkAll(visible, revision) {
    for (const key of keys) {
      const res = await worker.fetch(request('exchange/snapshot', { room, key }), env)
      const info = await res.json()
      assert.deepEqual(info.display, { visible, revision })
      assert.equal(info.canTrade, false)
      for (const [field, value] of Object.entries(accountData)) assert.deepEqual(info[field], value)
    }
  }
  await checkAll(true, 0)
  const result = await toggle(keys[3], false, 0)
  assert.equal(result.status, 200)
  assert.match(result.headers.get('cache-control'), /no-store/)
  await checkAll(false, 1)
  const conflict = await toggle(peer, true, 0)
  assert.equal(conflict.status, 409)
  assert.deepEqual(await conflict.json(), { display: { visible: false, revision: 1 } })
  assert.equal((await toggle(key, true, 1)).status, 200)
  await checkAll(true, 2)
  assert.equal(reads, 12)
  assert.deepEqual([...data], [['room', original], ['gate-display', { visible: true, revision: 2 }]])
})

test('only paired browsers can change Gate display settings, without a trading request', async () => {
  const { env, data } = setup()
  const set = (command, props = {}, headers = {}) =>
    worker.fetch(request('exchange/display', { room, key, command, ...props }, headers), env)
  const valid = { visible: false, revision: 0 }
  for (const invalid of [undefined, {}, { ...valid, visible: 0 }, { ...valid, revision: -1 }, { visible: true }])
    assert.equal((await set(invalid)).status, 400)
  assert.equal((await set(valid, { room: id() })).status, 403)
  assert.equal((await set(valid, { key: id() })).status, 403)
  assert.equal((await set(valid, {}, { Origin: 'https://evil.invalid' })).status, 403)
  data.get('room').members = [digest(peer)]
  assert.equal((await set(valid)).status, 403)
  assert.equal(data.has('gate-display'), false)
})

test('GET allowlist, signed request and response isolation, including revocation in flight', async () => {
  const { env, data, storage } = setup()
  const call = (name, send) => {
    env.CHART_API.fetch = send
    return readExchange(storage, env, member, name)
  }
  for (const name of ['account', 'positions', 'orders', 'fills', 'history', 'health', 'snapshot']) {
    const result = await call(name, async (url, options) => {
      const path = '/v1/' + name + '?symbol=BTCUSDT'
      assert.equal(url, api + path)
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

test('account summary accepts zero balances and distinguishes flat from missing position', () => {
  const account = { balance: 0, equity: 0, available: 0, positionMargin: 0, orderMargin: 0 }
  const snapshot = { ...payload(), events: [], account }
  assert.equal(hasAccountSummary(snapshot), true)
  for (const field of Object.keys(account)) {
    assert.equal(hasAccountSummary({ ...snapshot, account: { ...account, [field]: null } }), false)
  }
  for (const invalid of [{ position: undefined }, { orders: null }, { syncedAt: NaN }]) {
    assert.equal(hasAccountSummary({ ...snapshot, ...invalid }), false)
  }
})

test('account summary checks the actual position and accepts losses and optional leverage', () => {
  const snapshot = {
    ...payload(), events: [],
    account: { balance: 500, equity: 498, available: 250, positionMargin: 20, orderMargin: 228 },
  }
  const position = { side: 'SHORT', quantity: 0.023, entryPrice: 42250, marginMode: 'CROSS',
    leverage: null, unrealizedPnl: -2 }
  assert.equal(hasAccountSummary({ ...snapshot, position }), true)
  const check = (change) => hasAccountSummary({ ...snapshot, position: { ...position, ...change } })
  assert.equal(check({ side: 'LONG', marginMode: 'ISOLATED', leverage: 5 }), true)
  for (const invalid of [{ side: '' }, { quantity: 0 }, { unrealizedPnl: null },
    { entryPrice: Infinity }, { marginMode: 'unknown' }, { leverage: '10' }]) {
    assert.equal(check(invalid), false)
  }
})

test('stale, redirected, failed or malformed VPC responses do not reach the browser', async () => {
  const { env, storage } = setup()
  for (const [response, reason] of [
    [Response.json({ ...payload(), fresh: false }), 'stale'],
    [Response.json({ ...payload(), syncedAt: 0 }), 'stale'],
    [Response.json({ ...payload(), position: undefined }), 'invalid_data'],
    [Response.json({ error: 'stale', sensitive: key }, { status: 503 }), 'stale'],
    [Response.json({ message: 'private error' }, { status: 401 }), 'api_denied'],
    [Response.json({ error: 'denied' }, { status: 403 }), 'api_denied'],
    [new Response(key, { status: 502 }), 'api_http_502'],
    [Response.json(payload(), { status: 307, headers: { Location: 'https://example.invalid' } }), 'api_http_307'],
  ]) {
    env.CHART_API.fetch = async () => response
    const res = await readExchange(storage, env, member, 'snapshot')
    assert.equal(res.status, 503)
    assert.deepEqual(await res.json(), { error: 'unavailable', reason })
    assert.ok(syncProblem(reason))
  }
})

test('only paired readers receive sanitized VPC failure categories, never raw errors', async () => {
  const { env, data } = setup()
  for (const [error, reason] of [
    [new Error('ProxyError: dns_error ' + key), 'dns_error'],
    [new Error('ProxyError: destination_ip_prohibited'), 'destination_ip_prohibited'],
    [new Error('ProxyError: ' + key), 'vpc_error'],
    [new DOMException(key, 'TimeoutError'), 'timeout'],
  ]) {
    env.CHART_API.fetch = async () => { throw error }
    const res = await worker.fetch(request('exchange/snapshot'), env)
    assert.equal(res.status, 503)
    assert.deepEqual(await res.json(), { error: 'unavailable', reason })
    assert.ok(syncProblem(reason))
  }
  assert.equal(syncProblem('private error ' + key), '')
  env.CHART_API.fetch = async () => {
    data.get('room').members = []
    throw new Error('ProxyError: dns_error')
  }
  const revoked = await worker.fetch(request('exchange/snapshot'), env)
  assert.equal(revoked.status, 403)
  assert.deepEqual(await revoked.json(), { error: 'denied' })
})

test('missing room or proxy configuration keeps a bound service disabled', async () => {
  const { env } = setup()
  for (const missing of [{ EXCHANGE_ROOM_ID: '' }, { PROXY_SECRET: 'short' }]) {
    const result = await worker.fetch(request('exchange/snapshot'), { ...env, ...missing })
    assert.equal(result.status, 503)
    assert.deepEqual(await result.json(), { error: 'disabled' })
  }
})

test('no public fetch when VPC is missing or down, with legacy settings present', async (ctx) => {
  const { env, t } = await liveRoom()
  const internet = ctx.mock.method(globalThis, 'fetch', async () => Response.json(payload()))
  env.EXCHANGE_API_ORIGIN = 'https://public.invalid'
  const read = () => worker.fetch(request('exchange/snapshot'), env)
  const preview = () => worker.fetch(request('exchange/preview', { key, room, command: { plan: t } }), env)
  delete env.CHART_API
  assert.equal((await read()).status, 503)
  assert.equal((await preview()).status, 503)
  env.CHART_API = { fetch: async () => { throw Error('tunnel offline') } }
  const failed = await read()
  assert.equal(failed.status, 503)
  assert.deepEqual(await failed.json(), { error: 'unavailable', reason: 'vpc_error' })
  assert.equal((await preview()).status, 503)
  assert.equal(internet.mock.callCount(), 0)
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
  env.CHART_API.fetch = async () => Response.json(payload())
  const res = await readExchange(storage, env, member, 'snapshot')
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

const plan = () => ({
  kind: 'trade',
  id: 'btc',
  side: 'SHORT',
  low: 48670,
  high: 48950,
  tp: 44750,
  sl: 51200,
  trigger: '이하',
  cancel: 43656,
  risk: 3,
  stage: '대기',
  title: '숏',
  period: '1H',
  created: Date.now(),
  updated: Date.now(),
  reason: '',
  review: '',
  parent: '',
})
async function liveRoom() {
  const { env, data, storage } = setup()
  const t = plan()
  data.get('room').plans = [t]
  env.TRADE_SECRET = id() + id()
  storage.setAlarm = async (v) => data.set('alarm', v)
  storage.deleteAlarm = async () => data.delete('alarm')
  storage.getAlarm = async () => data.get('alarm')
  storage.delete = async (k) => data.delete(k)
  return { env, data, storage, t }
}
test('risk defaults sync across members without mutating a pending plan, order or display setting', async () => {
  const { env, data } = await liveRoom()
  const keys = [key, peer, id(), id()]
  const r = data.get('room')
  r.members = keys.map(digest)
  r.execution = { ticket: id(), id: 'btc', at: Date.now() }
  const original = structuredClone(r)
  const set = (percent, revision, who = key) =>
    worker.fetch(request('exchange/risk', { room, key: who, command: { percent, revision } }), env)
  const read = (key) =>
    worker.fetch(request('exchange/risk', { room, key, command: { action: 'read' } }), env)
  assert.equal((await read(id())).status, 403)
  assert.deepEqual(await (await read(peer)).json(), { risk: { percent: 3, revision: 0 } })
  for (const bad of [0, 0.09, 5.01, '3', null, true, undefined])
    assert.equal((await set(bad, 0)).status, 400)
  assert.equal((await set(2, -1)).status, 400)
  assert.equal((await set(2, 0, id())).status, 403)
  assert.equal(data.has('gate-risk'), false)
  env.CHART_API.fetch = async (url, options) => {
    assert.equal(options.method, 'GET')
    assert.equal(url, api + '/v1/snapshot?symbol=BTCUSDT')
    return Response.json({ ...payload(), risk: { percent: 1, revision: 20 } })
  }
  async function check(percent, revision) {
    for (const key of keys) {
      const res = await worker.fetch(request('exchange/snapshot', { room, key }), env)
      assert.deepEqual((await res.json()).risk, { percent, revision })
    }
  }
  await check(3, 0)
  assert.equal((await set(0.1, 0)).status, 200)
  await check(0.1, 1)
  const conflict = await set(5, 0, peer)
  assert.equal(conflict.status, 409)
  assert.deepEqual(await conflict.json(), { risk: { percent: 0.1, revision: 1 } })
  assert.equal((await set(5, 1, peer)).status, 200)
  assert.deepEqual(await (await read(key)).json(), { risk: { percent: 5, revision: 2 } })
  await check(5, 2)
  assert.deepEqual([...data], [['room', original], ['gate-risk', { percent: 5, revision: 2 }]])
})

test('risk changes invalidate old previews even with a new plan attached to the old ticket', async () => {
  const { env, data, storage, t } = await liveRoom()
  const ticket = id()
  let calls = 0
  env.CHART_API.fetch = async (url) => {
    calls++
    assert.equal(url, api + '/v1/preview')
    return Response.json({ ticket, expires: Date.now() + 45000, quote: { orders: [{}] } })
  }
  const preview = (plan) => tradeCommand(storage, env, member, 'preview', { plan })
  const execute = (plan) => tradeCommand(storage, env, member, 'execute', { plan, ticket })
  assert.equal((await preview(t)).status, 200)
  for (const risk of [5, 0.1, 0.09, 5.01]) {
    const next = { ...t, risk }
    data.get('room').plans = [next]
    assert.equal((await execute(t)).status, 409)
    assert.equal((await execute(next)).status, 409)
    if (risk < 0.1 || risk > 5) assert.equal((await preview(next)).status, 409)
  }
  assert.equal(calls, 1)
  assert.equal(data.get('room').execution, undefined)
})

test('trading requires a distinct secret, API enablement and current room membership', async () => {
  const { env, data, storage, t } = await liveRoom()
  const input = { plan: t, settings: { count: 5, shape: 'flat', leverage: 10 } }
  const submit = () => worker.fetch(request('exchange/preview', { key, room, command: input }), env)
  const canTrade = async (enabled) => {
    env.CHART_API.fetch = async () => Response.json({ ...payload(), enabled })
    const res = await readExchange(storage, env, member, 'snapshot')
    return (await res.json()).canTrade
  }
  assert.equal(await canTrade(false), false)
  assert.equal(await canTrade(true), true)
  for (const secret of [undefined, 'short', env.PROXY_SECRET]) {
    env.TRADE_SECRET = secret
    assert.equal((await submit()).status, 403)
    assert.equal(await canTrade(true), false)
  }
  env.TRADE_SECRET = id() + id()
  assert.equal((await worker.fetch(request('exchange/execute', { key, room }), env)).status, 403)
  const outsider = id()
  for (const resource of ['preview', 'execute', 'manage']) {
    for (const auth of [{ room, key: outsider }, { room: id(), key }]) {
      const req = request('exchange/' + resource, { ...auth, command: input })
      assert.equal((await worker.fetch(req, env)).status, 403)
    }
  }
  data.get('room').members = [digest(peer)]
  assert.equal((await submit()).status, 403)
})

test('four paired browsers can each save a plan and trade a plan from another browser', async (ctx) => {
  const { env, data, t } = await liveRoom()
  const keys = [key, peer, id(), id()]
  const send = (key, path, args = {}) =>
    worker.fetch(request(path, { room, key, ...args }), env)
  const draw = (key, action, fields) => send(key, 'drawing-room', { action, ...fields })
  for (const next of keys.slice(2)) {
    const ticket = id()
    assert.equal((await draw(key, 'invite', { ticket })).status, 200)
    assert.equal((await draw(next, 'join', { ticket })).status, 200)
  }
  const calls = []
  const internet = ctx.mock.method(globalThis, 'fetch', async () => Response.error())
  env.CHART_API.fetch = async (url, options) => {
    assert.equal(new URL(url).origin, api)
    const path = new URL(url).pathname
    if (path === '/v1/snapshot') return Response.json({ ...payload(), enabled: true })
    const command = JSON.parse(options.body)
    calls.push({ path, member: command.member })
    if (path === '/v1/preview')
      return Response.json({ ticket: id(), expires: Date.now() + 45000, quote: { orders: [{}] } })
    return Response.json({ accepted: true })
  }
  for (const [index, author] of keys.entries()) {
    const operator = keys[(index + 1) % keys.length]
    const snap = await send(operator, 'exchange/snapshot')
    assert.equal((await snap.json()).canTrade, true)
    const saved = { ...t, tp: t.tp + index }
    const res = await draw(author, 'save', {
      revision: data.get('room').revision, drawings: [], plans: [saved],
    })
    assert.equal(res.status, 200)
    const shared = await (await draw(operator, 'read')).json()
    assert.equal(shared.count, 4)
    assert.deepEqual(shared.plans, [saved])
    const command = { plan: shared.plans[0], settings: { count: 5, leverage: 10, shape: 'flat' } }
    const preview = await send(operator, 'exchange/preview', { command })
    assert.equal(preview.status, 200)
    const { ticket } = await preview.json()
    assert.deepEqual(calls.at(-1), { path: '/v1/preview', member: digest(operator) })
    const execute = (who) => send(who, 'exchange/execute', { command: { plan: saved, ticket } })
    assert.equal((await execute(author)).status, 409)
    if (index === keys.length - 1) {
      assert.equal((await execute(operator)).status, 200)
      assert.equal((await execute(operator)).status, 409)
      const manage = { ticket, revision: 1, action: 'cancel' }
      assert.equal((await send(author, 'exchange/manage', { command: manage })).status, 200)
      assert.deepEqual(calls.at(-1), { path: '/v1/manage', member: digest(author) })
    }
  }
  assert.equal(calls.filter((c) => c.path === '/v1/execute').length, 1)
  assert.equal(internet.mock.callCount(), 0)
})

test('preview, execution lock, request signature, stale edits and private journal isolation', async () => {
  const { env, data, storage, t } = await liveRoom()
  const ticket = id()
  const requests = []
  env.CHART_API.fetch = async (url, options) => {
    assert.equal(new URL(url).origin, api)
    const path = new URL(url).pathname
    const h = options.headers
    assert.equal(options.method, 'POST')
    assert.equal(options.redirect, 'manual')
    assert.equal(
      createHmac('sha256', env.TRADE_SECRET)
        .update([h['X-Chart-Time'], h['X-Chart-Nonce'], 'POST', path, options.body].join('\n'))
        .digest('hex'),
      h['X-Chart-Signature'],
    )
    const command = JSON.parse(options.body)
    assert.equal(command.member, member)
    assert.ok(!('key' in command) && !('url' in command) && !('size' in command))
    requests.push(path)
    return Response.json(
      path.endsWith('preview')
        ? { ticket, expires: Date.now() + 45000, quote: { orders: [{}] } }
        : { accepted: true },
    )
  }
  const call = (name, input) => tradeCommand(storage, env, member, name, input)
  const preview = {
    plan: t,
    settings: { count: 10, shape: 'flat', leverage: 10 },
    url: 'https://bad.invalid',
    size: 10,
  }
  assert.equal((await call('preview', { ...preview, plan: { ...t, risk: 4 } })).status, 409)
  assert.equal((await call('preview', preview)).status, 200)
  assert.equal((await call('execute', { ticket: id(), plan: t })).status, 409)
  assert.equal((await call('execute', { ticket, plan: t })).status, 200)
  assert.equal((await call('execute', { ticket, plan: t })).status, 409)
  assert.deepEqual(requests, ['/v1/preview', '/v1/execute'])
  const lock = data.get('room').execution
  const save = async (plans) =>
    worker.fetch(
      request('drawing-room', {
        action: 'save',
        key,
        room,
        revision: data.get('room').revision,
        drawings: [],
        plans,
      }),
      env,
    )
  assert.equal((await save([])).status, 409)
  assert.equal((await save([{ ...t, stage: '폐기' }])).status, 409)
  assert.equal((await save([{ ...t, risk: 5 }])).status, 409)
  assert.equal((await save([{ ...t, review: '계획 유지' }])).status, 200)
  assert.equal((await call('manage', { ticket, revision: 1, action: 'cancel' })).status, 200)
  env.CHART_API.fetch = async () => { throw Error('offline') }
  await syncExecution(storage, env, lock)
  assert.ok(data.get('room').execution && data.get('alarm'))
  const mirror = async (state, stage) => {
    env.CHART_API.fetch = async (url, options) => {
      const path = '/v1/lifecycle?ticket=' + ticket
      assert.equal(url, api + path)
      assert.equal(options.method, 'GET')
      const h = options.headers
      const mac = createHmac('sha256', env.PROXY_SECRET)
        .update([h['X-Chart-Time'], h['X-Chart-Nonce'], 'GET', path, ''].join('\n'))
        .digest('hex')
      assert.equal(mac, h['X-Chart-Signature'])
      return Response.json({
        state,
        stage,
        planId: 'btc',
        tp: 44750,
        sl: 50900,
        pnl: 900.99,
        ended: Date.now(),
      })
    }
    await syncExecution(storage, env, lock)
  }
  await mirror('active', '부분체결')
  assert.equal(data.get('room').plans[0].stage, '부분체결')
  assert.equal(data.get('room').plans[0].sl, 50900)
  await mirror('done', '익절')
  assert.equal(data.get('room').plans[0].stage, '익절')
  assert.equal(data.get('room').plans[0].review, '계획 유지')
  assert.equal(data.get('room').execution, undefined)
  assert.equal(data.get('alarm'), undefined)
  const shared = await (
    await worker.fetch(request('drawing-room', { action: 'read', room, key: peer }), env)
  ).text()
  assert.ok(!shared.includes(ticket) && !shared.includes('900.99'))
})
test('only confirmed cancellation ends a live scenario, even after an ambiguous POST', async () => {
  const { env, storage, data, t } = await liveRoom()
  const ticket = id()
  env.CHART_API.fetch = async () =>
    Response.json({ ticket, expires: Date.now() + 40000, quote: { orders: [{}] } })
  await tradeCommand(storage, env, member, 'preview', { plan: t, settings: {} })
  env.CHART_API.fetch = async () => { throw Error('response lost') }
  const lost = await tradeCommand(storage, env, member, 'execute', { ticket, plan: t })
  assert.equal(lost.status, 503)
  const lock = data.get('room').execution
  assert.ok(lock)
  env.CHART_API.fetch = async () => Response.json({ state: 'unused', expires: Date.now() + 1000 })
  await syncExecution(storage, env, lock)
  assert.ok(data.get('room').execution)
  env.CHART_API.fetch = async () =>
    Response.json({
      state: 'done',
      planId: 'btc',
      stage: '폐기',
      exit: 43656,
      tp: 44750,
      sl: 51200,
      ended: Date.now(),
    })
  await syncExecution(storage, env, lock)
  assert.equal(data.get('room').records[0].cause, '폐기선 도달')
  assert.equal(data.get('room').plans[0].stage, '폐기')
  assert.equal(data.get('room').execution, undefined)
})

test('reset unlocks the next preview before the room alarm only after ticket confirmation', async () => {
  const { env, storage, data, t } = await liveRoom()
  const ticket = id()
  const next = id()
  const preview = () => tradeCommand(storage, env, member, 'preview', { plan: t, settings: {} })
  let finished = false
  env.CHART_API.fetch = async (url) => {
    const { pathname } = new URL(url)
    if (pathname === '/v1/snapshot')
      return Response.json({ ...payload(), trading: { active: null, journal: [{ ticket }] } })
    if (pathname === '/v1/lifecycle')
      return Response.json({
        state: finished ? 'done' : 'active', planId: t.id, stage: '대기', tp: t.tp, sl: t.sl,
      })
    if (pathname === '/v1/execute') return Response.json({ accepted: true })
    return Response.json({
      ticket: finished ? next : ticket, expires: Date.now() + 40000, quote: { orders: [{}] },
    })
  }
  await preview()
  await tradeCommand(storage, env, member, 'execute', { ticket, plan: t })
  await readExchange(storage, env, member, 'snapshot')
  assert.equal(data.get('room').execution.ticket, ticket)
  finished = true
  await readExchange(storage, env, member, 'snapshot')
  assert.equal(data.get('room').execution, undefined)
  assert.equal(data.get('room').records[0].executing, undefined)
  assert.equal((await (await preview()).json()).ticket, next)
})
