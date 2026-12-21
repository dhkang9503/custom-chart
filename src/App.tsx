import { GateTicket, type TicketSelection } from './GateTicket.tsx'
import { DrawingManager } from './DrawingManager.tsx'
import { useLocalList } from './preferences.ts'
import { VolumeControls, useVolumeLayers } from './VolumeLayers.tsx'
import ScenarioPanel, { type PickTask } from './ScenarioPanel.tsx'
import { closed, planView, type Plan } from './scenario.ts'
import { FibResearch } from './FibResearch.tsx'
import { DrawingEditor } from './BoxEditor.tsx'
import type { Band } from './fibHistory.ts'
import { useState, useEffect, useMemo, useRef } from 'react'
import {
  BookOpen, ChartNoAxesCombined, BookmarkPlus, NotebookPen,
  Layers,
  Waypoints,
  ChartCandlestick,
  ChartLine,
  ChartColumn,
  Settings2,
  Maximize,
  Minimize,
  Undo2,
  Redo2,
  MousePointer2,
  ChartNoAxesGantt,
  Square,
  Palette,
  Minus,
  Slash,
  Equal,
  Magnet,
  Lock,
  Unlock,
  Ruler,
  ChevronDown,
  Unlink2,
  Link2,
  ScanLine,
  Anchor,
  RotateCcw,
  X,
  Trash2,
  FlipVertical2,
  MoveRight,
  Copy,
  Layers2,
  Check,
  RefreshCw,
  ArrowLeft,
  Columns2,
  Rows2,
  Percent,
  Cloud,
  ChevronRight,
  Diamond,
} from 'lucide-react'
import Chart, { type Cursor } from './Chart.tsx'
import {
  activeAnchors,
  aggregate,
  anchorNames,
  anchorRanges,
  displayAnchors,
  displayPoint,
  localView,
  validLeg,
  autoScale,
  clamp,
  fullView,
  opposite,
  pair,
  cyclePeriods, HOUR, periods,
  pointCount,
  price,
  percent,
  transform,
  visibleBars,
  closest,
  bucket,
  drawingColor,
  extended,
  toggleExtension,
  boxStart,
  withBoxStart,
  DAY,
  START,
  SPLIT,
  PAST_END,
  date,
  type Drawing,
  type Pair,
  type Point,
  type Side,
  type Tool,
  type Magnet as MagnetMode,
  type Anchors,
  type View,
  type Period,
  type Mode,
} from './model.ts'
import { GatePanel, useExchange } from './ExchangePanel.tsx'
import { ExchangeSummary } from './ExchangeSummary.tsx'
import { useMarket, useMinutes } from './market.ts'
import { DockDivider, useScenarioDock } from './scenarioDock.tsx'
import { ROOM_CAPACITY } from './roomLimits.ts'
import Sharing from './Sharing.tsx'
import { focusView, invitation } from './room.ts'
import { shared, personalDrawings, useWorkspace, type Workspace } from './workspace.ts'

import { gateHistory } from './journalRange.ts'
import { useJournal } from './useJournal.ts'
import { JournalPanel, JournalBar, JournalRangeSettings, useJournalPage, type Replay } from './JournalPanel.tsx'
import { PositionEditor, type PlanNotes } from './PositionEditor.tsx'
import { newPositionRisk, rememberPreferences, type Preferences } from './positionDefaults.ts'
import { addPositionPoint, dragPosition, positionPlan, positionStepError, positionLabels, settingsOf, validPosition } from './position.ts'
import { PositionSummary } from './PositionTags.tsx'
import { MissedEditor } from './MissedReview.tsx'
import { journalView, phaseTime, same, type JournalItem } from './journal.ts'
import { replayBars } from './replay.ts'
import { direction, type RiskPlan } from './risk.ts'

const tools = {
  pointer: [MousePointer2, '선택'],
  fib: [ChartNoAxesGantt, '피보나치'],
  line: [Slash, '추세선'],
  horizontal: [Minus, '수평선'],
  box: [Square, '박스'],
  channel: [Equal, '평행채널'],
  measure: [Ruler, '측정'],
  position: [ChartNoAxesCombined, '포지션'],
} as const
const modes = { free: [Unlink2, '독립'], sync: [Link2, '동기화'], map: [ScanLine, '프랙탈'] } as const
const magnets = { off: '꺼짐', weak: '약한 자석', strong: '강한 자석' }
const states = {
  loading: '연결 중',
  live: '실시간',
  rest: '주기 갱신',
  offline: '연결 끊김',
  gap: '일부 누락',
}
const markerNames = ['과거', '현재']
type Menu = 'sharing' | 'settings' | 'magnet' | 'clear' | 'mapping' | 'connection'
type Setup = { mode: 'sync' | 'map'; points: Anchors; count: number; fixed: number }
const keyList = <T extends object>(obj: T) => Object.keys(obj) as (keyof T)[]

export default function App() {
  const cycle = useWorkspace()
  const [journal, setJournal] = useState(()=>{
    try {return localStorage.getItem('chart.desk')==='journal'} catch {return false}
  })
  const [missedEdit, setMissedEdit] = useState<{seed:JournalItem; original?:JournalItem; drawing?:Drawing}>()
  const [orderTicket, setOrderTicket] = useState<TicketSelection>()
  const [positionEditor, setPositionEditor] = useState<{item:Drawing; saving:boolean}>()
  const [dragged,setDragged] = useState<Drawing>()
  const exchangeEnabled = shared && cycle.status !== '연결 권한 없음'
  const rawExchange = useExchange(exchangeEnabled)
  const book = useJournal(journal,rawExchange.data)
  const dataInRange = useMemo(() => rawExchange.data &&
    gateHistory(rawExchange.data, book.range.boundary, book.ready),
    [rawExchange.data, book.range.boundary, book.ready])
  const tickets = rawExchange.data?.chartTickets ?? []
  const exchange = {
    ...rawExchange, data: dataInRange,
    overlay: rawExchange.overlay && dataInRange ? { ...rawExchange.overlay, ...dataInRange } : undefined,
  }
  const page = useJournalPage(book,rawExchange.data)
  const volumeLayers = useVolumeLayers(journal)
  const {doc,setDoc,status,conflict,choose,epoch} = journal ? book : cycle
  const count = cycle.count
  const { period, mode, drawings, anchors, magnet } = doc
  const [reload, setReload] = useState(0)
  const step = periods[period]
  const hourly = useMarket(reload)
  const minutes = useMinutes(step,doc.views[1],reload)
  const feed = step<HOUR ? minutes : hourly
  const replay = journal ? page.replay : undefined
  const [cursor, setCursor] = useState<Cursor>()
  const [cycleExpanded, setExpanded] = useState<Side>()
  const dock = useScenarioDock()
  const [scenarios, showScenarios] = useState(false)
  const [gate, showGate] = useState(false)
  const [journalOpen, showJournal] = useState(false)
  const gateOpen = gate && exchangeEnabled && (!dock.wide || dock.open)
  const showBook = journal && !gateOpen && (dock.wide ? dock.open : journalOpen)
  const split = dock.wide && dock.open
  const expanded = journal ? 1 : cycleExpanded
  const [manager, manage] = useState(false)
  const hidden = useLocalList('hidden')
  const locked = useLocalList('locked')
  const [picker, pick] = useState<PickTask>()
  const [spotlight, highlight] = useState<{ id: string; archived: boolean }>()
  const beforePick = useRef<Side | undefined>(undefined)
  const plans = doc.plans ?? []
  const currentPlans = plans.filter((p) => !closed(p))
  const featured = plans.find((p) => p.id === spotlight?.id && closed(p) === spotlight.archived)
  const shown = featured
    ? [featured]
    : doc.hidePlans
      ? []
      : currentPlans.filter((p) => !doc.hiddenPlans?.includes(p.id))
  const [research, openResearch] = useState(false)
  const [drawingEditor, openEditor] = useState<'all' | Drawing>()
  const [band, showBand] = useState<Band>()
  const [selected, setSelected] = useState<string>()
  const activeOrder = tickets.find(t => t.drawingId === selected)
  const [draft, setDraft] = useState<Drawing>()
  const [tool, setTool] = useState<Tool>('pointer')
  const [incoming,setIncoming]=useState(invitation)
  const [menu, setMenu] = useState<Menu | undefined>(incoming!==undefined?'sharing':undefined)
  useEffect(()=>{
    const open=()=>{
      const value=invitation()
      if(value!==undefined){setIncoming(value);setMenu('sharing')}
    }
    window.addEventListener('hashchange',open)
    return ()=>window.removeEventListener('hashchange',open)
  },[])
  useEffect(()=>{if(menu!=='sharing')setIncoming(undefined)},[menu])

  const [setup, setSetup] = useState<Setup>()
  const [message, setMessage] = useState('')
  const [fullscreen, setFullscreen] = useState(false)
  const [history, setHistory] = useState<Drawing[][]>([])
  const [redo, setRedo] = useState<Drawing[][]>([])
  useEffect(()=>{
    if(!epoch)return
    setHistory([])
    setRedo([])
    setCursor(undefined)
    setSelected(undefined)
  },[epoch])
  const toastTimer = useRef(0)
  const data = useMemo(() => {
    const all = aggregate(feed.data,step)
    if (replay) all[1] = replayBars(all[1], step, replay, page.includeBar)
    return all
  }, [feed.data, step, replay, page.includeBar])
  const recent = feed.data.at(-1)
  const dayOpen = recent && closest(hourly.data, bucket(recent.t, DAY))
  const change = recent && dayOpen ? (recent.c / dayOpen.o - 1) * 100 : 0
  const active = drawings.find(d => d.id === selected && !locked.has(d.id) && !hidden.has(d.id))
  useEffect(() => {
    if (!active || active.tool !== 'fib' || doc.locked) openResearch(false)
    if (band && band.owner !== active) showBand(undefined)
  }, [active, band, doc.locked])
  const configuring = !!setup
  const placing = !!picker || configuring || tool !== 'pointer'
  const handlePreview =
    active && !doc.locked && cursor?.side === active.side && cursor.handle !== undefined
      ? active.tool === 'position'
        ? dragPosition(active, cursor.handle, cursor.point.p - active.points[cursor.handle].p, 0)
        : { ...active, points: active.points.with(cursor.handle, cursor.point) }
      : undefined
  const expected: Side = setup && setup.points[0].length === setup.count ? 1 : 0
  const range = mode === 'map' ? doc.anchorRange : undefined
  const used = useMemo(() => activeAnchors(anchors, range), [anchors, range])
  const pivots = useMemo(
    () => mode === 'map' ? displayAnchors(used, step) : used,
    [used, step, mode],
  )
  const mappings = useMemo(() => pair((s) => transform(pivots, s, mode)), [pivots, mode])
  const pastAxis = mode === 'map' && !configuring && mappings[0] && mappings[1]
    ? { view: doc.views[1], toAxis: mappings[0].time, fromAxis: mappings[1].time }
    : undefined
  // Rebuild the visible past interval even for workspaces saved with linear axes.
  const views: Pair<View> = pastAxis
    ? [{ ...localView(pastAxis.view, pastAxis.fromAxis), scale: doc.views[0].scale }, doc.views[1]]
    : doc.views
  const patch = (delta: Partial<Workspace>) => setDoc((prev) => ({ ...prev, ...delta }))
  const scales = pair(
    (s) => views[s].scale ?? autoScale(visibleBars(data[s], views[s], step), doc.volume),
  )
  const ghost = useMemo(() => {
    const mapping = mappings[0]
    if (!doc.ghost || !mapping || configuring) return
    return data[0].map((b) => ({ ...b, t: mapping.time(b.t), c: mapping.value(b.c, b.t) }))
  }, [doc.ghost, mappings, configuring, data])
  const notify = (value: string) => {
    clearTimeout(toastTimer.current)
    setMessage(value)
    toastTimer.current = window.setTimeout(() => setMessage(''), 2600)
  }
  function cancel() {
    setDragged(undefined)
    setSetup(undefined)
    setTool('pointer')
    setDraft(undefined)
    setMenu(undefined)
    setSelected(undefined)
    setCursor(undefined)
  }
  function blocked(next: Drawing[]) {
    return doc.locked || drawings.some(d => locked.has(d.id) &&
      JSON.stringify(next.find(v => v.id === d.id)) !== JSON.stringify(d))
  }
  function commit(next: Drawing[]) {
    if (journal && (!book.ready || replay || !page.layers.drawings))
      return notify('최근 차트에서 작도를 켜고 편집해 주세요.')
    if (blocked(next)) return notify('먼저 작도 잠금을 해제해 주세요.')
    setHistory((old) => [...old.slice(-49), drawings])
    setRedo([])
    patch({ drawings: next })
  }
  function undo(forward = false) {
    if (journal && (replay || !book.ready)) return
    if (draft || setup) {
      cancel()
      return
    }
    const list = forward ? redo : history
    if (!list.length) return
    if (blocked(list.at(-1)!)) return notify('먼저 작도 잠금을 해제해 주세요.')
    const take = forward ? setRedo : setHistory
    const give = forward ? setHistory : setRedo
    take(list.slice(0, -1))
    give((old) => [...old, drawings])
    patch({ drawings: list.at(-1)! })
    cancel()
  }
  useEffect(() => {
    const orientation = matchMedia('(orientation:landscape) and (max-height:550px)')
    const rotate = () => patch({ columns: orientation.matches })
    orientation.addEventListener('change', rotate)
    return () => orientation.removeEventListener('change', rotate)
  }, [])
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (manager || missedEdit || orderTicket || positionEditor || drawingEditor || research || (!dock.wide && gateOpen) || (!dock.wide && scenarios && !picker)) return
      if (!picker && e.target instanceof HTMLElement &&
          e.target.closest('.sc-panel, input, select, textarea, [contenteditable]')) return
      if (picker) {
        if (e.key === 'Escape') {
          if (menu) setMenu(undefined)
          else finishPick()
        }
        return
      }
      if (e.key === 'Escape') cancel()
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        undo(e.shiftKey)
      }
      if (e.key === 'Delete' && active && !doc.locked) {
        commit(drawings.filter((d) => d.id !== active.id))
        cancel()
      }
    }
    const screen = () => setFullscreen(!!document.fullscreenElement)
    window.addEventListener('keydown', key)
    document.addEventListener('fullscreenchange', screen)
    return () => {
      window.removeEventListener('keydown', key)
      document.removeEventListener('fullscreenchange', screen)
    }
  })
  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen()
      else await document.documentElement.requestFullscreen()
    } catch {
      notify('이 브라우저는 전체화면을 지원하지 않아요.')
    }
  }
  function linked(side: Side, next: View, tf = step): Pair<View> {
    const map = mode === 'map' && tf !== step
      ? transform(displayAnchors(used, tf), side, mode)
      : mappings[side]
    const updated: Pair<View> = [...views]
    updated[side] = next
    if (map && !setup) {
      if (mode === 'map' && !next.scale) {
        const candles = tf === step ? data[side] : aggregate(feed.data, tf)[side]
        const bars = visibleBars(candles, next, tf)
        next = { ...next, scale: bars.length ? autoScale(bars, doc.volume) : scales[side] }
        updated[side] = next
      }
      const other = opposite(side)
      const target = map.view(next)
      updated[other] = mode === 'sync' ? { ...target, scale: views[other].scale } : target
    }
    return updated
  }
  function changePeriod(next: Period) {
    if (next === period) return
    const interval = periods[next]
    if (journal) {
      const v=views[1]
      const span=clamp(v.span/step,16,interval<HOUR?1200:3000)*interval
      const tail=replay ?? Date.now()
      const center=replay || v.center+v.span/2>=tail-step ? tail-span*.34 : v.center
      patch({period:next,views:[views[0],{span,center}]})
      setCursor(undefined)
      return
    }
    const adjusted = pair((s) => {
      const full = fullView(s, interval)
      const span = Math.min(full.span, Math.max(16, views[s].span / step) * interval)
      const start = s === 0 ? START : SPLIT,
        end = s === 0 ? PAST_END : Date.now()
      const atEnd = views[s].center + views[s].span * 0.5 >= end - step
      const focus = cursorAt(s)?.point.t
      const candle = focus ?? (atEnd && mode === 'free' ? end : views[s].center)
      const center =
        span >= full.span ? full.center : clamp(candle, start + span * 0.44, end - span * 0.44)
      return { center, span }
    })
    const source = expanded ?? cursor?.side ?? (mode === 'map' ? 0 : 1)
    const free = mode === 'free' || setup
    const nextViews = free ? adjusted : linked(source, adjusted[source], interval)
    patch({ period: next, views: nextViews })
    setCursor(undefined)
  }
  function reset(side?: Side) {
    if (journal) {
      cancel()
      patch({views:[views[0],journalView(step,replay,window.innerWidth)]})
      return
    }
    const next = pair((s) => (side === undefined || side === s ? fullView(s, step) : views[s]))
    if (side === undefined) {
      highlight(undefined)
      cancel()
      patch({ views: next, mode: 'free', ghost: false })
    } else {
      setCursor(undefined)
      patch({ views: linked(side, next[side]) })
    }
  }
  function startSetup(next: Setup['mode'], extend = false) {
    cancel()
    setExpanded(undefined)
    const fixed = extend ? anchors[0].length : 0
    setSetup({
      mode: next,
      points: extend ? anchors : [[], []],
      count: next === 'sync' ? 1 : Math.max(2, fixed + 1),
      fixed,
    })
  }
  function activate(next: Mode, saved: Pick<Workspace, 'anchors' | 'anchorRange'> = doc) {
    cancel()
    const { anchors: points, anchorRange } = saved
    const chosen = next === 'map' ? displayAnchors(activeAnchors(points, anchorRange), step) : points
    const map = transform(chosen, 0, next)
    if (!map) {
      if (next !== 'free') {
        startSetup(next)
        return
      }
      patch({ mode: next, ghost: false, views: pair((s) => ({ ...views[s], scale: undefined })) })
      return
    }
    const past = chosen[0]
    const a = past[0]
    const span = next === 'map'
      ? Math.max((past.at(-1)!.t - a.t) * (past.length > 2 ? 1.45 : 2.2), step * 8)
      : Math.min(views[0].span, views[1].span)
    const view: View = { center: a.t + (next === 'map' ? span * (past.length > 2 ? 0.4 : 0.31) : 0), span }
    if (next === 'map') {
      const bars = visibleBars(data[0], view, step)
      view.scale = autoScale(
        [...bars, ...past.map((p) => ({ t: p.t, h: p.p, l: p.p, o: p.p, c: p.p, v: 0 }))],
        doc.volume,
      )
    }
    patch({
      mode: next,
      anchors: points,
      anchorRange,
      views: [view, map.view(view)],
      ghost: doc.ghost && mode === next,
    })
  }
  function updateSetup(next: Setup) {
    const { points, count } = next
    if (points[1].length === count) {
      activate(next.mode, { anchors: points })
      return
    }
    // Finishing an extra past point also hands off the crosshair to the current chart.
    const pastComplete = points[0].length === count
    if ((pastComplete && points[1].length === next.fixed) || (!pastComplete && expected === 1)) {
      setCursor(undefined)
      setExpanded(undefined)
    }
    setSetup(next)
  }
  function changeDesk(next:boolean) {
    if (next===journal) return
    cancel()
    setHistory([])
    setRedo([])
    showScenarios(false)
    showGate(false)
    showJournal(false)
    highlight(undefined)
    openResearch(false)
    showBand(undefined)
    setJournal(next)
    try {localStorage.setItem('chart.desk',next?'journal':'fractal')} catch { /* This tab only */ }
  }
  function startPosition(plan?: RiskPlan) {
    if (doc.locked || !book.ready || conflict) return notify('작도 잠금과 공유 상태를 확인해 주세요.')
    page.live()
    cancel()
    if (!dock.wide) showJournal(false)
    if (!page.layers.drawings) page.setLayer('drawings',true)
    const view = journalView(step,Date.now(),window.innerWidth)
    if (!plan) {
      if (replay) patch({views:[views[0],view]})
      else if (cursor?.touch && !handlePreview) setCursor(cursor)
      setTool('position')
      return
    }
    const t = Date.now()-view.span*.15
    const item:Drawing = {
      id:crypto.randomUUID(),side:1,tool:'position',risk:settingsOf(plan),
      points:[{t,p:plan.entry},{t:t+view.span*.22,p:plan.target},{t:t+view.span*.22,p:plan.stop}],
    }
    const matching = drawings.find(d => d.tool==='position' && !hidden.has(d.id) && !locked.has(d.id)
      && JSON.stringify(positionPlan(d))===JSON.stringify(positionPlan(item)))
    if (matching) view.center = matching.points[0].t+view.span*.15
    const mid = (plan.target+plan.stop)/2
    view.scale = {mid,range:Math.max(1,Math.abs(plan.target-plan.stop)*1.45)}
    if (!matching) {
      if (drawings.length >= 500) return notify('작도는 최대 500개까지 저장할 수 있어요.')
      setHistory(h=>[...h.slice(-49),drawings])
      setRedo([])
    }
    patch({views:[views[0],view],drawings:matching ? drawings : [...drawings,item]})
    setSelected((matching ?? item).id)
  }
  function reviewPosition(d: Drawing) {
    if (!book.ready || book.conflict || conflict) return notify('일지 공유 상태를 확인해 주세요.')
    const plan = positionPlan(d)
    const existing = book.items.find(i => i.missed && i.snapshot?.some(v=>v.id===d.id && v.tool==='position')
      && same(i.plan,plan))
    if (existing) {
      setMissedEdit({seed:existing,original:existing})
      return
    }
    const snapshot = drawings.filter(v=>v.side===1 && d.side===1 && v.tool!=='position' && !hidden.has(v.id))
    if (d.side===1) snapshot.push(d)
    const seed: JournalItem = {
      id:crypto.randomUUID(),created:Date.now(),side:direction(plan)!,period,plan,snapshot,
    }
    setMissedEdit({seed,drawing:d})
  }
  function saveMissed(item: JournalItem) {
    book.save({...item,archived:true})
    setMissedEdit(undefined)
    changeDesk(true)
    cancel()
    showGate(false)
    showJournal(true)
    if (dock.wide && !dock.open) dock.toggle()
    page.viewMissed(true)
    page.show('review',item)
    if (journal) go(item,'exit')
    else {
      const at = item.missed!.at
      book.setDoc(old=>({...old,period:item.period,views:[old.views[0],journalView(periods[item.period],at,window.innerWidth)]}))
      page.setPhase('exit')
    }
    notify('미체결·폐기 복기에 기록했어요.')
  }
  function applyPosition(next:Drawing,prefs:Preferences,notes?:PlanNotes) {
    const current = drawings.find(d=>d.id===next.id)
    if (!current || JSON.stringify(current)!==JSON.stringify(positionEditor?.item) || conflict ||
        blocked(drawings.map(d=>d===current?next:d)) || (journal && (!book.ready || replay || !page.layers.drawings))) {
      setPositionEditor(undefined)
      return notify('작도가 바뀌었어요. 다시 선택해 주세요.')
    }
    const updated = drawings.map(d=>d===current?next:d)
    if (JSON.stringify(next)!==JSON.stringify(current)) commit(updated)
    const remembered = rememberPreferences(prefs, next.risk!.budget)
    setPositionEditor(undefined)
    if (!remembered) notify('이 기기에 기본 설정을 기억할 수 없어요.')
    if (!notes) return
    const plan = positionPlan(next)
    const i:JournalItem = {
      id:crypto.randomUUID(),created:Date.now(),side:direction(plan)!,period,plan,
      thesis:notes.thesis.trim(),title:notes.title.trim(),
      snapshot:(journal ? updated : book.doc.drawings).filter(d=>d.tool!=='position'),
    }
    book.save(i)
    changeDesk(true)
    cancel()
    showGate(false)
    showJournal(true)
    if (dock.wide && !dock.open) dock.toggle()
    page.show('plan',i)
    notify('매매일지에 계획을 추가했어요.')
  }
  const go:Replay=(i,phase,at)=>{
    cancel()
    const time=phaseTime(i,phase,Date.now(),at)
    const tf=page.phase && page.item?.id===i.id && page.item.period===i.period ? period : i.period
    page.setPhase(phase)
    page.setHold(phase === 'holding' ? time : 0)
    patch({period:tf,views:[views[0],journalView(periods[tf],time,window.innerWidth)]})
  }
  function toLive() {
    page.live()
    cancel()
    patch({views:[views[0],journalView(step,Date.now(),window.innerWidth)]})
  }
  function openGate() {
    if (dock.wide) {
      if (!dock.open || gateOpen) dock.toggle()
      showGate(!gateOpen)
    } else {
      cancel()
      showGate(true)
    }
  }
  function openPlans() {
    if (journal && !dock.wide) {showJournal(!journalOpen);return}
    showGate(false)
    if (dock.wide) {
      if (!gateOpen) dock.toggle()
      return
    }
    cancel()
    highlight(undefined)
    showScenarios(true)
  }
  function focusPlan(p: Plan, applyMap = false) {
    showScenarios(false)
    cancel()
    setExpanded(undefined)
    highlight({ id: p.id, archived: closed(p) })
    const next = pair((side) => fullView(side, periods[p.period]))
    next[1] = planView(p, Date.now(), recent?.c)
    if (applyMap && p.kind === 'macro' && p.fractal) {
      const { anchors: points, anchorRange } = p.fractal
      const paired = displayAnchors(activeAnchors(points, anchorRange), periods[p.period])
      const forward = transform(paired, 0, 'map')!
      const first = paired[0][0],
        last = paired[0].at(-1)!
      const span = Math.max((last.t - first.t) * 1.55, periods[p.period] * 10)
      next[0] = { center: first.t + span * 0.41, span }
      next[0].scale = autoScale(
        [
          ...visibleBars(aggregate(feed.data, periods[p.period])[0], next[0], periods[p.period]),
          ...paired[0].map(({ p, t }) => ({ t, h: p, l: p, o: p, c: p, v: 0 })),
        ],
        doc.volume,
      )
      patch({
        period: p.period,
        views: [next[0], forward.view(next[0])],
        anchors: points,
        anchorRange,
        mode: 'map',
        ghost: true,
      })
    } else patch({ period: p.period, views: next, mode: 'free', ghost: false })
  }
  function startPick(task: PickTask) {
    cancel()
    beforePick.current = expanded
    setExpanded(1)
    setCursor(undefined)
    pick(task)
  }
  function finishPick(points?: Point[]) {
    if (points) picker?.done(points)
    setExpanded(beforePick.current)
    pick(undefined)
    setCursor(undefined)
  }
  function place(side: Side, point: Point) {
    if (picker) {
      if (side !== 1 || point.p < 0.1 || point.t < 0) {
        notify('현재 차트에서 유효한 가격을 선택해 주세요.')
        return
      }
      if (!picker.multiple) {
        finishPick([point])
        return
      }
      if (picker.points.length >= 24) {
        notify('경로는 24점까지 그릴 수 있어요.')
        return
      }
      if (point.t <= (picker.points.at(-1)?.t ?? 0)) {
        notify('이전 점보다 오른쪽에 찍어 주세요.')
        return
      }
      pick({ ...picker, points: [...picker.points, { p: +point.p.toFixed(1), t: point.t }] })
      setCursor(undefined)
      return
    }
    if (setup) {
      const { points, fixed, count } = setup
      // Past C or D can also be picked directly before starting the current cycle.
      const extra = setup.mode === 'map' && side === 0 && expected === 1 &&
        points[1].length === fixed && count < anchorNames.length
      if (side !== expected && !extra) {
        notify(markerNames[expected] + ' 차트에서 먼저 찍어주세요.')
        return
      }
      const index = points[side].length
      const prev = points[side].at(-1)
      const label = anchorNames[index]
      if (prev && !validLeg(prev, point)) {
        notify(label + '는 ' + anchorNames[index - 1] + '보다 오른쪽의 다른 가격에 찍어주세요.')
        return
      }
      if (side === 1 && prev && (point.p > prev.p) !== (points[0][index].p > points[0][index - 1].p)) {
        notify('두 차트의 ' + anchorNames[index - 1] + ' → ' + label + ' 방향을 맞춰주세요.')
        return
      }
      const added = pair((s) => s === side ? [...points[s], point] : points[s])
      updateSetup({ ...setup, count: extra ? count + 1 : count, points: added })
      return
    }
    if (tool === 'pointer') return
    if (draft && side !== draft.side) {
      notify('같은 차트에서 다음 점을 찍어주세요.')
      return
    }
    const d: Drawing = draft ?? { id: crypto.randomUUID(), side, tool, points: [],
      ...(tool === 'box' ? { extendRight: true } : {}) }
    const points = tool === 'position' ? addPositionPoint(d.points, point) : [...d.points, point]
    if (tool === 'position') {
      const error = positionStepError(points)
      if (error) return notify(error)
      if (!d.risk) {
        const { risk, notice } = newPositionRisk(exchange.data?.account)
        if (notice) notify(notice)
        d.risk = risk
      } else setMessage('')
    }
    const next = { ...d, points }
    if (next.points.length === pointCount[tool]) {
      if (drawings.length >= 500) return notify('작도는 최대 500개까지 저장할 수 있어요.')
      // Only snap the time of the left edge. Freehand zone prices stay exact.
      const start = tool === 'box' ? boxStart(next) : undefined
      const first = start !== undefined ? closest(data[side], start) : undefined
      const aligned = first && start !== undefined && Math.abs(first.t-start) <= step/2 &&
        !next.points.some(p => p.t === start && p.snapped)
      commit([...drawings, aligned ? withBoxStart(next, first.t) : next])
      cancel()
      setSelected(next.id)
    } else setDraft(next)
  }
  function edit(d: Drawing) {
    if (!validPosition(d)) return notify(positionStepError(d.points) || '포지션 가격을 확인해 주세요.')
    commit(drawings.map((item) => (item.id === d.id ? d : item)))
  }
  function confirmCursor() {
    if (!cursor?.touch) return
    if (handlePreview) {
      if (!validPosition(handlePreview)) return notify('진입가가 익절가와 손절가 사이에 오도록 조정해 주세요.')
      edit(handlePreview)
      setCursor(undefined)
      return
    }
    const last = draft?.points.at(-1)
    if (last && last.t === cursor.point.t && last.p === cursor.point.p) {
      notify('십자선을 다음 점으로 이동해주세요.')
      return
    }
    place(cursor.side, cursor.point)
  }
  function copy(d: Drawing) {
    // Persist the exact timestamps even if the chart is displaying weekly candles.
    const map = transform(used, d.side, mode)
    if (!map) return
    const target = opposite(d.side)
    const next = {
      ...d,
      id: crypto.randomUUID(),
      side: target,
      points: d.points.map(map.point),
      projected: true,
    }
    commit([...drawings, next])
    setSelected(next.id)
    setExpanded(undefined)
    notify(markerNames[target] + ' 차트에 점선으로 복사했어요.')
  }
  function cursorAt(side: Side): Cursor | undefined {
    if (!cursor || cursor.side === side) return cursor
    const map = mappings[cursor.side]
    if (!map || setup) return
    return {
      side,
      point: map.point(mode === 'map' ? displayPoint(cursor.point, step) : cursor.point),
      snapped: false,
      touch: cursor.touch && !placing && !handlePreview,
    }
  }
  function panel(side: Side) {
    if (expanded !== undefined && side !== expanded) return null
    const base = doc.percent ? (used[side][0]?.p ?? data[side][0]?.o) : undefined
    return (
      <Chart
        key={(journal?'journal':'cycle') + side}
        minute={step<HOUR}
        hideAmounts={exchange.hidden}
        plans={side===1 && !journal ? shown : undefined}
        guides={journal && side === 1 ? page.markers(
          drawings.filter(d => !hidden.has(d.id)), active?.tool === 'position' || tool === 'position',
        ) : undefined}
        exchange={side !== 1 || replay ? undefined : journal && exchange.overlay ?
          {...exchange.overlay, hidden:[...exchange.overlay.hidden.filter(l=>l!=='fills'),
            ...(!page.layers.fills ? ['fills' as const]:[]),...(!page.layers.prices ? ['tp' as const,'sl' as const]:[])]}
          :exchange.overlay}
        focusPlan={
          side === 1 && featured
            ? { title: featured.title, exit: () => highlight(undefined) }
            : undefined
        }
        preview={
          side === 1 && picker?.multiple
            ? [...picker.points, ...(cursor?.side === 1 ? [cursor.point] : [])]
            : undefined
        }
        side={side}
        data={data[side]}
        step={step}
        view={views[side]}
        axis={side === 0 ? pastAxis : undefined}
        scale={scales[side]}
        expanded={expanded === side}
        volume={doc.volume}
        screenVolume={volumeLayers.screen}
        profileHours={volumeLayers.fourHour ? hourly.data : undefined}
        replay={replay}
        lineMode={doc.lineMode}
        base={base}
        ghost={side === 1 ? ghost : undefined}
        anchorOffset={setup ? 0 : range?.[0]}
        anchors={
          setup
            ? setup.points[side]
            : mode === 'free'
              ? []
              : mode === 'sync'
                ? anchors[side].slice(0, 1)
                : pivots[side]
        }
        cursor={cursorAt(side)}
        drawings={(journal && !page.layers.drawings ? [] : replay ? page.drawings : drawings)
          .filter((d) => d.side === side && !hidden.has(d.id))
          .map((d) => (handlePreview?.id === d.id ? handlePreview : d))}
        draft={draft?.side === side ? draft : undefined}
        band={band && band.owner === active && active?.side===side && !handlePreview ? band : undefined}
        selected={selected}
        placing={placing}
        placingPosition={tool === 'position' && !picker && !configuring}
        onPositionPreview={setDragged}
        locked={doc.locked || !!replay || (journal && !book.ready)}
        lockedIds={locked.values}
        magnet={magnet}
        onView={(view) => patch({ views: linked(side, view) })}
        onCursor={setCursor}
        onPlace={(p) => place(side, p)}
        onConfirm={confirmCursor}
        onSelect={setSelected}
        onEdit={edit}
        onExpand={
          journal || picker
            ? undefined
            : () => {
                setExpanded(expanded === side ? undefined : side)
                setCursor(undefined)
              }
        }
        onReset={() => reset(side)}
      />
    )
  }
  function selectTool(next: Tool) {
    cancel()
    if (journal && next !== 'pointer') {
      if (replay) {notify('최근을 눌러 복기를 마친 뒤 작도해 주세요.');return}
      if (!page.layers.drawings) page.setLayer('drawings', true)
    }
    if (doc.locked && next !== 'pointer') {
      notify('작도 잠금을 먼저 해제해주세요.')
      return
    }
    if (next !== tool) {
      setTool(next)
      if (next !== 'pointer' && cursor?.touch && !handlePreview) setCursor(cursor)
    }
  }
  function magnetMenu(value: MagnetMode) {
    patch({ magnet: value })
    setMenu(undefined)
  }
  const incomplete = feed.status === 'gap' || feed.status === 'offline'
  const linkControls = setup?.mode === 'map' ? (
    <nav className="linkbar" aria-label="프랙탈 기준점">
      <strong className="anchor-title">프랙탈</strong>
      <div className="group mode">
        {[2, 3, 4].map((count) => (
          <button
            key={count}
            aria-pressed={setup.count === count}
            disabled={count <= setup.fixed ||
              (count > setup.count && setup.points[1].length > setup.fixed)}
            onClick={() => {
              const points = pair((s) => setup.points[s].slice(0, count))
              updateSetup({ ...setup, count, points })
            }}
          >
            {anchorNames[count - 1]}까지
          </button>
        ))}
      </div>
      <button aria-label="기준점 설정 취소" onClick={cancel}><X /></button>
    </nav>
  ) : (
    <nav className="linkbar" aria-label="차트 연결">
      <div className="group mode">
        {keyList(modes).map((m) => {
          const [Icon, title] = modes[m]
          return (
            <button
              key={m}
              aria-pressed={(setup?.mode ?? mode) === m}
              onClick={() => {
                if (m === 'free') activate(m)
                else if (m === mode || setup) startSetup(m)
                else activate(m)
              }}
            >
              <Icon />
              {title}
            </button>
          )
        })}
      </div>
      <span className="separator" />
      <button
        className="anchors"
        title="기준점 설정"
        aria-label="기준점 설정"
        onClick={() => setMenu('mapping')}
      >
        <Anchor />
        <span>기준점</span>
      </button>
      <button
        aria-label="과거 종가 겹쳐 보기"
        title="과거 종가 겹쳐 보기"
        aria-pressed={doc.ghost}
        onClick={() => {
          if (mode === 'free') {
            setMenu('mapping')
            return
          }
          patch({ ghost: !doc.ghost })
        }}
      >
        <Layers2 />
      </button>
      <button aria-label="전체 구간으로 초기화" title="전체 구간으로 초기화" onClick={() => reset()}>
        <RotateCcw />
        <span className="wide">전체</span>
      </button>
    </nav>
  )
  return (
    <main className={'desk '+(journal?'journal':'cycle')}>
      <header>
        <div className="desk-switch" role="group" aria-label="차트 탭">
          <button aria-pressed={!journal} disabled={!!picker} onClick={()=>changeDesk(false)}><Layers/>프랙탈</button>
          <button aria-pressed={journal} disabled={!!picker} onClick={()=>changeDesk(true)}><NotebookPen/>매매일지</button>
        </div>
        <div className="brand">
          <div className="coin">₿</div>
          <div>
            <h1>
              BTCUSDT<span>.P</span>
            </h1>
            <small>BINANCE · 무기한</small>
          </div>
        </div>
        <div className="quote">
          <b>{recent ? price(recent.c) : '—'}</b>
          {recent && (
            <span className={change >= 0 ? 'green' : 'red'}>
              {percent(change)}
              <small> 1D</small>
            </span>
          )}
        </div>
        <button
          className={'status ' + feed.status}
          onClick={() => setMenu('connection')}
          aria-label={'시세 ' + states[feed.status]}
        >
          <i />
          {states[feed.status]}
        </button>
        {exchangeEnabled ? <ExchangeSummary view={exchange} open={gateOpen} toggle={openGate}
          disabled={!!picker || (!dock.wide && (placing || !!handlePreview))} /> : <div className="spacer" />}
        <button
          className="header-action plan-open"
          title={journal?'매매일지 패널':'시나리오'}
          aria-label={journal?'매매일지 패널':'시나리오'}
          disabled={!!picker || (!dock.wide && (placing || !!handlePreview))}
          aria-expanded={journal ? showBook : (dock.wide ? dock.open && !gateOpen : scenarios)}
          onClick={openPlans}
        >
          {journal?<BookOpen/>:<Waypoints />}
          <span>{journal?'일지':'시나리오'}</span>
          {!journal && shown.length > 0 && <b>{shown.length}</b>}
        </button>
        <button
          disabled={!!picker}
          className={'header-action ' + (conflict ? 'red' : shared ? 'room-active' : '')}
          data-room={
            shared
              ? conflict
                ? 'conflict'
                : status === '공유 저장 완료'
                  ? 'ok'
                  : 'wait'
              : undefined
          }
          title="설정"
          aria-label="설정"
          onClick={() => setMenu('settings')}
        >
          <Settings2 />
        </button>
        <button
          className="header-action screen"
          title="전체화면"
          aria-label="전체화면"
          onClick={toggleFullscreen}
        >
          {fullscreen ? <Minimize /> : <Maximize />}
        </button>
      </header>
      <nav className="intervals" aria-label="시간 간격">
        <div className="group periods">
          {(journal?keyList(periods):keyList(cyclePeriods)).map((p) => (
            <button key={p} aria-pressed={period === p} onClick={() => changePeriod(p)}>
              {p}
            </button>
          ))}
        </div>
        <span className="separator" />
        <button
          aria-label="선 차트"
          title="캔들 / 선 전환"
          onClick={() => patch({ lineMode: !doc.lineMode })}
          aria-pressed={doc.lineMode}
        >
          {doc.lineMode ? <ChartLine /> : <ChartCandlestick />}
        </button>
        <button
          aria-label="거래량"
          title="거래량"
          onClick={() => patch({ volume: !doc.volume })}
          aria-pressed={doc.volume}
        >
          <ChartColumn />
        </button>
        <button
          className="wide"
          aria-label="수익률 축"
          title="수익률 축"
          onClick={() => patch({ percent: !doc.percent })}
          aria-pressed={doc.percent}
        >
          <Percent />
        </button>
        <div className="spacer" />
        <span className="timezone wide">UTC</span>
        {!journal && <button
          aria-label="차트 배치 변경"
          title="차트 배치 변경"
          onClick={() => patch({ columns: !doc.columns })}
        >
          {doc.columns ? <Rows2 /> : <Columns2 />}
        </button>}
      </nav>
      <div className={'workbench'+(split?' split':'')+(!dock.wide && showBook?' j-stack':'')}>
      <div className="chart-region">
      <div className={'stage ' + (doc.columns && expanded === undefined ? 'columns' : '')}>
        {doc.columns && expanded === undefined && linkControls}
        <div className="charts">
          {panel(0)}
          {!doc.columns && expanded === undefined && linkControls}
          {panel(1)}
        </div>
        {!feed.data.length && (
          <div className="loading">
            {feed.status === 'loading' ? (
              <>
                <RefreshCw className="spin" /> BTCUSDT 시세 불러오는 중
              </>
            ) : (
              <button onClick={() => setReload(reload + 1)}>
                <RefreshCw />
                시세 다시 불러오기
              </button>
            )}
          </div>
        )}
      </div>
      {journal && <JournalBar state={page} go={go} now={toLive}>
        <VolumeControls layers={volumeLayers} />
      </JournalBar>}
      {incomplete && (
        <button className="warning" onClick={() => setMenu('connection')}>
          {feed.status === 'gap' ? '일부 봉 누락' : '실시간 연결 끊김'} ·{' '}
          {recent
            ? date(recent.t) + ' ' + new Date(recent.t).toISOString().slice(11, 16) + ' UTC 기준'
            : '다시 연결'}
          <RefreshCw />
        </button>
      )}
      {tickets.some(t => t.protected === false || t.status === 'unknown') &&
        <button className="gt-alert" onClick={openGate}>Gate 주문 또는 TP·SL 보호 미확인 · 계좌 확인</button>}
      {draft?.tool === 'position' && draft.points.length === 2 && <PositionSummary drawing={draft} />}
      {active?.tool==='position' && !doc.locked && !replay &&
        <PositionSummary drawing={handlePreview ?? (dragged?.id === active.id ? dragged : active)} />}
      <footer>
        {picker ? (
          <div className="context tip sc-picker">
            <span>
              {picker.label}
              {picker.multiple ? ' ' + picker.points.length + '점' : ''}
            </span>
            <button
              title="최근 봉과 미래 여백 보기"
              onClick={() => {
                const span = step * 90
                const view = { center: Date.now() - span * 0.1, span }
                patch({ views: linked(1, view) })
                setCursor(undefined)
              }}
            >
              최근
            </button>
            {picker.multiple && (
              <button
                aria-label="이전 경로점"
                disabled={!picker.points.length}
                onClick={() => {
                  pick({ ...picker, points: picker.points.slice(0, -1) })
                  setCursor(undefined)
                }}
              >
                <Undo2 />
              </button>
            )}
            {cursor?.touch && (
              <button className="confirm-point" onClick={confirmCursor}>
                점 찍기
              </button>
            )}
            {picker.multiple && (
              <button disabled={picker.points.length < 2} onClick={() => finishPick(picker.points)}>
                완료
              </button>
            )}
            <button aria-label="가격 선택 취소" onClick={() => finishPick()}>
              <X />
            </button>
          </div>
        ) : placing || handlePreview ? (
          <div className="context tip">
            <span>
              {handlePreview
                ? '끝점 조정'
                : setup
                  ? markerNames[expected] + ' · ' + anchorNames[setup.points[expected].length] + '점'
                  : tool==='position' ? (draft?.points.length === 2
                    ? draft.points[1].p < draft.points[0].p ? '롱 · ' : '숏 · '
                    : '포지션 · ') + positionLabels[draft?.points.length ?? 0] +
                    ' (' + ((draft?.points.length ?? 0)+1) + '/3)'
                  : tools[tool][1] + ' · ' + 'ABC'[draft?.points.length ?? 0] + '점'}
            </span>
            {tool==='position' && draft && <button aria-label="이전 가격" onClick={()=>{
              setDraft(draft.points.length===1 ? undefined : {...draft,points:draft.points.slice(0,-1)})
              setCursor(undefined)
            }}><ArrowLeft/></button>}
            {setup && setup.points[0].length > setup.fixed && (
              <button
                aria-label="이전 점"
                onClick={() => {
                  const points = pair((s) => setup.points[s].slice())
                  points[points[1].length > setup.fixed ? 1 : 0].pop()
                  updateSetup({ ...setup, points })
                  setCursor(undefined)
                }}
              >
                <ArrowLeft />
              </button>
            )}
            {cursor?.touch && (
              <button className="confirm-point" onClick={confirmCursor}>
                <Check />
                {handlePreview ? '수정 완료' : '점 찍기'}
              </button>
            )}
            <button aria-label="취소" onClick={() => (handlePreview ? setCursor(undefined) : cancel())}>
              <X />
            </button>
          </div>
        ) : active && !doc.locked ? (
          <div className={'context ' + active.tool + '-actions'}>
            <strong>{tools[active.tool][1]}</strong>
            {active.tool==='position' ? <>
              <button aria-label="포지션 설정" title="가격 · 레버리지 · 리스크 설정" className="pos-config" onClick={()=>setPositionEditor({item:active,saving:false})}>
                <Settings2/><span>{active.risk!.leverage}× · {active.risk!.percent ? active.risk!.percent+'%' : +active.risk!.budget.toFixed(4)+' USDT'}</span>
              </button>
              {active.side === 1 && !replay && <button className="gt-open" disabled={!!dragged || !!handlePreview}
                onClick={() => setOrderTicket({ drawing:active, existing:activeOrder, journal, period })}>
                {activeOrder ? 'Gate 관리' : 'Gate 주문'}
              </button>}
              <button aria-label="포지션 계획 저장" onClick={()=>setPositionEditor({item:active,saving:true})}><BookmarkPlus/>계획 저장</button>
              <button aria-label="포지션 미체결·폐기 복기" className="pos-missed" onClick={()=>reviewPosition(active)}><BookOpen/><span>미체결 </span>복기</button>
              <button aria-label="포지션 추가" onClick={()=>selectTool('position')}><ChartNoAxesCombined/>추가</button>
            </> : <button aria-label={tools[active.tool][1] + (active.tool === 'box' ? ' 색상과 글씨' : ' 색상')}
              onClick={() => openEditor(active)}>
              <Palette style={{ color: drawingColor(active) }} />
              {active.tool === 'box' ? '색상·글씨' : '색상'}
            </button>}
            {active.tool === 'fib' && (
              <>
                <button aria-label="피보나치 과거 통계" onClick={() => openResearch(true)}>
                  <ChartColumn />
                  연구
                </button>
                <button onClick={() => edit({ ...active, flip: !active.flip })} aria-label="피보나치 반전">
                  <FlipVertical2 />
                  반전
                </button>
              </>
            )}
            {active.tool !== 'position' && <button
              aria-label={tools[active.tool][1] + (active.tool === 'horizontal' ? ' 양쪽 연장' : ' 오른쪽 연장')}
              title={active.tool === 'horizontal' ? '양쪽 연장 · 끄면 기준점 오른쪽만 표시' : '오른쪽 연장'}
              aria-pressed={extended(active)}
              onClick={() => edit(toggleExtension(active))}
            >
              <MoveRight /><span>{active.tool === 'horizontal' && <span className="extend-both">양쪽 </span>}연장</span>
            </button>}
            {mode === 'map' && active.tool !== 'position' && (
              <button onClick={() => copy(active)} aria-label="대응 위치에 복사">
                <Copy />
                복사
              </button>
            )}
            <button
              className="red"
              aria-label="선택 작도 삭제"
              onClick={() => {
                commit(drawings.filter((d) => d.id !== selected))
                cancel()
              }}
            >
              <Trash2 />
            </button>
            <button onClick={cancel} aria-label="선택 해제">
              <Check />
            </button>
          </div>
        ) : (
          <div className="toolList">
            {keyList(tools).map((k) => {
              const [Icon, title] = tools[k]
              return (
                <button
                  key={k}
                  title={title}
                  aria-label={title}
                  aria-pressed={tool === k && !setup}
                  onClick={() => selectTool(k)}
                >
                  <Icon />
                  <span>{title}</span>
                  <small>{k === 'fib' ? '피보' : k === 'channel' ? '채널' : title}</small>
                </button>
              )
            })}
          </div>
        )}
        <span className="separator" />
        <button
          className="magnet"
          aria-label="자석 설정"
          title={magnets[magnet]}
          aria-pressed={magnet !== 'off'}
          onClick={() => setMenu('magnet')}
        >
          <Magnet />
          <span>{magnet === 'off' ? '자석' : magnets[magnet]}</span>
          <small>{magnet === 'off' ? '꺼짐' : magnet === 'weak' ? '약자석' : '강자석'}</small>
          <ChevronDown size={12} />
        </button>
        {!picker && (
          <>
            <button
              className="layer-button" aria-label="작도 관리" title="작도 관리"
              onClick={() => { cancel(); manage(true) }}>
              <Layers /><small>관리</small>
            </button>
            <button
              className="lock"
              title="작도 잠금"
              aria-label="작도 잠금"
              aria-pressed={doc.locked}
              onClick={() => {
                cancel()
                patch({ locked: !doc.locked })
              }}
            >
              {doc.locked ? <Lock /> : <Unlock />}
            </button>
            <span className="separator" />
            <button
              className="undo"
              disabled={!history.length && !draft && !setup}
              title="실행 취소"
              aria-label="실행 취소"
              onClick={() => undo()}
            >
              <Undo2 />
              <small>취소</small>
            </button>
            <button
              className="undo"
              disabled={!redo.length}
              title="다시 실행"
              aria-label="다시 실행"
              onClick={() => undo(true)}
            >
              <Redo2 />
              <small>다시</small>
            </button>
          </>
        )}
      </footer>
      </div>
      {split && <DockDivider {...dock} />}
      {missedEdit && <MissedEditor item={missedEdit.seed} close={()=>setMissedEdit(undefined)} save={saveMissed}
        stale={!book.ready || book.conflict || conflict ||
          !same(book.items.find(i=>i.id===missedEdit.seed.id),missedEdit.original) ||
          book.items.some(i=>i.planId===missedEdit.seed.id) ||
          (!!missedEdit.drawing && !same(drawings.find(d=>d.id===missedEdit.drawing!.id),missedEdit.drawing))} />}
      {orderTicket && <GateTicket selection={orderTicket} data={rawExchange.data}
        current={drawings.find(d => d.id === orderTicket.drawing?.id && d.side === 1)}
        conflict={!!conflict || !!replay || orderTicket.journal !== journal || doc.locked}
        binance={incomplete ? undefined : recent?.c} reload={rawExchange.reload}
        close={() => setOrderTicket(undefined)} />}
      {positionEditor && <PositionEditor drawing={positionEditor.item} saving={positionEditor.saving}
        account={exchange.data?.account} quote={recent?.c} ready={book.ready && !book.conflict}
        apply={applyPosition} close={()=>setPositionEditor(undefined)} />}
      {showBook && <JournalPanel journal={book} state={page} gate={exchange.data} go={go} drawPosition={startPosition}
        editMissed={item=>setMissedEdit({seed:item,original:item})}
        wide={dock.wide} ratio={dock.ratio} close={dock.wide?dock.toggle:()=>showJournal(false)}/>}
      {gateOpen && <GatePanel manage={existing=>setOrderTicket({existing,period,journal})} ranged={!!book.range.start} view={exchange} docked={dock.wide} ratio={dock.ratio}
        close={() => { showGate(false); if (dock.wide) dock.toggle() }} />}
      {!journal && (scenarios || dock.wide) && (
        <ScenarioPanel
          docked={dock.wide}
          hiddenDock={dock.wide && (!dock.open || gateOpen)}
          ratio={dock.ratio}
          onEditorChange={showScenarios}
          shared={shared}
          status={status}
          conflict={conflict}
          plans={plans}
          drawings={drawings}
          hidden={doc.hiddenPlans ?? []}
          muted={!!doc.hidePlans}
          visible={(hiddenPlans, hidePlans) => {
            highlight(undefined)
            patch({ hiddenPlans, hidePlans })
          }}
          save={(plans) => patch({ plans })}
          focus={focusPlan}
          fractal={
            transform(anchors, 0, 'map') ? { anchors, anchorRange: doc.anchorRange } : undefined
          }
          pick={startPick}
          picking={!!picker}
          close={dock.wide ? dock.toggle : () => showScenarios(false)}
        />
      )}
      </div>
      {message && (
        <div role="status" className="toast">
          {message}
        </div>
      )}
      {research && active?.tool==='fib' && !doc.locked && <FibResearch d={active} drawings={drawings}
        close={()=>openResearch(false)} show={showBand} current={band} />}
      {manager && <DrawingManager drawings={drawings} locked={locked} hidden={hidden}
        globalLock={doc.locked} shared={shared} close={() => manage(false)}
        name={tool => tools[tool][1]} remove={item => commit(drawings.filter(d => d.id !== item.id))}
        edit={item => {
          manage(false)
          if (item!=='all' && item.tool==='position') {
            if (replay) return notify('최근 차트에서 편집해 주세요.')
            setSelected(item.id)
            setPositionEditor({item,saving:false})
          } else openEditor(item)
        }} />}
      {drawingEditor && !doc.locked && <DrawingEditor
        locked={locked.values}
        initial={drawingEditor} name={drawingEditor === 'all' ? '박스' : tools[drawingEditor.tool][1]} drawings={drawings} bars={feed.data}
        close={() => openEditor(undefined)}
        save={(next) => {
          commit(next)
          if (!next.some(d => d.id === selected)) setSelected(undefined)
          openEditor(undefined)
        }} />}
      {menu && (
        <div className="backdrop" onClick={() => setMenu(undefined)}>
          <section
            className="sheet"
            role="dialog"
            aria-modal="true"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="sheetHead">
              <h2>
                {
                  {
                    settings: shared?'공유 차트 설정':'차트 설정',
                    sharing: '비공개 작도 공유',
                    magnet: '자석 강도',
                    clear: '작도 전체 삭제',
                    mapping: '기준점 설정',
                    connection: '시세 연결',
                  }[menu]
                }
              </h2>
              <button onClick={() => setMenu(undefined)} aria-label="닫기">
                <X />
              </button>
            </div>
            {menu === 'magnet' &&
              keyList(magnets).map((key) => (
                <button
                  className="option"
                  key={key}
                  aria-pressed={magnet === key}
                  onClick={() => magnetMenu(key)}
                >
                  <span>
                    {magnets[key]}
                    <small>
                      {
                        {
                          off: '터치한 위치에 그대로 표시',
                          weak: '10px 안에서 봉 가격에 흡착 · 포지션은 피보나치 선 오른쪽 끝도 포함',
                          strong: '가까운 봉의 시가·고가·저가·종가에 항상 흡착',
                        }[key]
                      }
                    </small>
                  </span>
                  {magnet === key && <Check />}
                </button>
              ))}
            {menu === 'mapping' && (
              <>
                <button className="option" onClick={() => startSetup('sync')}>
                  <Link2 />
                  <span>
                    동기화<small>각 차트에 한 점 · 같은 시간 간격으로 이동</small>
                  </span>
                  <ChevronRight />
                </button>
                <button className="option" onClick={() => startSetup('map')}>
                  <ScanLine />
                  <span>
                    프랙탈 새로 설정<small>과거부터 B·C·D 중 원하는 점까지 찍고 현재도 같은 순서로 찍어요.</small>
                  </span>
                  <ChevronRight />
                </button>
                {anchors[0].length >= 2 && anchors[0].length < anchorNames.length && (
                  <button className="option" onClick={() => startSetup('map', true)}>
                    <Anchor />
                    <span>
                      {anchorNames[anchors[0].length]}점 이어 찍기
                      <small>저장한 {anchorNames.slice(0, anchors[0].length)} 기준점을 유지해요.</small>
                    </span>
                    <ChevronRight />
                  </button>
                )}
                {anchors[0].length > 2 && (
                  <div className="anchor-ranges" role="group" aria-label="비교 구간">
                    <strong>비교 구간</strong>
                    {anchorRanges(anchors[0].length).map(([from, to]) => (
                      <button
                        key={from + '-' + to}
                        aria-pressed={mode === 'map' && from === (range?.[0] ?? 0) &&
                          to === (range?.[1] ?? anchors[0].length - 1)}
                        onClick={() => activate('map', { anchors, anchorRange: [from, to] })}
                      >
                        {anchorNames.slice(from, to + 1)}
                      </button>
                    ))}
                  </div>
                )}
                {anchors[0].map((_, i) => (
                  <div className="anchor-pair" key={i}>
                    <strong>{anchorNames[i]}</strong>
                    {anchors.map((a, side) => (
                      <span key={side}>
                        {markerNames[side]} {date(a[i].t)}
                        <b>{price(a[i].p)}</b>
                      </span>
                    ))}
                  </div>
                ))}
                {anchors[0].length > 0 && (
                  <button
                    className="option"
                    onClick={() => {
                      cancel()
                      patch({
                        mode: 'free',
                        anchors: [[], []],
                        anchorRange: undefined,
                        ghost: false,
                        views: pair((s) => ({ ...views[s], scale: undefined })),
                      })
                    }}
                  >
                    기준점 지우기
                  </button>
                )}
              </>
            )}
            {menu === 'sharing' && <Sharing key={incoming} incoming={incoming} status={status} count={count} hasItems={!journal && !!drawings.length}
              focus={()=>{
                cancel()
                const last=drawings.at(-1)!
                setExpanded(undefined)
                const next=pair(s=>fullView(s,periods['4H']))
                next[last.side]=focusView([last],last.side)!
                patch({mode:'free',ghost:false,period:'4H',views:next})
                setSelected(last.id)
              }}
              add={()=>{
                if(journal) return notify('프랙탈 탭에서 개인 작도를 복사해 주세요.')
                const ids=new Set(drawings.map(d=>d.id))
                const extra=personalDrawings().filter(d=>!ids.has(d.id))
                if(extra.length)commit([...drawings,...extra])
                cancel()
                notify(extra.length+'개를 공유 차트에 복사했어요.')
              }}
            />}
            {menu === 'settings' && (
              <>
                <button className="option" onClick={()=>setMenu('sharing')}>
                  <Cloud/><span>비공개 작도 공유<small>{shared?status+' · '+count+'/'+ROOM_CAPACITY+' 연결':'개인 차트 · 다른 기기와 연결'}</small></span><ChevronRight/>
                </button>
                <button className="option" onClick={() => { cancel(); manage(true) }}>
                  <Layers/><span>작도 관리<small>표시 · 개별 잠금 · 박스 편집 · 삭제</small></span><ChevronRight/>
                </button>
                <JournalRangeSettings key={JSON.stringify(book.range.start)} journal={book} />
                <VolumeControls layers={volumeLayers} settings />
                <button className="option" onClick={() => patch({ percent: !doc.percent })}>
                  <Percent />
                  <span>
                    수익률 축<small>선택 구간의 첫 기준점 또는 사이클 첫 시가 대비</small>
                  </span>
                  {doc.percent && <Check />}
                </button>
                <button
                  className="option"
                  onClick={() => {
                    cancel()
                    patch({ locked: !doc.locked })
                  }}
                >
                  <Lock />
                  <span>작도 잠금</span>
                  {doc.locked && <Check />}
                </button>
                <button className="option" onClick={() => setMenu('magnet')}>
                  <Magnet />
                  <span>{magnets[magnet]}</span>
                  <ChevronRight />
                </button>
                <button
                  className="option red"
                  disabled={!drawings.length || doc.locked || drawings.some(d => locked.has(d.id))}
                  onClick={() => setMenu('clear')}
                >
                  <Trash2 />
                  <span>{journal?'일지 작도 전체 삭제':shared?'공유 작도 전체 삭제':'작도 전체 삭제'} ({drawings.length})</span>
                </button>
                <div className="option">
                  <Cloud />
                  <span>
                    {shared?'공유 차트':status}
                    <small>시각과 1D 등락률은 UTC 기준</small>
                  </span>
                </div>
                {conflict && (
                  <>
                    <button className="option" onClick={() => choose('remote')}>
                      {shared ? '충돌 항목은 공유 저장본 유지' : '서버 저장본 불러오기'}
                    </button>
                    <button className="option" onClick={() => choose('local')}>
                      {shared ? '충돌 항목은 내 버전 유지' : '이 기기 저장본으로 서버 갱신'}
                    </button>
                  </>
                )}
                <p>
                  과거 차트는 2022.11.07 주봉을 끝까지 포함합니다. 시간봉에서는 11월 13일까지 볼 수
                  있어요.
                </p>
                <p>
                  차트를 탭하면 십자선이 나타납니다. 차트 어디서든 드래그해 조정하고 다시 탭하면 십자선이
                  닫힙니다. 작도 중에는 탭하거나 ‘점 찍기’를 눌러 위치를 확정하세요.
                </p>
                <p>
                  두 손가락으로 확대 · 작도 선택 후 끝점을 탭해 수정 · 가격축을 끌어 배율 조절 · 두 번
                  탭해 초기화
                </p>
              </>
            )}
            {menu === 'clear' && (
              <>
                <p>{journal?'매매일지 차트의':shared?'모든 연결 기기에 반영돼요. 공유 차트의':'두 차트의'} 작도 {drawings.length}개를 모두 지울까요?</p>
                <button
                  className="option red"
                  onClick={() => {
                    commit([])
                    cancel()
                  }}
                >
                  모두 삭제
                </button>
              </>
            )}
            {menu === 'connection' && (
              <>
                <div className="option">
                  <Diamond />
                  <span>
                    Binance BTCUSDT 무기한
                    <small>
                      {states[feed.status]} · {step<HOUR?period:'1H'} {feed.data.length.toLocaleString()}개
                    </small>
                  </span>
                </div>
                <p>
                  {feed.lastUpdate
                    ? '마지막 시세 수신 ' + new Date(feed.lastUpdate).toLocaleString('ko-KR')
                    : '최근 실시간 시세를 기다리는 중입니다.'}
                </p>
                <button
                  className="option"
                  onClick={() => {
                    setReload(reload + 1)
                    setMenu(undefined)
                  }}
                >
                  <RefreshCw /> 다시 연결
                </button>
              </>
            )}
          </section>
        </div>
      )}
    </main>
  )
}
