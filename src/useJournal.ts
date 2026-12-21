import { useEffect, useMemo, useRef, useState } from 'react'
import { getMember, postRoom, reconcile } from './room.ts'
import { defaults, shared, validate, type Workspace } from './workspace.ts'
import { journalRange, setJournalStart, type GateStart } from './journalRange.ts'
import { periods } from './model.ts'
import {
  emptyBook,
  importGate,
  isItem,
  isPaperTrade,
  journalView,
  pendingNotes,
  paperProgress,
  same,
  type Book,
  type JournalItem,
} from './journal.ts'
import type { ExchangeSnapshot, History } from './exchange.ts'

const member = shared ? getMember() : undefined
const key = 'journal.v1.' + (member?.room ?? 'personal')
type Saved = Book & { revision: number }

function initial() {
  let doc = defaults(),
    book = emptyBook
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? '{}')
    if (validate(stored.doc)) doc = stored.doc
    else doc.period = '15m'
    if (!shared && Array.isArray(stored.items))
      book = { drawings: doc.drawings, items: stored.items.filter(isItem) }
  } catch {
    /* An unavailable device store is reported on save. */
  }
  doc.mode = 'free'
  doc.views[1] = journalView(periods[doc.period], Date.now(), window.innerWidth)
  return { doc, book }
}

function batch(base: Saved, next: Book) {
  const known = new Map(base.items.map((i) => [i.id, i]))
  const changes: JournalItem[] = []
  let bytes = 0
  // A large first history import may require several small requests.
  for (const item of next.items) {
    if (same(known.get(item.id), item)) continue
    const size = new TextEncoder().encode(JSON.stringify(item)).length
    if (changes.length && (bytes + size > 95000 || changes.length >= 80)) break
    changes.push(item)
    bytes += size
  }
  const drawings = same(next.drawings, base.drawings) ? undefined : next.drawings
  return { revision: base.revision, drawings, changes }
}

export function useJournal(active: boolean, exchange?: ExchangeSnapshot) {
  const [start] = useState(initial)
  const [book, display] = useState(start.book)
  const range = useMemo(() => journalRange(book.items), [book.items])
  const [view, setView] = useState(start.doc)
  const [status, setStatus] = useState(shared ? '공유 연결 중' : '기기 저장')
  const [epoch, setEpoch] = useState(0)
  const [paperStatus, setPaperStatus] = useState<{id:string; checkedAt?:number; price?:number; failed?:boolean}[]>()
  const [ready, setReady] = useState(!shared)
  const [conflict, setConflict] = useState(false)
  const latest = useRef(book)
  const base = useRef<Saved>({ ...emptyBook, revision: -1 })
  const blocked = useRef<Saved | undefined>(undefined)
  const busy = useRef(false)
  const [refresh, reapply] = useState(0)
  const [extra, setExtra] = useState<History[]>([])
  const [olderFills, setOlderFills] = useState<ExchangeSnapshot['fills']>([])
  const [importIssue, setImportIssue] = useState(false)
  const loaded = useRef(false)
  const doc = { ...view, drawings: book.drawings }
  function put(next: Book) {
    if (latest.current === next) return
    latest.current = next
    display(next)
    if (shared && !blocked.current) setStatus('공유 저장 대기')
  }
  function setDoc(next: (old: Workspace) => Workspace) {
    const updated = next({ ...view, drawings: latest.current.drawings })
    if (latest.current.drawings !== updated.drawings) put({ ...latest.current, drawings: updated.drawings })
    setView(updated)
  }
  function save(item: JournalItem) {
    const current = latest.current
    const i = current.items.findIndex((v) => v.id === item.id)
    put({ ...current, items: i < 0 ? [item, ...current.items] : current.items.with(i, item) })
  }
  async function setGateStart(start?: GateStart) {
    const current = latest.current
    const items = setJournalStart(current.items, start)
    if (!items) return '기준 거래를 다시 확인해 주세요.'
    if (!shared) {
      put({ ...current, items })
      return
    }
    const saved = base.current
    const changes = items.filter((item, index) => item !== current.items[index])
    if (!changes.length) return
    if (!member || !ready || blocked.current || busy.current ||
        changes.some(i => !same(current.items.find(c => c.id === i.id), saved.items.find(s => s.id === i.id))))
      return '공유 저장이 끝나면 다시 시도해 주세요.'
    busy.current = true
    try {
      const response = await postRoom(member, 'journalSave', { revision: saved.revision, changes })
      const result = await response.json()
      if (response.status === 409) {
        accept(result)
        return '다른 기기에서 일지가 바뀌었어요. 시작 거래를 다시 확인해 주세요.'
      }
      if (!response.ok || result.revision !== saved.revision + 1) throw Error()
      const updated = saved.items.map(i => changes.find(c => c.id === i.id) ?? i)
      accept({ ...saved, revision: result.revision, items: updated })
    } catch {
      return '집계 시작을 저장하지 못했어요. 공유 상태를 확인해 주세요.'
    } finally {
      busy.current = false
    }
  }
  async function removePaper(item: JournalItem) {
    const current = latest.current
    if (!isPaperTrade(item) || !same(current.items.find(i => i.id === item.id), item))
      return '기록이 바뀌었어요. 닫고 다시 확인해 주세요.'
    if (current.items.some(i => i.planId === item.id)) return '다른 거래와 연결된 계획은 삭제할 수 없어요.'
    const keep = (i: JournalItem) => i.id !== item.id
    if (!shared) {
      put({ ...current, items: current.items.filter(keep) })
      return
    }
    const saved = base.current
    if (!member || !ready || blocked.current || busy.current || !same(saved.items.find(i => i.id === item.id), item))
      return '공유 저장이 끝나면 다시 시도해 주세요.'
    // Keep the row visible until the room acknowledges this exact deletion.
    busy.current = true
    try {
      const response = await postRoom(member, 'journalDeletePaper', { id: item.id, revision: saved.revision })
      const result = await response.json()
      if (response.status === 409) {
        accept(result)
        return '다른 기기에서 일지가 바뀌었어요. 닫고 다시 확인해 주세요.'
      }
      if (!response.ok || result.removed !== item.id || result.revision !== saved.revision + 1) throw Error()
      accept({ ...saved, revision: result.revision, items: saved.items.filter(keep) })
    } catch {
      return '삭제 결과를 확인하지 못했어요. 공유 상태를 확인해 주세요.'
    } finally {
      busy.current = false
    }
  }
  useEffect(() => {
    try {
      localStorage.setItem(
        key,
        JSON.stringify(
          shared
            ? { doc: { ...view, drawings: [] } }
            : { doc: { ...view, drawings: book.drawings }, items: book.items },
        ),
      )
    } catch {
      setStatus('기기 저장 실패')
    }
  }, [view, book])
  function accept(remote: Saved, prefer?: 'local' | 'remote') {
    const cur = latest.current
    const drawings = reconcile(base.current.drawings, cur.drawings, remote.drawings, prefer)
    const local = pendingNotes(base.current.items, cur.items)
    const items = reconcile(paperProgress(base.current.items, remote.items), paperProgress(local, remote.items), remote.items, prefer)
    if (!drawings || !items) {
      blocked.current = remote
      setStatus('동시 수정 확인 필요')
      setConflict(true)
      return
    }
    if (local.length !== cur.items.length) reapply((v) => v + 1)
    blocked.current = undefined
    setConflict(false)
    base.current = remote
    if (!same(drawings, cur.drawings)) setEpoch((e) => e + 1)
    latest.current = { drawings, items }
    display(latest.current)
    setStatus(
      same(items, remote.items) && same(drawings, remote.drawings) ? '공유 저장 완료' : '공유 저장 대기',
    )
    setReady(true)
  }
  async function sync() {
    if (!member || busy.current || blocked.current) return
    busy.current = true
    try {
      const current = latest.current
      const { revision, drawings, changes } = batch(base.current, current)
      const send = revision >= 0 && (!!changes.length || drawings !== undefined)
      if (document.hidden && !send) return
      const response = send
        ? await postRoom(member, 'journalSave', { revision, drawings, changes })
        : await postRoom(member, 'journalRead', { revision })
      if (response.status === 403) {
        setStatus('연결 권한 없음')
        setReady(false)
        return
      }
      if ([400, 413].includes(response.status)) {
        setStatus('일지 저장 실패 · 내용 또는 용량 확인')
        return
      }
      if (!response.ok && response.status !== 409) throw Error()
      const result = await response.json()
      if (!Number.isSafeInteger(result.revision)) throw Error()
      if (Array.isArray(result.paperStatus)) setPaperStatus(result.paperStatus)
      if (result.items && result.drawings) accept(result)
      else if (send) {
        const map = new Map(base.current.items.map((i) => [i.id, i]))
        for (const c of changes) map.set(c.id, c)
        base.current = { revision: result.revision, items: [...map.values()], drawings: current.drawings }
        const remaining = batch(base.current, latest.current)
        if (remaining.changes.length || remaining.drawings) window.setTimeout(sync, 100)
        else setStatus('공유 저장 완료')
      } else if (current === latest.current) {
        setStatus('공유 저장 완료')
        setReady(true)
      }
    } catch {
      setStatus('연결 지연 · 재시도 중')
    } finally {
      busy.current = false
    }
  }
  useEffect(() => {
    if (!member) return
    void sync()
    const id = window.setInterval(sync, 6000)
    document.addEventListener('visibilitychange', sync)
    window.addEventListener('online', sync)
    return () => {
      window.clearInterval(id)
      document.removeEventListener('visibilitychange', sync)
      window.removeEventListener('online', sync)
    }
  }, [])
  useEffect(() => {
    if (!member || !ready) return
    const pending = batch(base.current, book)
    if (!pending.changes.length && !pending.drawings) return
    const id = window.setTimeout(sync, 250)
    return () => clearTimeout(id)
  }, [book, ready])
  useEffect(() => {
    const auth = member
    if (!active || !auth || !ready || loaded.current || !exchange) return
    loaded.current = true
    const request = (path: 'fills' | 'history') => fetch('/api/exchange/' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      redirect: 'error',
      body: JSON.stringify(auth),
      signal: AbortSignal.timeout(10000),
    }).then(r => r.json())
    // The live snapshot has only the last 100 fills. The longer read is
    // optional and must never block the journal if it is unavailable.
    request('fills')
      .then(data => {
        if (data.fresh && Array.isArray(data.fills)) setOlderFills(data.fills)
      })
      .catch(() => { /* Fall back to live fills and the labelled Gate average. */ })
    request('history')
      .then((data) => {
        if (!data.fresh || !Array.isArray(data.history)) throw Error()
        setExtra(data.history)
        setImportIssue(false)
      })
      .catch(() => {
        setImportIssue(true)
        loaded.current = false
      })
  }, [active, !!exchange, ready])
  useEffect(() => {
    if (!ready || !exchange || conflict || !active) return
    const history = new Map(extra.map((h) => [h.id, h]))
    for (const h of exchange.history) history.set(h.id, h)
    const fills = new Map(olderFills.map(f => [f.id, f]))
    for (const f of exchange.fills) fills.set(f.id, f)
    put(importGate(latest.current, { ...exchange, history: [...history.values()], fills: [...fills.values()] }, view.period))
  }, [exchange, extra, olderFills, ready, conflict, active, refresh])
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (!member || base.current.revision < 0) return
      const delta = batch(base.current, latest.current)
      if (delta.changes.length || delta.drawings) {
        e.preventDefault()
        e.returnValue = true
      }
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [])
  return {
    doc,
    setDoc,
    items: book.items,
    save,
    range,
    setGateStart,
    removePaper,
    shared,
    paperStatus,
    status,
    ready,
    epoch,
    conflict,
    importIssue,
    choose: (prefer: 'remote' | 'local') => {
      if (blocked.current) accept(blocked.current, prefer)
    },
  }
}
export type Journal = ReturnType<typeof useJournal>
