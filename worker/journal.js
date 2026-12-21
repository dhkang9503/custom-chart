import { isItem, isPaperTrade } from '../src/journal.ts'
import { paperQueue, updateQueue } from './paper.js'
import { validDrawings } from './validation.js'

const valid = (drawings) => validDrawings(drawings) && drawings.every((d) => d.side === 1)
const fits = (value) => new TextEncoder().encode(JSON.stringify(value)).length <= 100 * 1024

// Separate storage, revision and patch format from the original drawing document.
// This routine is called only inside the authenticated room transaction.
export async function journal(tx, args, reply, automatic = false) {
  const jobs = automatic ? await paperQueue(tx) : undefined
  const paperStatus = jobs?.map(({id,checkedAt,price,failed})=>({id,checkedAt,price,failed}))
  const revision = (await tx.get('journalRevision')) ?? 0
  const deleting = args.action === 'journalDeletePaper'
  if (args.action === 'journalRead' || args.revision !== revision || deleting) {
    if (!deleting && args.revision === revision) return reply({ revision, paperStatus })
    const items = Array.from((await tx.list({ prefix: 'journal/' })).values())
    if (deleting && args.revision === revision) {
      const item = items.find(i => i.id === args.id)
      if (!item || !isPaperTrade(item) || items.some(i => i.planId === item.id))
        return reply({ error: 'paper' }, 400)
      await tx.delete('journal/' + item.id)
      if (jobs) await updateQueue(tx, jobs, [], item.id)
      await tx.put('journalRevision', revision + 1)
      return reply({ revision: revision + 1, removed: item.id })
    }
    const drawings = (await tx.get('journalDrawings')) ?? []
    return reply({ revision, drawings, items, paperStatus }, args.action === 'journalRead' ? 200 : 409)
  }
  const { drawings, changes } = args
  if (
    (drawings !== undefined && (!valid(drawings) || !fits(drawings))) ||
    !Array.isArray(changes) ||
    changes.length > 100 ||
    !changes.every((i) => isItem(i) && fits(i) && (i.snapshot === undefined || valid(i.snapshot))) ||
    new Set(changes.map((i) => i.id)).size !== changes.length
  )
    return reply({ error: 'journal' }, 400)
  let normalized = false
  if (jobs) {
    for (const item of changes) {
      const old = await tx.get('journal/'+item.id)
      if (old?.paperSince) {
        if (item.paperSince !== old.paperSince || item.openedAt !== old.openedAt ||
            item.paperExit !== old.paperExit || JSON.stringify(old.plan) !== JSON.stringify(item.plan) ||
            (old.closed && JSON.stringify(old.closed) !== JSON.stringify(item.closed)) ||
            (item.closed && !old.openedAt)) return reply({error:'paper'},400)
      } else if (isPaperTrade(item) && !item.closed) {
        if (!item.paperSince) {
          item.paperSince = item.openedAt || Date.now()
          delete item.openedAt
          normalized = true
        } else if (item.openedAt) return reply({error:'paper'},400)
      }
    }
    await updateQueue(tx, jobs, changes)
  }
  if (drawings !== undefined) await tx.put('journalDrawings', drawings)
  for (const item of changes) await tx.put('journal/' + item.id, item)
  await tx.put('journalRevision', revision + 1)
  if (normalized) return journal(tx,{action:'journalRead'},reply,automatic)
  return reply({ revision: revision + 1 })
}
