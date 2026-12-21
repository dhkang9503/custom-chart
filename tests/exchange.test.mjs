import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, createHash, randomBytes } from 'node:crypto'
import worker, { DrawingRoom } from '../worker/index.js'
import { readExchange } from '../worker/exchange.js'
import { hasAccountSummary, syncProblem } from '../src/exchange.ts'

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
  readOnly: true,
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

test('all four browsers see the same Gate data without trading or display state', async () => {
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
  for (const key of keys) {
    const body = await (await worker.fetch(request('exchange/snapshot', { room, key }), env)).json()
    for (const k of ['position', 'orders', 'history', 'fills', 'account'])
      assert.deepEqual(body[k], accountData[k])
    for (const k of ['trading', 'canTrade', 'risk', 'display']) assert.ok(!(k in body))
  }
  assert.equal(reads, 4)
  assert.deepEqual(data.get('room'), original)
})

test('retired clients and pending alarms can never submit commands', async () => {
  const { env, data, storage } = setup()
  env.TRADE_SECRET = id() + id()
  data.get('room').execution = { ticket: id() }
  const before = structuredClone(data)
  for (const path of ['preview', 'execute', 'manage', 'risk', 'display', 'lifecycle']) {
    const r = await worker.fetch(request('exchange/' + path, { room, key, command: {} }), env)
    assert.equal(r.status, 404)
    assert.equal((await readExchange(storage, env, member, path)).status, 403)
  }
  await new DrawingRoom({storage}, env).alarm()
  assert.deepEqual(data, before)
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
    assert.equal(body.readOnly, true)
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
  const { env } = setup()
  const internet = ctx.mock.method(globalThis, 'fetch', async () => Response.json(payload()))
  env.EXCHANGE_API_ORIGIN = 'https://public.invalid'
  const read = () => worker.fetch(request('exchange/snapshot'), env)
  const preview = () => worker.fetch(request('exchange/preview', { key, room, command: {} }), env)
  delete env.CHART_API
  assert.equal((await read()).status, 503)
  assert.equal((await preview()).status, 404)
  env.CHART_API = { fetch: async () => { throw Error('tunnel offline') } }
  const failed = await read()
  assert.equal(failed.status, 503)
  assert.deepEqual(await failed.json(), { error: 'unavailable', reason: 'vpc_error' })
  assert.equal((await preview()).status, 404)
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

test('only confirmed, paired, saved position orders use the dedicated signing key', async () => {
  const { env, data } = setup()
  const plan = { entry:45519, stop:45411, target:46853.4, leverage:10, budget:5,
    entryRate:.05, exitRate:.05, takerRate:.05 }
  const ticket = { action:'place', requestId:id(), drawingId:'test1', desk:'journal', period:'5m',
    version:2, at:Date.now(), quantity:.0322, margin:147, plan }
  const send = (v = {}, k = key) =>
    worker.fetch(request('exchange/ticket',{ room, key:k, ticket:{...ticket,...v} }),env)
  assert.equal((await send()).status,403)
  env.TRADE_SECRET=id()+id()
  assert.equal((await send({},id())).status,403)
  assert.equal((await send({ action:'market' })).status,400)
  assert.equal((await send({ version:1 })).status,400)
  assert.equal((await send({ version:undefined })).status,400)
  assert.equal((await send({ at:1 })).status,400)
  assert.equal((await send()).status,409)
  const {entry,stop,target,...risk} = plan
  data.set('journalDrawings', [{id:'test1',tool:'position',side:1,
    points:[{p:entry},{p:target},{p:stop}],risk:{...risk,percent:1}}])
  assert.equal((await send({desk:'cycle'})).status,409)
  assert.equal((await send({plan:{...plan,stop:45000}})).status,409)
  assert.equal((await send({quantity:0.0325})).status,409)
  let calls = 0
  env.CHART_API.fetch = async (url,{ headers, method, body }) => {
    calls++
    assert.equal(url,api+'/v1/ticket')
    assert.equal(method,'POST')
    const raw = JSON.parse(body)
    assert.deepEqual(raw.plan, plan)
    assert.equal(raw.version,2)
    assert.equal('password' in raw,false)
    assert.equal(raw.quantity, .0322)
    assert.equal(raw.margin, 147)
    assert.equal(raw.method,undefined)
    assert.equal(raw.url,undefined)
    assert.equal(headers['X-Chart-Signature'],createHmac('sha256',env.TRADE_SECRET)
      .update([headers['X-Chart-Time'],headers['X-Chart-Nonce'],'POST','/v1/ticket',body].join('\n')).digest('hex'))
    return Response.json({ result:'accepted',orderId:'1001',other:'filtered' })
  }
  const res = await send({ method:'PUT',url:'https://invalid.invalid' })
  assert.deepEqual(await res.json(),{result:'accepted',orderId:'1001'})
  assert.equal(calls,1)
  assert.equal(JSON.stringify([...data]).includes(ticket.requestId),false)
  env.CHART_API.fetch = async () => { calls++; throw Error('lost reply') }
  assert.deepEqual(await (await send()).json(),{error:'unknown'})
  assert.equal(calls,2)
})

test('signing setup is checked by an additional read proof without disclosing keys', async () => {
  const {env}=setup()
  env.TRADE_SECRET=id()+id()
  env.CHART_API.fetch = async (url, {headers,method}) => {
    assert.equal(method,'GET')
    const target = url.slice(api.length)
    const msg = [headers['X-Chart-Time'],headers['X-Chart-Nonce'],'GET',target,''].join('\n')
    assert.equal(headers['X-Chart-Proof'],createHmac('sha256',env.TRADE_SECRET).update(msg).digest('hex'))
    return Response.json({...payload(),readOnly:false,orderEnabled:true,gatePrice:46000,
      orderSetup:{ server:true,paired:true,enabled:true,version:2,secret:env.TRADE_SECRET }})
  }
  const res = await worker.fetch(request('exchange/snapshot'),env)
  const data = await res.json()
  assert.equal(data.orderEnabled,true)
  assert.equal(JSON.stringify(data).includes(env.TRADE_SECRET),false)
  assert.equal(data.gatePrice,46000)
  for (const setup of [{version:undefined}, {paired:false}, {enabled:false}]) {
    env.CHART_API.fetch = async () => Response.json({...payload(), readOnly:false, orderEnabled:true,
      orderSetup:{server:true,paired:true,enabled:true,version:2,...setup}})
    assert.equal((await (await worker.fetch(request('exchange/desk'),env)).json()).orderEnabled,false)
  }
})

test('order desk verifies setup and preserves market and protection data through the room', async () => {
  const { env } = setup()
  const read = () => worker.fetch(request('exchange/desk'),env)
  env.CHART_API.fetch = async () => Response.json(payload())
  assert.equal((await (await read()).json()).reason, 'missing_order_setup')
  const flags = { server:true, paired:false, enabled:true, version:2 }
  env.CHART_API.fetch = async (url, init) => {
    assert.equal(url, api + '/v1/desk?symbol=BTCUSDT')
    assert.equal(init.method, 'GET')
    return Response.json({...payload(), orderSetup:flags, gatePrice:45400, gateLeverage:10,
      gateMode:'CROSS', chartTickets:[], orderEnabled:true})
  }
  const result = await (await read()).json()
  assert.deepEqual(result.orderSetup, {...flags,worker:false})
  assert.equal(result.gatePrice,45400)
  assert.equal(result.gateLeverage,10)
  assert.equal(result.orderEnabled,false)
  assert.deepEqual(result.chartTickets,[])
})
