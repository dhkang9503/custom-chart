import { activeTrade, nextCheck, syncRecords } from '../src/watch.ts'
import { validPlans } from '../src/scenario.ts'
import { actions, orderPlan } from '../src/exchange.ts'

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
  const command = ['preview', 'execute', 'manage'].includes(resource)
  if (!hook && !command && !resources.has(resource)) return response({ error: 'unknown' }, 404)
  const size = Number(request.headers.get('Content-Length'))
  if (!size || size > (hook ? 16384 : command ? 4096 : 512)) return response({ error: 'size' }, 413)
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
  return internal('exchange', {
    key: auth.key,
    resource,
    command: command ? auth.command : undefined,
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
    const signature = Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, '0')).join(
      '',
    )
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
      payload.canTrade = data.enabled === true && trader(env, member)
      if (data.trading) payload.trading = data.trading
      payload.events = ((await storage.get('exchange-events')) ?? []).slice(0, 30)
    } else if (resource !== 'health') payload[resource] = data[resource]
    if (!(await paired())) return denied()
    return response(payload)
  } catch {
    return response({ error: 'unavailable' }, 503)
  }
}

const trader = (env, member) =>
  env.TRADE_SECRET?.length >= 32 &&
  env.TRADE_SECRET !== env.PROXY_SECRET &&
  (env.TRADE_DEVICE_IDS ?? '').split(',').some((v) => v.trim() === member)

async function signed(env, method, path, body, send) {
  const time = String(Math.floor(Date.now() / 1000))
  const nonce = crypto.randomUUID().replaceAll('-', '')
  const bytes = await crypto.subtle.sign(
    'HMAC',
    await hmac(method === 'POST' ? env.TRADE_SECRET : env.PROXY_SECRET),
    message(time, nonce, method, path, body),
  )
  const signature = Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, '0')).join('')
  const res = await send(origin(env.EXCHANGE_API_ORIGIN) + path, {
    method,
    body: body || undefined,
    redirect: 'manual',
    cache: 'no-store',
    signal: AbortSignal.timeout(25000),
    headers: {
      'Content-Type': 'application/json',
      'X-Chart-Time': time,
      'X-Chart-Nonce': nonce,
      'X-Chart-Signature': signature,
    },
  })
  if (!res.headers.get('Content-Type')?.includes('application/json')) throw Error()
  return res
}

export function unchanged(a, b) {
  return a && b && JSON.stringify(orderPlan(a)) === JSON.stringify(orderPlan(b))
}

export async function tradeCommand(storage, env, member, resource, input, send = fetch) {
  if (
    !trader(env, member) ||
    !env.EXCHANGE_DEVICE_IDS.split(',')
      .map((x) => x.trim())
      .includes(member) ||
    !['preview', 'execute', 'manage'].includes(resource) ||
    !input ||
    typeof input !== 'object'
  )
    return denied()
  const args = await storage.transaction(async (tx) => {
    const room = await tx.get('room')
    if (!room?.members.includes(member)) return
    const t = activeTrade(room.plans ?? [])
    if (!t) return
    const { ticket } = input
    if (resource !== 'preview' && (typeof ticket !== 'string' || !token.test(ticket))) return
    if (resource === 'manage') {
      if (room.execution?.ticket !== ticket) return
      const { action, revision, id, percent, tp, sl } = input
      if (
        action === 'protect' &&
        (!Number.isFinite(tp) ||
          !Number.isFinite(sl) ||
          !validPlans(room.plans.map((p) => (p.id === t.id ? { ...p, tp, sl } : p))))
      )
        return
      return { member, ticket, action, revision, id, percent, tp, sl }
    }
    if (room.execution || t.stage !== '대기' || !unchanged(t, input.plan)) return
    const plan = orderPlan(t)
    if (resource === 'preview') {
      const { count, leverage, shape } = input.settings ?? {}
      return { member, plan, settings: { count, leverage, shape } }
    }
    const preview = await tx.get('gate-preview-' + member)
    if (
      !preview ||
      preview.ticket !== ticket ||
      preview.expires <= Date.now() ||
      !unchanged(t, preview.plan)
    )
      return
    await tx.delete('gate-preview-' + member)
    // Reserve the plan before EC2 can send the first order. If the response
    // is lost the alarm reconciles by ticket, never by resending the command.
    room.execution = { ticket, id: t.id, at: Date.now() }
    room.records = syncRecords(room.plans, room.plans, room.records ?? [], Date.now())
    const record = room.records.find((r) => r.id === t.id)
    record.executing = true
    delete record.failure
    room.revision++
    await tx.put('room', room)
    await tx.setAlarm(Date.now() + 1500)
    return { member, plan, ticket }
  })
  if (!args) return response({ error: 'stale' }, 409)
  try {
    const result = await signed(env, 'POST', '/v1/' + resource, JSON.stringify(args), send)
    const data = await result.json()
    if (!(await storage.get('room'))?.members.includes(member)) return denied()
    if (!result.ok) return response({ error: data.error ?? 'uncertain' }, result.status)
    if (resource === 'preview') {
      if (
        !token.test(data.ticket) ||
        !Number.isSafeInteger(data.expires) ||
        !data.quote?.orders?.length
      )
        throw Error()
      await storage.put('gate-preview-' + member, {
        ticket: data.ticket,
        expires: data.expires,
        plan: args.plan,
      })
      return response({ ticket: data.ticket, expires: data.expires, quote: data.quote })
    }
    if (!data.accepted) throw Error()
    return response({ accepted: true, warning: data.warning, failed: data.failed })
  } catch {
    return response({ error: resource === 'preview' ? 'unavailable' : 'uncertain' }, 503)
  }
}

// Mirror only the stage and chart levels. No balance, PnL, IDs or quantity is
// copied to the shared document. EC2 handles cancellation even with no viewers.
export async function syncExecution(storage, env, lock, send = fetch) {
  let data
  try {
    const res = await signed(env, 'GET', '/v1/lifecycle?ticket=' + lock.ticket, '', send)
    if (res.ok) data = await res.json()
  } catch {
    /* retain the lock on connectivity errors */
  }
  return storage.transaction(async (tx) => {
    const room = await tx.get('room')
    if (room?.execution?.ticket !== lock.ticket) return
    const now = Date.now()
    const t = activeTrade(room.plans)
    const r = room.records.find((v) => v.id === lock.id)
    const unused = data?.state === 'unused' && now > Math.max(data.expires ?? 0, lock.at + 60000)
    if (
      !t ||
      t.id !== lock.id ||
      !r ||
      (!unused && (!['active', 'done'].includes(data?.state) || data.planId !== lock.id))
    ) {
      await tx.setAlarm(now + 5000)
      return
    }
    const prev = JSON.stringify(t)
    if (!unused) {
      const changed = { ...t, stage: data.stage, tp: data.tp, sl: data.sl }
      if (!validPlans(room.plans.map((p) => (p.id === t.id ? changed : p)))) {
        await tx.setAlarm(now + 5000)
        return
      }
      Object.assign(t, changed)
    }
    if (unused || data.state === 'done') {
      delete room.execution
      delete r.executing
      if (t.stage === '대기') {
        if (!unused) {
          r.cursor = now
          for (const k of ['touched', 'until', 'nextId', 'failure']) delete r[k]
        }
        await tx.setAlarm(nextCheck(r, now))
      } else {
        r.ended = data.ended
        r.cause = t.stage === '폐기' ? '폐기선 도달' : 'Gate 종료'
        if (data.exit != null) r.exit = data.exit
        await tx.deleteAlarm()
      }
    } else await tx.setAlarm(now + 5000)
    if (prev !== JSON.stringify(t) || !room.execution) {
      t.updated = now
      room.revision++
      await tx.put('room', room)
    }
  })
}
