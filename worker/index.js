import { exchange, notify, readExchange, setPreference, tradeCommand, syncExecution, unchanged } from './exchange.js'
import { ROOM_CAPACITY } from '../src/roomLimits.ts'
import { onRequest } from '../functions/api/workspace.js'
import { validDrawings } from './validation.js'
import {
  activeTrade,
  applyResult,
  checkTrade,
  probeMarket,
  replayPages,
  nextCheck,
  syncRecords,
} from '../src/watch.ts'
import { validPlans } from '../src/scenario.ts'

const token = /^[a-f0-9]{32}$/
const maxSize = 208 * 1024
const reply = (body, status = 200) =>
  Response.json(body, {
    status,
    headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' },
  })
const denied = () => reply({ error: 'denied' }, 403)

async function digest(value) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, '0')).join('')
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.pathname.startsWith('/api/exchange/')) return exchange(request, env)
    if (url.pathname === '/api/workspace') return onRequest({ request, env })
    if (url.pathname !== '/api/drawing-room') return env.ASSETS.fetch(request)
    if (
      request.method !== 'POST' ||
      request.headers.get('Origin') !== url.origin ||
      request.headers.get('Content-Type')?.split(';')[0] !== 'application/json'
    )
      return denied()
    const size = Number(request.headers.get('Content-Length'))
    if (!size || size > maxSize) return reply({ error: 'size' }, 413)
    const args = await request.json().catch(() => null)
    if (
      !args ||
      !token.test(String(args.room)) ||
      typeof args.room !== 'string' ||
      typeof args.key !== 'string' ||
      !token.test(args.key)
    )
      return denied()
    const id = env.ROOMS.idFromName(args.room)
    return env.ROOMS.get(id).fetch('https://room.local/', {
      method: 'POST',
      body: JSON.stringify(args),
    })
  },
}

// One private room with independent browser keys and a single-use invite.
// Transactions serialize simultaneous joins and compare-and-swap drawing updates.
export class DrawingRoom {
  constructor(ctx, env) {
    this.env = env
    this.storage = ctx.storage
  }
  async alarm() {
    const snapshot = await this.storage.get('room')
    if (snapshot?.execution) return syncExecution(this.storage, this.env, snapshot.execution)
    const trade = activeTrade(snapshot?.plans ?? [])
    if (!trade) return
    const prior = snapshot.records?.find((r) => r.id === trade.id)
    if (!prior) return
    const result = await checkTrade(trade, prior, Date.now())
    // Never let a late market response revive a closed trade or roll back
    // drawings from any client. Re-read inside the write transaction.
    await this.storage.transaction(async (tx) => {
      const room = await tx.get('room')
      if (room?.execution) return
      const current = activeTrade(room?.plans ?? [])
      if (!current) return
      const record = room.records?.find((r) => r.id === current.id)
      if (!record) return
      if (
        JSON.stringify(current) !== JSON.stringify(trade) ||
        JSON.stringify(record) !== JSON.stringify(prior)
      ) {
        await tx.setAlarm(nextCheck(record, Date.now()))
        return
      }
      room.records = room.records.map((r) => (r.id === result.id ? result : r))
      const plans = applyResult(room.plans, result)
      if (plans !== room.plans) {
        room.plans = plans
        room.revision++
      } else await tx.setAlarm(nextCheck(result, Date.now()))
      await tx.put('room', room)
    })
  }

  async fetch(request) {
    const path = new URL(request.url).pathname
    if (path === '/notify') return notify(this.storage, await request.json())
    if (path === '/exchange') {
      const { key, resource, command } = await request.json()
      if (resource === 'display' || resource === 'risk')
        return setPreference(this.storage, await digest(key), resource, command)
      if (command !== undefined)
        return tradeCommand(this.storage, this.env, await digest(key), resource, command)
      return readExchange(this.storage, this.env, await digest(key), resource)
    }
    const {
      action,
      key,
      ticket,
      revision,
      drawings,
      plans,
      checkMarket,
      monitor,
      backfill,
      expectedCount,
    } = await request.json()
    const member = await digest(key)
    if (action === 'probe' || (action === 'read' && checkMarket === true)) {
      const room = await this.storage.get('room')
      if (!room?.members.includes(member)) return denied()
      return reply({ monitor: 1, ...(await probeMarket(Date.now())) })
    }
    // Older clients submit their own ticket. New clients request one without
    // having to generate a second credential in the browser.
    const issue = action === 'invite' && ticket === undefined
    const candidate = issue ? crypto.randomUUID().replaceAll('-', '') : ticket
    const invite =
      typeof candidate === 'string' && token.test(candidate) ? await digest(candidate) : null
    const notMember = () => issue ? reply({ error: 'not_member' }, 403) : denied()
    if (action === 'save') {
      if (!validDrawings(drawings)) return reply({ error: 'drawings' }, 400)
      if (plans !== undefined && !validPlans(plans)) return reply({ error: 'plans' }, 400)
      if (new TextEncoder().encode(JSON.stringify(drawings)).length > 100 * 1024)
        return reply({ error: 'size' }, 413)
    }
    return this.storage.transaction(async (tx) => {
      let r = await tx.get('room')
      const now = Date.now()
      if (!r) {
        if (action !== 'create') return notMember()
        r = { members: [member], revision: 1, drawings: [] }
        await tx.put('room', r)
      }
      const snapshot = (status = 200) =>
        reply(
          {
            ...(monitor === 1 ? { monitor: 1, watchTime: now } : {}),
            revision: r.revision,
            count: r.members.length,
            ...(r.records?.length
              ? {
                  records:
                    revision === r.revision && action === 'read'
                      ? r.records.filter((v) => !v.ended)
                      : r.records,
                }
              : {}),
            ...(revision === r.revision && action === 'read'
              ? {}
              : { drawings: r.drawings, plans: r.plans }),
          },
          status,
        )
      if (action === 'join' && !r.members.includes(member)) {
        if (
          !invite ||
          r.members.length >= ROOM_CAPACITY ||
          r.invite !== invite ||
          !(now < r.deadline)
        )
          return denied()
        r.members.push(member)
        delete r.invite
        delete r.deadline
        await tx.put('room', r)
        return snapshot()
      }
      if (!r.members.includes(member)) return notMember()
      // Adopt already-saved plans when upgrading an existing pair.
      if (!r.records && r.plans?.some((p) => p.kind === 'trade') && validPlans(r.plans)) {
        r.records = syncRecords(r.plans, r.plans, [], now)
        if (activeTrade(r.plans)) await tx.setAlarm(now + 1000)
        await tx.put('room', r)
      }
      switch (action) {
        case 'backfill': {
          if (r.execution) return snapshot()
          if (revision !== r.revision) return snapshot(409)
          const t = activeTrade(r.plans ?? [])
          const prior = t && r.records?.find((v) => v.id === t.id)
          if (!prior?.failure) return snapshot()
          const next = await replayPages(t, prior, now, backfill)
          if (!next) return snapshot()
          r.records = r.records.map((v) => (v.id === t.id ? next : v))
          const updated = applyResult(r.plans, next)
          if (updated !== r.plans) {
            r.revision++
            r.plans = updated
            await tx.deleteAlarm()
          } else {
            // Continue on the next connected read until the normal source
            // recovers. Do not turn a denial into frequent requests.
            next.failure = prior.failure
            if (!(await tx.getAlarm())) await tx.setAlarm(nextCheck(next, now))
          }
          break
        }
        case 'read':
        case 'join':
        case 'create':
          return snapshot()
        case 'invite':
          if (r.members.length >= ROOM_CAPACITY)
            return issue ? reply({ error: 'room_full' }, 409) : denied()
          if (!invite || r.members.includes(invite)) return denied()
          r.invite = invite
          r.deadline = now + 86400000
          if (issue) {
            // Keep the plaintext ticket out of storage and all room snapshots.
            await tx.put('room', r)
            return reply({ ticket: candidate })
          }
          break
        case 'expireInvite':
          delete r.invite
          delete r.deadline
          break
        case 'unlink':
          if (r.execution) return snapshot(409)
          // An older tab cannot confirm removing members it hasn't seen.
          if (r.members.length !== (expectedCount ?? 2)) return snapshot(409)
          r.members = [member]
          delete r.invite
          delete r.deadline
          break
        case 'save':
          if (revision !== r.revision) return snapshot(409)
          if (r.execution && plans && !unchanged(activeTrade(r.plans), activeTrade(plans)))
            return snapshot(409)
          r.revision++
          r.drawings = drawings
          // Older tabs saving only drawings must leave all plans intact.
          if (plans !== undefined) {
            const prev = activeTrade(r.plans ?? [])
            const trade = activeTrade(plans)
            r.records = syncRecords(r.plans ?? [], plans, r.records ?? [], now)
            if (trade) {
              const record = r.records.find((v) => v.id === trade.id)
              if (!prev || JSON.stringify(trade) !== JSON.stringify(prev) || !(await tx.getAlarm())) {
                await tx.setAlarm(nextCheck(record, now))
              }
            } else if (prev) await tx.deleteAlarm()
            r.plans = plans
          }
          break
        default:
          return reply({ error: 'action' }, 400)
      }
      await tx.put('room', r)
      return snapshot()
    })
  }
}
