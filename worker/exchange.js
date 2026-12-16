import { actions } from '../src/exchange.ts'

const prefix = '/api/exchange/'
const resources = new Set([
  'snapshot',
  'account',
  'positions',
  'orders',
  'fills',
  'history',
  'health',
])
const token = /^[0-9a-f]{32}$/
const hex = /^[0-9a-f]{64}$/
const utf = new TextEncoder()
const response = (data, status = 200) =>
  Response.json(data, {
    status,
    headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' },
  })
const denied = () => response({ error: 'denied' }, 403)
function origin(base) {
  const url = new URL(base)
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw Error('Origin required')
  return url.origin
}
const hmac = (secret) =>
  crypto.subtle.importKey('raw', utf.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ])
function message(time, nonce, method, path, body = '') {
  return utf.encode([time, nonce, method, path, body].join('\n'))
}
async function authorizedWebhook(request, secret) {
  const time = request.headers.get('X-Chart-Time') ?? ''
  const nonce = request.headers.get('X-Chart-Nonce') ?? ''
  const signature = request.headers.get('X-Chart-Signature') ?? ''
  if (
    !/^\d{10}$/.test(time) ||
    Math.abs(Date.now() / 1000 - Number(time)) > 60 ||
    !token.test(nonce) ||
    !hex.test(signature)
  )
    return
  const body = await request.text()
  const bytes = Uint8Array.from(signature.match(/../g), (pair) => parseInt(pair, 16))
  if (
    !(await crypto.subtle.verify(
      'HMAC',
      await hmac(secret),
      bytes,
      message(time, nonce, 'POST', prefix + 'events', body),
    ))
  )
    return
  let events
  try {
    events = JSON.parse(body).events
  } catch {
    return
  }
  if (
    !Array.isArray(events) ||
    !events.length ||
    events.length > 32 ||
    !events.every(
      (e) =>
        e &&
        typeof e.id === 'string' &&
        hex.test(e.id) &&
        typeof e.type === 'string' &&
        Object.hasOwn(actions, e.type) &&
        Number.isSafeInteger(e.at) &&
        e.at > 0 &&
        e.at <= Date.now() + 60000,
    )
  )
    return
  return events.map(({ id, type, at }) => ({ id, type, at }))
}

// Only this entry point selects the internal Durable Object route. No browser
// action on /api/drawing-room can inject events or authorize an exchange read.
export async function exchange(request, env) {
  const url = new URL(request.url)
  const resource = url.pathname.slice(prefix.length)
  if (
    request.method !== 'POST' ||
    url.search ||
    !request.headers.get('Content-Type')?.startsWith('application/json')
  )
    return denied()
  const hook = resource === 'events'
  if (!hook && !resources.has(resource)) return response({ error: 'unknown' }, 404)
  const size = Number(request.headers.get('Content-Length'))
  if (!size || size > (hook ? 16384 : 512)) return response({ error: 'size' }, 413)
  if (
    !token.test(env.EXCHANGE_ROOM_ID ?? '') ||
    !(env.PROXY_SECRET?.length >= 32) ||
    !env.EXCHANGE_API_ORIGIN ||
    !env.EXCHANGE_DEVICE_IDS
  )
    return response({ error: 'disabled' }, 503)
  const room = env.ROOMS.get(env.ROOMS.idFromName(env.EXCHANGE_ROOM_ID))
  function internal(path, payload) {
    return room.fetch('https://room.local/' + path, {
      method: 'POST',
      body: JSON.stringify(payload),
    })
  }
  if (hook) {
    const events = await authorizedWebhook(request, env.PROXY_SECRET)
    return events ? internal('notify', events) : denied()
  }
  if (request.headers.get('Origin') !== url.origin) return denied()
  const auth = await request.json().catch(() => null)
  if (auth?.room !== env.EXCHANGE_ROOM_ID || typeof auth.key !== 'string' || !token.test(auth.key))
    return denied()
  return internal('exchange', { key: auth.key, resource })
}

export async function notify(storage, events) {
  return storage.transaction(async (tx) => {
    if (!(await tx.get('room'))) return denied()
    const prior = (await tx.get('exchange-events')) ?? []
    const unique = new Map([...prior, ...events].map((e) => [e.id, e]))
    await tx.put('exchange-events', [...unique.values()].sort((a, b) => b.at - a.at).slice(0, 150))
    return response({ accepted: events.length })
  })
}

export async function readExchange(storage, env, member, resource, send = fetch) {
  const allowed = env.EXCHANGE_DEVICE_IDS.split(',').map((v) => v.trim())
  const paired = async () => (await storage.get('room'))?.members.includes(member)
  if (!resources.has(resource) || !allowed.includes(member) || !(await paired())) return denied()
  const time = String(Math.floor(Date.now() / 1000))
  const nonce = crypto.randomUUID().replaceAll('-', '')
  const path = '/v1/' + resource + '?symbol=BTCUSDT'
  try {
    const bytes = await crypto.subtle.sign(
      'HMAC',
      await hmac(env.PROXY_SECRET),
      message(time, nonce, 'GET', path),
    )
    const signature = Array.from(new Uint8Array(bytes), (x) =>
      x.toString(16).padStart(2, '0'),
    ).join('')
    const res = await send(origin(env.EXCHANGE_API_ORIGIN) + path, {
      method: 'GET',
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
      headers: { 'X-Chart-Time': time, 'X-Chart-Nonce': nonce, 'X-Chart-Signature': signature },
    })
    if (!res.ok || !res.headers.get('Content-Type')?.includes('application/json')) throw Error()
    const data = await res.json()
    if (data?.symbol !== 'BTCUSDT' || data.exchange !== 'gate') throw Error()
    if (
      resource !== 'health' &&
      (!data.fresh ||
        !Number.isSafeInteger(data.syncedAt) ||
        Math.abs(Date.now() - data.syncedAt) > 45000)
    )
      throw Error()
    const payload = {
      exchange: 'gate',
      symbol: 'BTCUSDT',
      syncedAt: data.syncedAt,
      streaming: data.streaming,
      eventsPending: data.eventsPending,
      fresh: data.fresh,
    }
    if (resource === 'snapshot') {
      if (
        !data.account ||
        !Array.isArray(data.orders) ||
        !Array.isArray(data.history) ||
        !Array.isArray(data.fills) ||
        !Number.isFinite(data.account.equity) ||
        !Object.hasOwn(data, 'position')
      )
        throw Error()
      for (const k of ['account', 'position', 'orders', 'fills', 'history']) payload[k] = data[k]
      payload.events = ((await storage.get('exchange-events')) ?? []).slice(0, 30)
    } else if (resource !== 'health') payload[resource] = data[resource]
    if (!(await paired())) return denied()
    return response(payload)
  } catch {
    return response({ error: 'unavailable' }, 503)
  }
}
