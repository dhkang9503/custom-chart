import {
  activeTrade,
  applyResult,
  checkTrade,
  legacyResult,
  missingPages,
  MINUTE,
  nextCheck,
  syncRecords,
  type Observation,
} from './watch.ts'
import { validPlans, type Plan } from './scenario.ts'
import {
  cacheKey,
  focusView,
  getMember,
  isActive,
  reconcile,
  requestRoom,
  type Snapshot,
} from './room.ts'
import { useEffect, useState, useRef } from 'react'
import {
  anchorNames,
  anchorRanges,
  fullView,
  transform,
  pair,
  periods,
  pointCount,
  isBoxTone,
  validBoxLabel,
  type Drawing,
  type Pair,
  type View,
  type Period,
  type Mode,
  type Anchors,
  type AnchorRange,
  type Magnet,
} from './model.ts'

export type Workspace = {
  period: Period
  views: Pair<View>
  mode: Mode
  anchors: Anchors
  anchorRange?: AnchorRange
  drawings: Drawing[]
  records?: Observation[]
  plans?: Plan[]
  hiddenPlans?: string[]
  hidePlans?: boolean
  magnet: Magnet
  volume: boolean
  lineMode: boolean
  percent: boolean
  locked: boolean
  ghost: boolean
  columns: boolean
}
export function defaults(): Workspace {
  return {
    period: '1W',
    views: pair((s) => fullView(s, periods['1W'])),
    mode: 'free',
    anchors: [[], []],
    drawings: [],
    magnet: 'weak',
    volume: true,
    lineMode: false,
    percent: false,
    locked: false,
    ghost: false,
    columns: matchMedia('(orientation:landscape) and (max-height:550px)').matches,
  }
}
const key = 'fractal.workspace.1'
const syncedKey = key + '.revision'
export function validate(value: unknown): value is Workspace {
  if (!value || typeof value !== 'object') return false
  const doc = value as Workspace
  return (
    Object.hasOwn(periods, doc.period) &&
    ['sync', 'map', 'free'].includes(doc.mode) &&
    (doc.plans === undefined || validPlans(doc.plans, true)) &&
    Array.isArray(doc.drawings) &&
    doc.drawings.every(
      (d) =>
        d &&
        Object.hasOwn(pointCount, d.tool) &&
        (d.boxTone === undefined || (d.tool === 'box' && isBoxTone(d.boxTone))) &&
        (d.boxLabel === undefined || (d.tool === 'box' && validBoxLabel(d.boxLabel))) &&
        Array.isArray(d.points) &&
        d.points.length === pointCount[d.tool] &&
        d.points.every((p) => p && Number.isFinite(p.p) && Number.isFinite(p.t)),
    ) &&
    Array.isArray(doc.views) &&
    doc.views.length === 2 &&
    doc.views.every(
      (v) =>
        v &&
        v.span > 0 &&
        Number.isFinite(v.center) &&
        v.span < 1e14 &&
        (!v.scale || (v.scale.range > 0 && Number.isFinite(v.scale.mid))),
    ) &&
    Array.isArray(doc.anchors) &&
    doc.anchors.length === 2 &&
    doc.anchors.every(
      (a) =>
        Array.isArray(a) &&
        a.length <= anchorNames.length &&
        a.every((p) => p && Number.isFinite(p.p) && Number.isFinite(p.t)),
    ) &&
    doc.anchors[0].length === doc.anchors[1].length &&
    (doc.anchorRange === undefined ||
      (Array.isArray(doc.anchorRange) &&
        doc.anchorRange.length === 2 &&
        anchorRanges(doc.anchors[0].length).some(
          ([a, b]) => a === doc.anchorRange![0] && b === doc.anchorRange![1],
        ))) &&
    (doc.mode !== 'map' || !!transform(doc.anchors, 0, 'map'))
  )
}
function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (validate(saved)) return saved
  } catch {
    /* A missing device store is reported on write. */
  }
  return defaults()
}

// Replay cached history only in private mode or after a server reply
// confirms this room has no server-side observer. Never race an alarm.
function useDeviceWatch(
  doc: Workspace,
  setDoc: (next: (prev: Workspace) => Workspace) => void,
  enabled: boolean,
) {
  useEffect(() => {
    if (!enabled) return
    const plans = doc.plans ?? []
    const trade = activeTrade(plans)
    if (!trade || !validPlans(plans)) return
    const records = doc.records ?? []
    const r = records.find((q) => q.id === trade.id)
    if (!r) {
      setDoc((prev) => ({ ...prev, records: syncRecords(plans, plans, records, Date.now()) }))
      return
    }
    let stopped = false
    const timer = setTimeout(
      async () => {
        const next = await checkTrade(trade, r, Date.now())
        if (stopped) return
        setDoc((prev) =>
          prev.plans !== plans || prev.records !== records
            ? prev
            : {
                ...prev,
                plans: shared ? legacyResult(plans, next) : applyResult(plans, next),
                records: records.map((v) => (v.id === next.id ? next : v)),
              },
        )
      },
      nextCheck(r, Date.now()) - Date.now(),
    )
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [doc.plans, doc.records, enabled])
}

function usePersonalWorkspace() {
  const [doc, setDoc] = useState<Workspace>(load)
  const [status, setStatus] = useState('기기 저장')
  const [conflict, setConflict] = useState(false)
  const revision = useRef(0)
  const pending = useRef(false)
  const isBusy = useRef(false)
  const enabled = useRef(false)
  const initialized = useRef(false)
  const previous = useRef(doc)
  const current = useRef(doc)
  current.current = doc

  function save(rev: number) {
    revision.current = rev
    localStorage.setItem(syncedKey, String(rev))
    setStatus('동기화 완료')
    pending.current = false
    setConflict(false)
  }
  async function readCloud(choice?: 'local' | 'remote') {
    if (isBusy.current) return
    isBusy.current = true
    try {
      const result = await fetch('/api/workspace', { cache: 'no-store' })
      if (
        result.status === 404 ||
        !result.headers.get('content-type')?.includes('application/json')
      )
        return
      if (!result.ok) throw Error()
      const remote = await result.json()
      if (remote.enabled === false) return
      enabled.current = true
      const localRev = Number(localStorage.getItem(syncedKey))
      const dirty = !!localStorage.getItem(key + '.dirty')
      if (choice === 'local' || !remote.revision) {
        revision.current = remote.revision
        pending.current = true
        setConflict(false)
      } else if (
        choice === 'remote' ||
        (!dirty && !pending.current && remote.revision !== localRev)
      ) {
        if (!validate(remote.data)) throw Error()
        previous.current = remote.data
        setDoc(remote.data)
        localStorage.setItem(key, JSON.stringify(remote.data))
        localStorage.removeItem(key + '.dirty')
        save(remote.revision)
      } else if (remote.revision !== localRev) {
        setConflict(true)
        setStatus('동기화 충돌')
        enabled.current = false
      } else {
        revision.current = localRev
        pending.current = dirty
        setStatus('동기화 연결됨')
      }
    } catch {
      setStatus('기기 저장 · 동기화 대기')
    } finally {
      isBusy.current = false
    }
  }
  async function push() {
    if (!enabled.current || !pending.current || isBusy.current) return
    isBusy.current = true
    const data = current.current
    try {
      const response = await fetch('/api/workspace', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data, revision: revision.current }),
      })
      if (response.status === 409) {
        enabled.current = false
        setConflict(true)
        setStatus('동기화 충돌')
        return
      }
      if (!response.ok) throw Error()
      const result = await response.json()
      save(result.revision)
      pending.current = data !== current.current
      if (!pending.current) localStorage.removeItem(key + '.dirty')
    } catch {
      setStatus('기기 저장 · 동기화 대기')
    } finally {
      isBusy.current = false
    }
  }
  useEffect(() => {
    void readCloud()
    const timer = window.setInterval(() => {
      if (!document.hidden) void push()
    }, 3500)
    const onVisible = () => {
      if (!document.hidden) void readCloud()
      else void push()
    }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('online', onVisible)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('online', onVisible)
    }
  }, [])
  useEffect(() => {
    if (!initialized.current) {
      initialized.current = true
      return
    }
    if (doc === previous.current) return
    previous.current = doc
    pending.current = true
    try {
      localStorage.setItem(key, JSON.stringify(doc))
      localStorage.setItem(key + '.dirty', '1')
    } catch {
      setStatus('기기 저장 실패')
    }
    const timer = setTimeout(push, 900)
    return () => clearTimeout(timer)
  }, [doc])
  useDeviceWatch(doc, setDoc, true)
  return {
    doc,
    setDoc,
    status,
    conflict,
    choose: readCloud,
    epoch: 0,
    count: 0,
    records: doc.records ?? [],
    serverWatch: false,
  }
}

export const shared = isActive()
export const personalDrawings = () => load().drawings
const member = getMember()
function loadShared() {
  const stored = JSON.parse(localStorage.getItem(cacheKey(member!)) ?? '{}')
  const base: Snapshot = stored.base ?? { revision: 0, drawings: [], count: 1 }
  const doc: Workspace = validate(stored.doc) ? stored.doc : defaults()
  if (!validate(stored.doc)) {
    doc.drawings = base.drawings
    doc.period = '4H'
    doc.views = pair((side) => focusView(doc.drawings, side) ?? fullView(side, periods['4H']))
  }
  // Old tabs cache the whole server snapshot but only understand drawings.
  // An absent plans field is not an intentional deletion (an explicit [] is).
  doc.plans ??= base.plans ?? []
  return { doc, base }
}
function useSharedWorkspace() {
  const [{ doc: initial, base: original }] = useState(loadShared)
  const [doc, display] = useState(initial)
  const [status, setStatus] = useState('공유 연결 중')
  const [count, setCount] = useState(original.count)
  const [serverWatch, setServerWatch] = useState<boolean>()
  const [records, setRecords] = useState<Observation[]>(original.records ?? [])
  const [epoch, setEpoch] = useState(0)
  const [conflict, setConflict] = useState(false)
  const current = useRef(initial)
  const base = useRef(original)
  const remote = useRef<Snapshot | undefined>(undefined)
  const busy = useRef(false)
  const checking = useRef(false)
  const retryAfter = useRef(0)
  async function assist(snap: Snapshot) {
    const at = snap.watchTime
    const t = activeTrade(current.current.plans ?? [])
    const r = t && snap.records?.find((v) => v.id === t.id)
    if (
      !at ||
      !t ||
      !r?.failure ||
      r.ended ||
      checking.current ||
      at < retryAfter.current ||
      dirty() ||
      remote.current ||
      document.hidden
    )
      return
    const until = Math.floor(r.cursor / MINUTE) * MINUTE + MINUTE
    if (at < until + 3000) return
    checking.current = true
    retryAfter.current = at + 30000
    try {
      const backfill = await missingPages(t, r, at)
      if (
        !backfill ||
        stopped.current ||
        dirty() ||
        base.current.revision !== snap.revision ||
        remote.current
      )
        return
      // The normal sync loop reads the result. A simultaneous save or a
      // second client's replay cannot overwrite the newer room.
      await requestRoom(member!, 'backfill', { revision: snap.revision, backfill })
      retryAfter.current = at + 3000
    } catch {
      // Keep the server cursor intact. Re-check after the retry delay.
    } finally {
      checking.current = false
    }
  }
  const stopped = useRef(false)
  const dirty = () =>
    JSON.stringify(current.current.drawings) !== JSON.stringify(base.current.drawings) ||
    JSON.stringify(current.current.plans ?? []) !== JSON.stringify(base.current.plans ?? [])
  function persist() {
    try {
      localStorage.setItem(
        cacheKey(member!),
        JSON.stringify({ doc: current.current, base: base.current }),
      )
    } catch {
      setStatus('기기 저장 실패')
    }
  }
  function setDoc(next: (prev: Workspace) => Workspace) {
    const prev = current.current
    current.current = next(prev)
    display(current.current)
    if (current.current.drawings !== prev.drawings || current.current.plans !== prev.plans) {
      if (!remote.current) setStatus('공유 저장 대기')
      persist()
    }
  }
  function accept(snap: Snapshot, preference?: 'local' | 'remote') {
    const items = reconcile(
      base.current.drawings,
      current.current.drawings,
      snap.drawings,
      preference,
    )
    const mine = current.current.plans ?? []
    const theirs = snap.plans ?? []
    let plans = reconcile(base.current.plans ?? [], mine, theirs, preference)
    // A concurrent parent deletion and child addition need a coherent version.
    if (plans && !validPlans(plans))
      plans = preference === 'remote' ? theirs : preference === 'local' ? mine : undefined
    if (!items || !plans) {
      remote.current = snap
      setConflict(true)
      setStatus(plans ? '같은 작도 동시 수정' : '시나리오 동시 수정')
      return
    }
    remote.current = undefined
    setConflict(false)
    base.current = snap
    const drawingChange = JSON.stringify(current.current.drawings) !== JSON.stringify(items)
    const planChange = JSON.stringify(mine) !== JSON.stringify(plans)
    if (drawingChange || planChange) {
      current.current = {
        ...current.current,
        ...(drawingChange ? { drawings: items } : {}),
        ...(planChange ? { plans } : {}),
        ...(planChange && !snap.monitor && !snap.records
          ? {
              records: syncRecords(mine, plans, current.current.records ?? [], Date.now())
                .map((r) => {
                  // New on this device, but registered earlier on its peer.
                  const t = plans.find((v) => v.id === r.id)
                  if (!t || mine.some((v) => v.id === t.id) || r.ended) return r
                  const start = Math.min(r.start, t.created)
                  return { ...r, start, cursor: start }
                })
                .filter((r) => !r.ended || r.cause !== '수동 종료'),
            }
          : {}),
      }
      display(current.current)
      if (drawingChange) setEpoch((e) => e + 1)
    }
    persist()
    setStatus(dirty() ? '공유 저장 대기' : '공유 저장 완료')
  }
  async function sync() {
    if (stopped.current || busy.current || remote.current || document.hidden) return
    busy.current = true
    const sending = dirty()
    try {
      const { snap, conflict: concurrent } = await requestRoom(member!, sending ? 'save' : 'read', {
        revision: base.current.revision,
        drawings: sending ? current.current.drawings : undefined,
        plans: sending ? (current.current.plans ?? []) : undefined,
      })
      if (stopped.current) return
      setCount(snap.count)
      if (!sending && !snap.drawings) void assist(snap)
      setServerWatch(
        snap.monitor === 1 || !!snap.records || (!!base.current.records?.length && !snap.drawings),
      )
      if (snap.drawings) setRecords(snap.records ?? [])
      else if (snap.records?.length) {
        const newer = snap.records
        setRecords((prev) => [...prev.filter((r) => !newer.some((n) => n.id === r.id)), ...newer])
      }
      if (sending && !concurrent) {
        // A newer local stroke might already be queued behind this acknowledgement.
        base.current = snap
        persist()
      } else if (snap.drawings) {
        accept(snap)
        return
      }
      setStatus(dirty() ? '공유 저장 대기' : '공유 저장 완료')
    } catch (err) {
      setStatus(
        err instanceof Error && err.name === 'Error' ? err.message : '연결 끊김 · 재시도 중',
      )
    } finally {
      busy.current = false
    }
  }
  function choose(which: 'remote' | 'local') {
    if (remote.current) accept(remote.current, which)
    void sync()
  }
  useEffect(() => {
    stopped.current = false
    void sync()
    const timer = window.setInterval(sync, 4000)
    document.addEventListener('visibilitychange', sync)
    window.addEventListener('online', sync)
    return () => {
      stopped.current = true
      clearInterval(timer)
      document.removeEventListener('visibilitychange', sync)
      window.removeEventListener('online', sync)
    }
  }, [])
  useEffect(() => {
    persist()
  }, [doc])
  useEffect(() => {
    if (!dirty()) return
    const t = window.setTimeout(sync, 300)
    return () => clearTimeout(t)
  }, [doc.drawings, doc.plans])
  useDeviceWatch(doc, setDoc, serverWatch === false && !conflict && status === '공유 저장 완료')
  return {
    doc,
    setDoc,
    status,
    conflict,
    choose,
    epoch,
    count,
    serverWatch,
    records: serverWatch === false ? (doc.records ?? []) : records,
  }
}

// Switching rooms reloads once so gestures, selection and undo history never cross workspaces.
export const useWorkspace = shared ? useSharedWorkspace : usePersonalWorkspace
