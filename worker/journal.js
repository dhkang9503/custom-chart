import { isItem, isPaperTrade } from '../src/journal.ts'
import { validGateStart } from '../src/journalRange.ts'
import { validDrawings } from './validation.js'

const valid = (drawings) => validDrawings(drawings) && drawings.every((d) => d.side === 1)
const fits = (value) => new TextEncoder().encode(JSON.stringify(value)).length <= 100 * 1024

// Separate storage, revision and patch format from the original drawing document.
// This routine is called only inside the authenticated room transaction.
export async function journal(tx, args, reply) {
  const revision = (await tx.get('journalRevision')) ?? 0
  // Keep this setting independent of imports and writes from older tabs.
  if (args.action === 'journalSetStart' && args.revision === revision) {
    const { gateStart } = args
    if (gateStart === null) await tx.delete('journalGateStart')
    else {
      if (!validGateStart(gateStart)) return reply({ error: 'start' }, 400)
      const item = await tx.get('journal/' + gateStart.id)
      if (!item?.closed || item.paper) return reply({ error: 'start' }, 400)
      await tx.put('journalGateStart', gateStart)
    }
    await tx.put('journalRevision', revision + 1)
    return reply({ revision: revision + 1, gateStart })
  }
  const deleting = args.action === 'journalDeletePaper'
  if (args.action === 'journalRead' || args.revision !== revision || deleting) {
    if (!deleting && args.revision === revision) return reply({ revision })
    const items = Array.from((await tx.list({ prefix: 'journal/' })).values())
    if (deleting && args.revision === revision) {
      const item = items.find(i => i.id === args.id)
      if (!item || !isPaperTrade(item) || items.some(i => i.planId === item.id))
        return reply({ error: 'paper' }, 400)
      await tx.delete('journal/' + item.id)
      await tx.put('journalRevision', revision + 1)
      return reply({ revision: revision + 1, removed: item.id })
    }
    const drawings = (await tx.get('journalDrawings')) ?? []
    const gateStart = await tx.get('journalGateStart')
    return reply({ revision, drawings, items, gateStart }, args.action === 'journalRead' ? 200 : 409)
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
  if (drawings !== undefined) await tx.put('journalDrawings', drawings)
  for (const item of changes) await tx.put('journal/' + item.id, item)
  await tx.put('journalRevision', revision + 1)
  return reply({ revision: revision + 1 })
}
