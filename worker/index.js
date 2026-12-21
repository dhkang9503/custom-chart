import { marketReader, runPaper } from './paper.js'
import { journal } from './journal.js'
import { exchange, notify, readExchange } from './exchange.js'
import { ROOM_CAPACITY } from '../src/roomLimits.ts'
import { onRequest } from '../functions/api/workspace.js'
import { validDrawings } from './validation.js'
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
  async alarm() { await runPaper(this.storage, marketReader(this.env)) }

  async fetch(request) {
    const path = new URL(request.url).pathname
    if (path === '/notify') return notify(this.storage, await request.json())
    if (path === '/exchange') {
      const { key, resource, ticket } = await request.json()
      return readExchange(this.storage, this.env, await digest(key), resource, ticket)
    }
    const args = await request.json()
    const {
      action,
      key,
      ticket,
      revision,
      drawings,
      plans,
      expectedCount,
    } = args
    const member = await digest(key)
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
            revision: r.revision,
            count: r.members.length,
            ...(revision === r.revision && action === 'read'
              ? {}
              : { drawings: r.drawings, plans: r.plans?.filter(p => p.kind === 'macro') }),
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
      switch (action) {
        case 'journalRead':
        case 'journalSave':
        case 'journalDeletePaper':
          return journal(tx, args, reply, !!this.env?.EXCHANGE_ROOM_ID && args.room === this.env.EXCHANGE_ROOM_ID)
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
          // An older tab cannot confirm removing members it hasn't seen.
          if (r.members.length !== (expectedCount ?? 2)) return snapshot(409)
          r.members = [member]
          delete r.invite
          delete r.deadline
          break
        case 'save':
          if (revision !== r.revision) return snapshot(409)
          r.revision++
          r.drawings = drawings
          // Older tabs saving only drawings must leave all plans intact.
          if (plans !== undefined) r.plans = plans
          break
        default:
          return reply({ error: 'action' }, 400)
      }
      await tx.put('room', r)
      return snapshot()
    })
  }
}
