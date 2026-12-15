import { useEffect, useState, useRef } from 'react'
import {
  anchorNames,
  anchorRanges,
  fullView,
  transform,
  pair,
  periods,
  pointCount,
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
    Array.isArray(doc.drawings) &&
    doc.drawings.every(
      (d) =>
        d &&
        Object.hasOwn(pointCount, d.tool) &&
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

export function useWorkspace() {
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
      if (result.status === 404 || !result.headers.get('content-type')?.includes('application/json'))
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
      } else if (choice === 'remote' || (!dirty && !pending.current && remote.revision !== localRev)) {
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
  return { doc, setDoc, status, conflict, choose: readCloud }
}
