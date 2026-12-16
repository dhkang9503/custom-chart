import { onRequest } from '../functions/api/workspace.js'
import { pointCount } from '../src/model.ts'

const token = /^[a-f0-9]{32}$/
const maxSize = 100 * 1024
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

// Only data needed for rendering belongs in the shared document.
export function validDrawings(list) {
  if (!Array.isArray(list) || list.length > 500) return false
  const ids = new Set()
  for (const d of list) {
    if (
      !d ||
      typeof d.id !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,80}$/.test(d.id) ||
      ids.has(d.id) ||
      (d.side !== 0 && d.side !== 1) ||
      typeof d.tool !== 'string' ||
      !Object.hasOwn(pointCount, d.tool) ||
      !Array.isArray(d.points) ||
      d.points.length !== pointCount[d.tool] ||
      !d.points.every(
        (p) =>
          p &&
          Number.isFinite(p.p) &&
          Math.abs(p.p) < 1e9 &&
          Number.isFinite(p.t) &&
          Math.abs(p.t) < 1e14 &&
          Object.keys(p).every(
            (k) => ['p', 't'].includes(k) || (k === 'snapped' && typeof p[k] === 'boolean'),
          ),
      ) ||
      !Object.keys(d).every(
        (k) =>
          ['id', 'side', 'tool', 'points'].includes(k) ||
          (['flip', 'projected', 'ray', 'extendRight'].includes(k) && typeof d[k] === 'boolean'),
      )
    )
      return false
    ids.add(d.id)
  }
  return true
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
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

// One private room, two independent browser keys. The invite is neither key.
// Transactions serialize simultaneous joins and compare-and-swap drawing updates.
export class DrawingRoom {
  constructor(ctx) {
    this.storage = ctx.storage
  }
  async fetch(request) {
    const { action, key, ticket, revision, drawings } = await request.json()
    const member = await digest(key)
    const invite = typeof ticket === 'string' && token.test(ticket) ? await digest(ticket) : null
    if (action === 'save' && !validDrawings(drawings)) return reply({ error: 'invalid' }, 400)
    return this.storage.transaction(async (tx) => {
      let r = await tx.get('room')
      const now = Date.now()
      if (!r) {
        if (action !== 'create') return denied()
        r = { members: [member], revision: 1, drawings: [] }
        await tx.put('room', r)
      }
      const snapshot = (status = 200) =>
        reply(
          {
            revision: r.revision,
            count: r.members.length,
            ...(revision === r.revision && action === 'read' ? {} : { drawings: r.drawings }),
          },
          status,
        )
      if (action === 'join' && !r.members.includes(member)) {
        if (!invite || r.members.length !== 1 || r.invite !== invite || !(now < r.deadline))
          return denied()
        r.members.push(member)
        delete r.invite
        delete r.deadline
        await tx.put('room', r)
        return snapshot()
      }
      if (!r.members.includes(member)) return denied()
      switch (action) {
        case 'read':
        case 'join':
        case 'create':
          return snapshot()
        case 'invite':
          if (r.members.length !== 1 || !invite || invite === member) return denied()
          r.invite = invite
          r.deadline = now + 86400000
          break
        case 'unlink':
          r.members = [member]
          delete r.invite
          delete r.deadline
          break
        case 'save':
          if (revision !== r.revision) return snapshot(409)
          r.revision++
          r.drawings = drawings
          break
        default:
          return reply({ error: 'action' }, 400)
      }
      await tx.put('room', r)
      return snapshot()
    })
  }
}
