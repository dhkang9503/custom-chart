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
// Only the Worker VPC binding can reach this loopback service on the EC2 host.
const apiOrigin = 'http://127.0.0.1:8789'
const hasVpcBinding = (env) => typeof env.CHART_API?.fetch === 'function'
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
  if (!hasVpcBinding(env)) return response({ error: 'unavailable' }, 503)
  if (!token.test(env.EXCHANGE_ROOM_ID ?? '') || !(env.PROXY_SECRET?.length >= 32))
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
  return internal('exchange', {
    key: auth.key,
    resource,
  })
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

// Only fixed categories may cross the room boundary. VPC exceptions and
// upstream responses can contain private host names, headers and account data.
const vpcErrors = new Set([
  'connection_refused', 'connection_terminated', 'connection_timeout',
  'connection_limit_reached', 'connection_read_timeout', 'connection_write_timeout',
  'destination_unavailable', 'destination_not_found', 'destination_ip_prohibited',
  'destination_ip_unroutable', 'proxy_loop_detected', 'dns_error', 'dns_timeout',
  'tls_protocol_error', 'tls_certificate_error', 'http_request_error',
  'http_request_denied', 'http_protocol_error', 'http_response_incomplete',
  'rate_limited', 'proxy_internal_error',
])
class ApiFailure extends Error {}
function proxyFailure(error) {
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return 'timeout'
  const code = /\bProxyError:\s*([a-z_]+)\b/i.exec(error?.message ?? '')?.[1]
  if (vpcErrors.has(code)) return code
  if (vpcErrors.has(error?.code)) return error.code
  return 'vpc_error'
}

export async function readExchange(storage, env, member, resource) {
  const paired = async () => (await storage.get('room'))?.members.includes(member)
  if (!resources.has(resource) || !(await paired())) return denied()
  const path = '/v1/' + resource + '?symbol=BTCUSDT'
  try {
    const res = await signed(env, path)
    if (res.status === 401 || res.status === 403) throw new ApiFailure('api_denied')
    if (!res.ok && res.status !== 503) throw new ApiFailure('api_http_' + res.status)
    const data = await res.json().catch(() => null)
    if (res.status === 503 && data?.error === 'stale') throw new ApiFailure('stale')
    if (!res.ok) throw new ApiFailure('api_http_' + res.status)
    if (data?.symbol !== 'BTCUSDT' || data.exchange !== 'gate') throw new ApiFailure('invalid_data')
    if (
      resource !== 'health' &&
      (!data.fresh ||
        !Number.isSafeInteger(data.syncedAt) ||
        Math.abs(Date.now() - data.syncedAt) > 45000)
    )
      throw new ApiFailure('stale')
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
        throw new ApiFailure('invalid_data')
      for (const k of ['account', 'position', 'orders', 'fills', 'history']) payload[k] = data[k]
      payload.readOnly = data.readOnly === true
      payload.events = ((await storage.get('exchange-events')) ?? []).slice(0, 30)
    } else if (resource !== 'health') payload[resource] = data[resource]
    if (!(await paired())) return denied()
    return response(payload)
  } catch (error) {
    if (!(await paired())) return denied()
    const reason = error instanceof ApiFailure ? error.message : 'worker_error'
    return response({ error: 'unavailable', reason }, 503)
  }
}

async function signed(env, path) {
  const time = String(Math.floor(Date.now() / 1000))
  const nonce = crypto.randomUUID().replaceAll('-', '')
  const bytes = await crypto.subtle.sign(
    'HMAC',
    await hmac(env.PROXY_SECRET),
    message(time, nonce, 'GET', path),
  )
  const signature = Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, '0')).join('')
  if (!hasVpcBinding(env)) throw new ApiFailure('vpc_binding')
  let res
  try {
    res = await env.CHART_API.fetch(apiOrigin + path, {
      method: 'GET',
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
      headers: {
        'Content-Type': 'application/json',
        'X-Chart-Time': time,
        'X-Chart-Nonce': nonce,
        'X-Chart-Signature': signature,
      },
    })
  } catch (error) {
    throw new ApiFailure(proxyFailure(error))
  }
  if (
    (res.status >= 300 && res.status < 400) ||
    !res.headers.get('Content-Type')?.includes('application/json')
  )
    throw new ApiFailure(res.ok ? 'invalid_data' : 'api_http_' + res.status)
  return res
}
