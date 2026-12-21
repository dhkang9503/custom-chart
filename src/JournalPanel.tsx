import { sizeTicket } from './ticket.ts'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  ArrowLeft,
  BookOpen,
  CalendarRange,
  ChevronDown,
  ChartNoAxesCombined,
  ChevronRight,
  Eye,
  EyeOff,
  PanelRightClose,
  Trash2,
  X,
} from 'lucide-react'
import { MissedAnalysis, MissedSummary } from './MissedReview.tsx'
import { PositionRisk } from './PositionRisk.tsx'
import { exitReview } from './positionReview.ts'
import {
  currentRecord,
  isPaperTrade,
  isTrade,
  localStamp,
  metrics,
  phaseTime,
  planOf,
  reviewDrawings,
  setupOptions,
  sideName,
  stages,
  startAt,
  type JournalItem,
  type Stage,
} from './journal.ts'
import { DAY, money, price, type Drawing } from './model.ts'
import { useLocalList } from './preferences.ts'
import { sizePlan, projectedPnl, type RiskPlan } from './risk.ts'
import type { ExchangeSnapshot } from './exchange.ts'
import type { Journal } from './useJournal.ts'
import type { Guides } from './TradeOverlay.tsx'

const pages = { plan: '진입 근거', review: '복기', stats: '통계' }
const layerNames = { drawings: '작도', fills: '체결', prices: 'TP/SL' }
type JournalLayer = keyof typeof layerNames
type Page = keyof typeof pages
const keys = <T extends object>(obj: T) => Object.keys(obj) as (keyof T)[]
const tone = (n: number) => (n >= 0 ? 'green' : 'red')
const paperLabel = (i: JournalItem) => i.closed
  ? i.paperExit === 'TP' ? '익절' : i.paperExit === 'SL' ? '손절' : '종료'
  : i.paperSince && !i.openedAt ? '진입 대기' : '보유 중'
const stageList = (i: JournalItem): Stage[] => i.missed ? ['entry','exit','holding'] : keys(stages)
const stageName = (i: JournalItem, stage: Stage) =>
  i.missed ? (stage==='entry' ? '계획' : stage==='holding' ? '이후' : i.missed.kind==='폐기'?'폐기':'취소') : stages[stage]
const canReview = (i: JournalItem, stage: Stage) =>
  i.missed ? (stage!=='entry' || !!i.missed.since) :
  stage === 'exit'
    ? !!i.closed
    : i.closed
      ? !!(i.openedAt || i.closed.openedAt)
      : stage === 'entry' || isTrade(i) || !!(i.paper && i.openedAt)
const amount = (n: number) => (n > 0 ? '+' : '') + money(n)
const fmt = (n?: number | null) => (n ? price(n) : '—')
const caption = (i: JournalItem, items: JournalItem[]) =>
  i.title ||
  planOf(i, items).title ||
  sideName(i.side) +
    ' · ' +
    (i.missed ? i.missed.kind+' 시나리오' : i.paper ? '모의매매' : i.closed ? '종료 거래' : i.observed ? 'Gate 포지션' : '매매 계획')

export function useJournalPage(j: Journal, gate?: ExchangeSnapshot) {
  const [page, setPage] = useState<Page>('plan')
  const [id, select] = useState('')
  const [phase, setPhase] = useState<Stage>()
  const [filter, filterBy] = useState('')
  const [paper, simulate] = useState(false)
  const [missed, viewMissed] = useState(false)
  const hidden = useLocalList<JournalLayer>('journal')
  const layers = {
    drawings: !hidden.has('drawings'),
    fills: !hidden.has('fills'),
    prices: !hidden.has('prices'),
  }
  const setLayer = (key: JournalLayer, visible: boolean) => hidden.change([key], !visible)
  const [includeExecutionBar, setIncludeExecutionBar] = useState(true)
  const [holdAt, setHold] = useState(0)
  const [overlay, setOverlay] = useState<boolean>()
  const items = [...j.range.items].sort((a, b) => (b.missed?.at ?? b.closed?.at ?? b.created) - (a.missed?.at ?? a.closed?.at ?? a.created))
  const current = gate && currentRecord(items, gate)
  const item = items.find((i) => i.id === id)
  // A paper trade can also disappear after deletion on a different device.
  useEffect(() => {
    if (id && !item && j.ready) {
      select('')
      setPhase(undefined)
      setHold(0)
    }
  }, [id, item, j.ready])
  const source = item && planOf(item, items)
  const canOverlay = !!item && !item.paper && isTrade(item)
  const includeCurrent = canOverlay && (overlay ?? (phase === 'exit' || phase === 'holding'))
  const drawings = phase ? reviewDrawings(source?.snapshot ?? item?.snapshot ?? [], j.doc.drawings, includeCurrent)
    : j.doc.drawings
  const execution = !!item && (isTrade(item) || !!(item.paper && item.openedAt)) && (phase === 'entry' || phase === 'exit')
  const includeBar = execution && includeExecutionBar
  const replay = phase && item ? phaseTime(item, phase, Date.now(), holdAt) : undefined
  function live() {
    setPhase(undefined)
    setOverlay(undefined)
    setHold(0)
  }
  function show(p: Page, i?: JournalItem) {
    setPage(p)
    select(i?.id ?? '')
    live()
  }
  function markers(visible: Drawing[], editingPosition: boolean): Guides | undefined {
    if (!item || !source || (!phase && (isTrade(item) || item.missed))) return
    const plan = source.plan
    if (!phase && plan && !item.paper && layers.drawings && (editingPosition || visible.some(d =>
      d.tool === 'position' && d.points[0].p === plan.entry &&
      d.points[1].p === plan.target && d.points[2].p === plan.stop
    ))) return
    const o = item.observed,
      h = item.closed
    const at = startAt(item)
    const result = phase === 'exit' ? exitReview(item) : undefined
    const entry =
      phase === 'exit'
        ? (h?.entryPrice ?? o?.entry ?? plan?.entry)
        : (o?.entry ?? plan?.entry ?? h?.entryPrice)
    const points: NonNullable<Guides['points']> = []
    if (layers.fills && (isTrade(item) || item.paper)) {
      if (entry && (item.openedAt || h?.openedAt))
        points.push({ name: '진입', p: entry, t: at })
      const final = item.paper ? h?.exitPrice : item.finalExit?.price
      if (phase === 'exit' && h && final) points.push({ name: '종료', t: item.finalExit?.at ?? h.at, p: final })
    }
    return {
      levels: {
        // A plan or simulated entry is a price reference even when fills are hidden.
        entry: item.paper || !isTrade(item) || layers.fills ? (entry ?? undefined) : undefined,
        ...(layers.prices && (result?.levels ?? { stop: o?.stop ?? plan?.stop, target: o?.target ?? plan?.target })),
      },
      labels: item.missed ? {entry:'계획 진입',stop:'손절',target:'익절'} : result?.labels,
      positionId: item.missed ? item.snapshot?.find(d=>d.tool==='position')?.id : undefined,
      points,
    }
  }
  return {
    page,
    show,
    item,
    items,
    current,
    source,
    filter,
    filterBy,
    paper,
    simulate,
    missed,
    viewMissed,
    phase,
    setPhase,
    live,
    replay,
    execution,
    includeBar,
    drawings,
    canOverlay,
    includeCurrent,
    setOverlay,
    setIncludeExecutionBar,
    layers,
    setLayer,
    markers,
    setHold,
  }
}
type PageState = ReturnType<typeof useJournalPage>
export type Replay = (i: JournalItem, phase: Stage, at?: number) => void

export function JournalBar({ state, go, now, children }: {
  state: PageState
  go: Replay
  now: () => void
  children: ReactNode
}) {
  const { item, phase, layers, setLayer } = state
  const selectedTime = (s: Stage) => (s === phase ? state.replay : undefined)
  return (
    <div className="j-time">
      {item && (
        <>
          {stageList(item).map((s) => (
            <button
              key={s}
              aria-pressed={phase === s}
              disabled={!canReview(item, s)}
              onClick={() => go(item, s, selectedTime(s))}
            >
              {stageName(item,s)}
              <small>
                {(item.missed ? !canReview(item,s) : s === 'exit' && !item.closed) ? '' : localStamp(selectedTime(s) ?? phaseTime(item, s)).slice(-5)}
              </small>
            </button>
          ))}
          <span className="separator" />
        </>
      )}
      <button onClick={now} aria-pressed={!phase}>
        최근
      </button>
      <div className="spacer" />
      {keys(layerNames).map((k) => (
        <button key={k} aria-pressed={layers[k]} onClick={() => setLayer(k, !layers[k])}>
          {layers[k] ? <Eye /> : <EyeOff />}
          {layerNames[k]}
        </button>
      ))}
      {children}
    </div>
  )
}

function JournalGroup({
  title,
  action,
  children,
}: {
  title?: string
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="j-group" aria-label={title}>
      {title && (
        <div className="j-row j-group-title">
          <h3>{title}</h3>
          {action}
        </div>
      )}
      <div className="j-group-body">{children}</div>
    </section>
  )
}

export function JournalRangeSettings({ journal: j }: { journal: Journal }) {
  const { trades, first, start } = j.range
  const [open, expand] = useState(false)
  const [id, select] = useState('')
  const [include, setInclude] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  if (!trades.length && !start) return null
  const anchor = trades.findIndex(i => i.id === id)
  const selected = id ? trades.slice(0, anchor + Number(include)) : trades
  const pnl = selected.reduce((sum, i) => sum + i.closed.pnl, 0)
  const caption = !start ? '전체 기간' : first
    ? localStamp(startAt(first)) + ' ' + sideName(first.side) + '부터'
    : '다음 종료 거래부터'
  function toggle() {
    select(first?.id ?? '')
    setInclude(true)
    setError('')
    expand(!open)
  }
  async function apply() {
    setSaving(true)
    const message = await j.setGateStart(id ? { id, include } : undefined)
    setSaving(false)
    if (message) return setError(message)
    expand(false)
  }
  return (
    <div className="j-side j-range">
      <button className="j-range-toggle" aria-expanded={open} disabled={saving} onClick={toggle}>
        <CalendarRange size={15}/>매매일지 집계 시작
        <b>{caption}</b><ChevronDown size={14}/>
      </button>
      {open && <div className="j-range-form">
        <label>기준 거래 · 종료 시각 (KST)
          <select aria-label="기준 거래" value={id} disabled={saving}
            onChange={e => { select(e.target.value); setError('') }}>
            <option value="">{start ? '전체 기간으로 복원' : '전체 기간'}</option>
            {trades.map(i => (
              <option key={i.id} value={i.id}>
                {localStamp(i.closed.at)} · {sideName(i.side)} · {amount(i.closed.pnl)} USDT
              </option>
            ))}
          </select>
        </label>
        {id && <div className="j-chips">
          <button aria-pressed={include} disabled={saving} onClick={() => setInclude(true)}>이 거래부터</button>
          <button aria-pressed={!include} disabled={saving} onClick={() => setInclude(false)}>다음 거래부터</button>
        </div>}
        {(!start || id) && <div className="j-row" aria-live="polite">
          <span>종료 {selected.length}건</span>
          <b className={tone(pnl)}>{amount(pnl)} USDT</b>
        </div>}
        <small>이전 거래는 일지와 통계, 차트 체결 표시, Gate 내역에서 숨겨요. 전체 기간을 선택하면 다시 보여요.{j.shared && ' 연결 기기에 함께 적용돼요.'}</small>
        {error && <small role="alert">{error}</small>}
        <div className="j-row">
          <button className="j-link" onClick={toggle} disabled={saving}>취소</button>
          <button className="j-primary" onClick={apply} disabled={saving || j.conflict || (!!id && anchor < 0)}>
            {saving ? '저장 중' : '적용'}
          </button>
        </div>
      </div>}
    </div>
  )
}

type Props = {
  journal: Journal
  state: PageState
  gate?: ExchangeSnapshot
  go: Replay
  close: () => void
  wide: boolean
  ratio?: number
  editMissed: (item:JournalItem)=>void
  drawPosition: (plan?: RiskPlan) => void
}
export function JournalPanel({ journal: j, state: s, gate, go, close, wide, ratio, drawPosition, editMissed }: Props) {
  const { items, current, item, page, show } = s
  const plans = items.filter((i) => !i.missed && !isTrade(i) && !items.some((t) => t.planId === i.id))
  const missedItems = items.filter(i=>i.missed)
  const completed = page === 'plan'
    ? items.filter(i => i.closed && !i.paper)
    : items.filter(i => i.closed && !!i.paper === s.paper)
  const live = items.filter((i) => !i.closed && i.observed)
  const activeFilter = completed.some((i) => tagsOf(i, items).includes(s.filter)) ? s.filter : ''
  const [archived, archive] = useState(false)
  const choose = (i: JournalItem) => {
    show(i.closed || i.missed ? 'review' : 'plan', i)
    if (i.paper) { s.viewMissed(false); s.simulate(true) }
    if (i.closed || i.missed) {
      s.viewMissed(!!i.missed)
      if (!i.missed) s.simulate(!!i.paper)
      go(i, 'exit')
    }
  }
  const row = (i: JournalItem) => (
    <button className="j-card" key={i.id} onClick={() => choose(i)}>
      <span>
        <strong>{caption(i, items)}</strong>
        <small>
          {localStamp(i.missed?.at ?? i.closed?.at ?? i.paperSince ?? i.created)} · {sideName(i.side)} ·{' '}
          {i.missed ? i.missed.kind : i.paper
            ? '모의 · ' + paperLabel(i)
            : i.closed
              ? 'Gate'
              : i === current
                ? '보유 중'
                : i.observed
                  ? '동기화 확인'
                  : '계획'}
        </small>
      </span>
      {i.missed && i.plan ? (
        <b className="j-amber">{fmt(i.plan.entry)}</b>
      ) : i.closed ? (
        <b className={tone(i.closed.pnl)}>{amount(i.closed.pnl)}</b>
      ) : i === current && gate?.position ? (
        <b className={tone(gate.position.unrealizedPnl)}>{amount(gate.position.unrealizedPnl)}</b>
      ) : (
        <b>{fmt(i.plan?.entry ?? i.observed?.entry)}</b>
      )}
      <ChevronRight />
    </button>
  )
  return (
    <aside
      className="j-side sc-docked"
      aria-label="매매일지 패널"
      style={wide && ratio ? { width: ratio * 100 + '%' } : undefined}
    >
      <div className="j-head">
        <BookOpen />
        <h2>매매일지</h2>
        <span className="spacer" />
        <small role="status">{j.status}</small>
        <button aria-label="일지 닫기" onClick={close}>
          {wide ? <PanelRightClose /> : <X />}
        </button>
      </div>
      {j.conflict && (
        <div className="j-row">
          <button onClick={() => j.choose('remote')}>공유 버전 유지</button>
          <button onClick={() => j.choose('local')}>내 수정 유지</button>
        </div>
      )}
      <div className="j-tabs">
        {keys(pages).map((p) => (
          <button
            key={p}
            aria-pressed={page === p}
            onClick={() =>
              show(p, p !== 'stats' && item && !item.missed && (p === 'plan' || isTrade(item)) ? item : undefined)
            }
          >
            {pages[p]}
          </button>
        ))}
      </div>
      <div className="j-scroll" key={page + (item?.id ?? '')}>
        {!j.ready ? (
          <p className="j-hint">{j.status}</p>
        ) : item ? (
          <Detail key={item.id} {...{ item, j, s, gate, go, plans, drawPosition, editMissed }} />
        ) : page === 'plan' ? (
          <>
            <JournalGroup title="현재 포지션" action={<small>Gate · {gate?.orderEnabled ? '실주문 사용' : '조회 전용'}</small>}>
              {live.map(row)}
              {!live.length && (
                <p className="j-hint">
                  {gate ? '보유 중인 BTCUSDT 포지션이 없어요.' : 'Gate 연결 시 진입과 종료 내역이 표시돼요.'}
                </p>
              )}
            </JournalGroup>
            <JournalGroup
              title="매매 계획"
              action={
                <button className="j-link" onClick={() => archive(!archived)}>
                  {archived ? '진행 중 보기' : '보관함'}
                </button>
              }
            >
              {plans.filter((i) => !!i.archived === archived).map(row)}
              {!plans.some((i) => !!i.archived === archived) && (
                <p className="j-hint">
                  {archived
                    ? '보관된 계획이 없어요.'
                    : '진입 전 가격과 손실 한도를 정해 두면 체결 후 비교할 수 있어요.'}
                </p>
              )}
              <button className="j-primary" onClick={() => drawPosition()}>
                <ChartNoAxesCombined />포지션 작도
              </button>
            </JournalGroup>
            {!!completed.length && (
              <JournalGroup
                title="최근 종료"
                action={
                  <button className="j-link" onClick={() => {s.viewMissed(false); s.simulate(false); s.filterBy(''); show('review')}}>
                    전체 보기
                  </button>
                }
              >
                {completed.slice(0, 3).map(row)}
              </JournalGroup>
            )}
          </>
        ) : (
          <>
            <div className="j-chips j-scopes">
              {['Gate 실거래','모의매매','미체결·폐기'].map((label,k)=>(
                <button key={label} aria-pressed={s.missed ? k===2 : k===Number(s.paper)}
                  onClick={()=>{s.viewMissed(k===2); if(k!==2)s.simulate(k===1);s.filterBy('')}}>{label}</button>
              ))}
            </div>
            {s.missed ? <>
              <JournalGroup title={`미체결·폐기 ${missedItems.length}건`} action={<small>거래 통계 제외</small>}>
                {page==='stats' && <MissedSummary items={missedItems}/>}
                {missedItems.map(row)}
                {!missedItems.length && <p className="j-hint">차트에서 포지션을 선택하고 하단의 ‘복기’를 누르세요. 저장한 매매 계획에서도 기록할 수 있어요.</p>}
              </JournalGroup>
              <button className="j-primary" onClick={()=>drawPosition()}><ChartNoAxesCombined/>포지션 작도</button>
            </> : <>
            {s.paper && plans.some(i => i.paper && !i.archived) && (
              <JournalGroup title="진행 중인 모의매매">
                {plans.filter(i => i.paper && !i.archived).map(row)}
              </JournalGroup>
            )}
            <Stats items={completed} all={items} state={s} importIssue={j.importIssue} />
            <JournalGroup title={(activeFilter || '전체') + ' 종료 내역'}>
              {completed.filter((i) => !activeFilter || tagsOf(i, items).includes(activeFilter)).map(row)}
              {!completed.length && <div className="j-hint">종료된 거래가 없어요.</div>}
            </JournalGroup>
            </>}
          </>
        )}
      </div>
    </aside>
  )
}

function tagsOf(i: JournalItem, all: JournalItem[]) {
  return i.tags ?? planOf(i, all).tags ?? []
}
function Stats({
  items,
  all,
  state: s,
  importIssue,
}: {
  items: JournalItem[]
  all: JournalItem[]
  state: PageState
  importIssue: boolean
}) {
  // Include linked drafts for risk lookup, never include them as trades.
  const tags = [...new Set(items.flatMap((i) => tagsOf(i, all)))]
  const filter = tags.includes(s.filter) ? s.filter : ''
  const included = items.filter((i) => !filter || tagsOf(i, all).includes(filter))
  const summary = metrics([...included, ...all.filter((i) => !isTrade(i))])
  return (
    <>
      <JournalGroup title={`종료 거래 ${summary.n}건`} action={<small>수수료·펀딩 반영</small>}>
        {importIssue && !s.paper && <small>전체 내역 조회 지연 · 저장된 거래와 최근 동기화 내역 기준</small>}

        <div className="j-chips">
          {['', ...tags].map((t) => (
            <button key={t} aria-pressed={filter === t} onClick={() => s.filterBy(t)}>
              {t || '전체'}
            </button>
          ))}
        </div>
      </JournalGroup>
      {s.page === 'stats' && (
        <>
          <JournalGroup title="거래 성과">
            <div className="j-banner">
              <div>
                <small>순손익 · USDT</small>
                <strong className={tone(summary.pnl)}>{amount(summary.pnl)}</strong>
              </div>
              <div>
                <small>승률</small>
                <strong>{summary.n ? money(summary.win) + '%' : '—'}</strong>
              </div>
            </div>
            <div className="j-info">
              <p>
                거래당 평균<b>{money(summary.average)}</b>
              </p>
              <p>
                거래 수수료 / 펀딩
                <b>
                  {money(summary.fees)} / {amount(summary.funding)}
                </b>
              </p>
              <p>
                계획 준수
                <b>{summary.rated ? summary.kept + ' / 평가한 ' + summary.rated + '건' : '평가 전'}</b>
              </p>
              <p>
                평균 실현 손익비 · 계획 연결 {summary.measured}건
                <b>{summary.measured ? money(summary.meanR) + 'R' : '—'}</b>
              </p>
            </div>
          </JournalGroup>
          {!!tags.length && (
            <JournalGroup title="진입 유형별 순손익">
              {tags.map((t) => {
                const v = metrics(items.filter((i) => tagsOf(i, all).includes(t)))
                return (
                  <button className="j-card" key={t} onClick={() => s.filterBy(t)}>
                    <span>
                      {t} · {v.n}건
                    </span>
                    <b className={tone(v.pnl)}>{amount(v.pnl)}</b>
                    <ChevronRight />
                  </button>
                )
              })}
              <small>한 거래에 여러 유형을 붙이면 각 유형에 포함돼요.</small>
            </JournalGroup>
          )}
        </>
      )}
    </>
  )
}

type DetailProps = {
  j: Journal
  s: PageState
  gate?: ExchangeSnapshot
  item: JournalItem
  go: Replay
  plans: JournalItem[]
  drawPosition: Props['drawPosition']
  editMissed: Props['editMissed']
}
function PaperDelete({ item, j, cancel }: { item: JournalItem; j: Journal; cancel: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const [waiting, wait] = useState(false)
  const [error, report] = useState('')
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return (
    <dialog className="box-editor j-paper-delete" ref={ref} aria-labelledby="paper-question"
      onKeyDown={e => e.stopPropagation()}
      onCancel={e => { e.preventDefault(); if (!waiting) cancel() }}>
      <h2 id="paper-question">모의매매를 삭제할까요?</h2>
      <strong>{localStamp(startAt(item))} KST · {sideName(item.side)} · 진입 {fmt(item.plan?.entry)}</strong>
      <p>{j.shared ? '같은 방의 모든 기기에서' : '이 브라우저에서'} 이 모의매매의 계획과 메모, 복기 기록이 함께 삭제돼요. 되돌릴 수 없어요.</p>
      {error && <p role="alert" className="red">{error}</p>}
      <div className="box-save">
        <button disabled={waiting} onClick={cancel}>취소</button>
        <button disabled={waiting || j.conflict} className="j-confirm-delete" onClick={async () => {
          wait(true)
          const message = await j.removePaper(item)
          if (message) {
            report(message)
            wait(false)
          }
        }}>{waiting ? '삭제 중…' : '삭제 확인'}</button>
      </div>
    </dialog>
  )
}
function Detail({ j, s, gate, item: i, go, plans, drawPosition, editMissed }: DetailProps) {
  const source = planOf(i, s.items)
  const plan = source.plan
  const r = plan && (i.gateOrderId && !i.planId ? sizeTicket(plan) : sizePlan(plan))
  const h = i.closed
  const pos = i === s.current ? gate?.position : undefined
  const [exit, exitPrice] = useState('')
  const [custom, tag] = useState('')
  const [link, choose] = useState('')
  const [deleting, confirmDelete] = useState<JournalItem>()
  const save = (patch: Partial<JournalItem>) => j.save({ ...i, ...patch })
  const result = i.paper && plan && projectedPnl(plan, Number(exit))
  const tags = tagsOf(i, s.items)
  const actual = h?.entryPrice ?? pos?.entryPrice ?? i.observed?.entry
  const review = exitReview(i)
  const quantity = i.finalExit?.quantity ?? h?.quantity ?? pos?.quantity ?? i.observed?.quantity
  const options = plans.filter((p) => !p.paper && !p.archived && p.side === i.side)
  const sequence = s.items.filter(
    (t) => t.closed && !!t.paper === !!i.paper && (!s.filter || tagsOf(t, s.items).includes(s.filter)),
  )
  const index = sequence.indexOf(i)
  const visit = (other: JournalItem) => {
    s.show('review', other)
    go(other, 'exit')
  }
  const watch = j.paperStatus?.find(w => w.id === i.id)
  const start = startAt(i)
  const sliderStart = i.missed?.at ?? start
  const end = i.missed ? Math.min(Date.now(),i.missed.at+DAY) : h?.at ?? Date.now()
  const fields = (
    key: 'thesis' | 'invalidation' | 'memo' | 'lesson' | 'review',
    label: string,
    hint: string,
  ) => (
    <label>
      {label}
      <textarea
        rows={key === 'thesis' || key === 'review' ? 3 : 2}
        value={i[key] ?? ''}
        placeholder={hint}
        maxLength={4000}
        onChange={(e) => save({ [key]: e.target.value })}
      />
    </label>
  )
  const change = (t: string) =>
    save({ tags: tags.includes(t) ? tags.filter((a) => a !== t) : [...tags, t].slice(0, 25) })
  const linkedPlan = isTrade(i) && !i.paper && i.planId && (
    <>
      {source !== i && source.thesis && <div className="j-hint">계획 근거 · {source.thesis}</div>}
      {source !== i && source.invalidation && <div className="j-hint">계획 무효화 · {source.invalidation}</div>}
      <button className="j-link" onClick={() => save({ planId: undefined })}>
        계획 연결 해제
      </button>
    </>
  )
  return (
    <>
      <div className="j-row">
        <button className="j-link" onClick={() => s.show(s.page)}>
          <ArrowLeft />
          목록
        </button>
        <small>
          {i.missed?.kind ?? (i.paper ? '모의' : isTrade(i) ? 'Gate' : '계획')} · {localStamp(i.missed?.at ?? start)} KST
        </small>
        {i.missed && <button className="j-link" onClick={()=>editMissed(i)}>기록 수정</button>}
        {isPaperTrade(i) && (
          <button className="j-link j-delete" aria-label="모의매매 삭제" disabled={j.conflict}
            onClick={() => confirmDelete(i)}><Trash2 />삭제</button>
        )}
      </div>
      {deleting && <PaperDelete item={deleting} j={j} cancel={() => confirmDelete(undefined)} />}
      <JournalGroup>
        <div className="j-title">
          <b className={i.side === 'LONG' ? 'green' : 'red'}>{sideName(i.side)}</b>
          <input
            aria-label="기록 제목"
            maxLength={70}
            value={i.title ?? ''}
            placeholder={caption(i, s.items)}
            onChange={(e) => save({ title: e.target.value })}
          />
        </div>
        {i.paperSince && (
          <div className="j-info">
            <p>모의매매 · Binance BTCUSDT<b>{paperLabel(i)}</b></p>
            <p>등록<b>{localStamp(i.paperSince)} KST</b></p>
            {i.openedAt && <p>진입 체결<b>{localStamp(i.openedAt)} KST</b></p>}
            {h ? <p>종료<b>{localStamp(h.at)} KST</b></p> : <>
              <p>서버 자동 체결<b>{watch?.failed ? '시세 지연 · 재시도 중' : watch?.checkedAt ? '감시 중' : '준비 중'}</b></p>
              {watch?.checkedAt && <p>최근 확인<b>{fmt(watch.price)} · {new Date(watch.checkedAt+9*3600000).toISOString().slice(11,19)} KST</b></p>}
              <small>브라우저를 닫아도 서버에서 진입가와 익절·손절가 도달 여부를 확인해요.</small>
            </>}
          </div>
        )}
        {i.missed && <div className="j-hint">
          <small>{i.period} · {i.missed.since ? localStamp(i.missed.since)+' → ' : ''}{localStamp(i.missed.at)} KST</small>
          {i.missed.reason || '기록 수정에서 취소 또는 폐기 사유를 남겨 주세요.'}
        </div>}
        {h && (
          <div className="j-banner">
            <div>
              <small>순손익 · USDT</small>
              <strong className={tone(h.pnl)}>{amount(h.pnl)}</strong>
            </div>
            <div>
              <small>보유 시간</small>
              <strong>
                {i.openedAt || i.paper ? Math.max(0, Math.round((end - start) / 60000)) + '분' : '—'}
              </strong>
            </div>
          </div>
        )}
        {isTrade(i) && (
          <div className="j-info">
            <p>
              {pos ? '평단' : i.finalExit ? '평단 → 최종 체결가' : review ? '평단 → 평균 종료가' : '평단 → 종료가'}
              <b>
                {fmt(actual)}{!pos && ' → ' + fmt(review?.price ?? h?.exitPrice)}
              </b>
            </p>
            <p>
              {i.finalExit ? '최종 체결 수량' : '체결 수량'}<b>{quantity ?? '—'} BTC</b>
            </p>
            {i.gateOrderId && i.plan && <>
              <p>Gate 작도 주문<b>#{i.gateOrderId}</b></p>
              <p>계획 진입 / SL / TP<b>{fmt(i.plan.entry)} / {fmt(i.plan.stop)} / {fmt(i.plan.target)}</b></p>
            </>}
            {review?.split && h && (
              <p>분할 포함 평균 · 합계<b>{fmt(h.exitPrice)} · {h.quantity} BTC</b></p>
            )}
            {pos && (
              <p>
                미실현 손익<b className={tone(pos.unrealizedPnl)}>{amount(pos.unrealizedPnl)}</b>
              </p>
            )}
            {h && (
              <p>
                수수료 / 펀딩
                <b>
                  {money(h.fee)} / {money(h.funding)}
                </b>
              </p>
            )}
            {pos && gate && !s.phase ? (
              <PositionRisk gate={gate} placement="journal" />
            ) : i.observed && (!review || s.phase === 'entry' || s.phase === 'holding') && (
              <p>
                처음 확인한 SL / TP
                <b>
                  {fmt(i.observed.stop)} / {fmt(i.observed.target)}
                </b>
              </p>
            )}
          </div>
        )}
        <div className="j-chips">
          {stageList(i).map((stage) => (
            <button
              key={stage}
              aria-pressed={s.phase === stage}
              disabled={!canReview(i, stage)}
              onClick={() => go(i, stage, s.phase === stage ? s.replay : undefined)}
            >
              {stage === 'entry' && !isTrade(i) && !i.openedAt ? '계획 당시' : stageName(i,stage) + ' 차트'}
            </button>
          ))}
        </div>
        {h && !canReview(i, 'entry') && <small>최초 체결 시각이 없어 종료 차트만 제공해요.</small>}
        {s.phase && (
          <div>
            {!i.missed && <div className="j-replay-mode">
              {s.execution && (
                <label className="j-check">
                  <input type="checkbox" checked={s.includeBar}
                    onChange={(e) => s.setIncludeExecutionBar(e.target.checked)} />
                  해당 봉 포함
                </label>
              )}
              {s.canOverlay && s.layers.drawings && (
                <label className="j-check">
                  <input type="checkbox" checked={s.includeCurrent}
                    onChange={(e) => s.setOverlay(e.target.checked)} />
                  현재 작도 함께 보기
                </label>
              )}
            </div>}
            <small className="j-foot">
              {localStamp(s.replay!)} KST ·{' '}
              {s.includeBar ? '체결 이후 같은 봉의 움직임까지 표시' : '이 시각까지 마감된 봉만 표시'}
              <br />
              Binance 봉 · {i.paper ? '모의 가격' : s.phase === 'exit' && review
                ? i.finalExit ? 'Gate 최종 종료 주문의 평균 체결가' : '최종 체결 미확인 · Gate 평균 종료가'
                : isTrade(i) ? 'Gate 평균 체결가' : '계획 가격'}
            </small>
          </div>
        )}
        {s.phase === 'holding' && end > sliderStart && (
          <input
            aria-label={i.missed?'종료 후 시점':'보유 시점'}
            type="range"
            min={sliderStart}
            max={end}
            step="any"
            value={s.replay}
            onChange={(e) => go(i, 'holding', Math.round(e.target.valueAsNumber))}
          />
        )}
      </JournalGroup>
      {plan && r && !('error' in r) ? (
        <JournalGroup
          title={`저장한 계획 · ${plan.leverage}×`}
          action={
            <button className="j-link" onClick={() => drawPosition(plan)}>
              포지션으로 열기
            </button>
          }
        >
          <div className="j-info">
            <p>
              진입가 · 수량
              <b>
                {fmt(plan.entry)} · {r.quantity} BTC
              </b>
            </p>
            <p>
              손절 / 익절
              <b>
                {fmt(plan.stop)} / {fmt(plan.target)}
              </b>
            </p>
            <p>
              한도 / 비용 포함 손실
              <b>
                {money(plan.budget)} / {money(r.loss)}
              </b>
            </p>
            <p>
              목표 순손익 / 손익비
              <b>
                {money(r.profit)} · 1 : {money(r.netR)}
              </b>
            </p>
            <p>
              초기증거금 / 필요 잔고
              <b>
                {money(r.initial)} / {money(r.orderCost)}
              </b>
            </p>
            {actual && (
              <p>
                평단 차이 · 실제 − 계획<b>{amount(actual - plan.entry)}</b>
              </p>
            )}
            {h && (
              <p>
                실제 순손익 ÷ 계획 손실<b className={tone(h.pnl)}>{money(h.pnl / r.loss)}R</b>
              </p>
            )}
          </div>
          {linkedPlan}
        </JournalGroup>
      ) : (
        linkedPlan && <JournalGroup title="계획 연결">{linkedPlan}</JournalGroup>
      )}
      {i.missed && <JournalGroup title="대기 구간과 종료 후 흐름">
        <MissedAnalysis item={i}/>
      </JournalGroup>}
      {isTrade(i) && !i.paper && !i.planId && !!options.length && (
        <JournalGroup title="계획 연결">
          <div className="j-linker">
            <select aria-label="저장한 계획 선택" value={link} onChange={(e) => choose(e.target.value)}>
              <option value="">저장한 계획 선택</option>
              {options.map((p) => (
                <option key={p.id} value={p.id}>
                  {localStamp(p.created)} · {caption(p, s.items)} · {fmt(p.plan?.entry)}
                </option>
              ))}
            </select>
            <button disabled={!options.some((p) => p.id === link)} onClick={() => save({ planId: link })}>
              연결
            </button>
          </div>
        </JournalGroup>
      )}
      {(s.page === 'plan' || i.missed) && (
        <>
          <JournalGroup>
            {fields('thesis', '진입 근거', '어떤 구간에서 무엇을 확인했나?')}
            {fields('invalidation', '무효화 조건', '어디를 넘으면 가설이 깨지는가?')}
            {i.missed ? fields('memo', '계획 메모', '주문 대기 중 변경한 내용과 이유') :
              fields('memo', '보유 중 메모', '추가 판단, 목표 변경과 이유')}
          </JournalGroup>
          <JournalGroup title="진입 유형">
            <div className="j-chips">
              {[...new Set([...setupOptions, ...tags])].map((t) => (
                <button key={t} aria-pressed={tags.includes(t)} onClick={() => change(t)}>
                  {t}
                </button>
              ))}
            </div>
            <form
              className="j-linker"
              onSubmit={(e) => {
                e.preventDefault()
                if (custom.trim() && !tags.includes(custom.trim())) change(custom.trim())
                tag('')
              }}
            >
              <input
                aria-label="새 유형"
                placeholder="직접 입력"
                maxLength={40}
                value={custom}
                onChange={(e) => tag(e.target.value)}
              />
              <button>추가</button>
            </form>
          </JournalGroup>
        </>
      )}
      {s.page === 'review' && (
        <>
          {!i.missed && <JournalGroup title="진입 근거">
            <div className="j-hint">
              {i.thesis || source.thesis || '진입 근거 탭에서 당시 판단을 적어 주세요.'}
              {i.invalidation && <p>무효화 · {i.invalidation}</p>}
              {i.memo && <p>보유 중 · {i.memo}</p>}
            </div>
          </JournalGroup>}
          <JournalGroup title="계획을 지켰나?">
            <div className="j-chips">
              {(['지켰다', '일부 변경', '이탈'] as const).map((v) => (
                <button
                  key={v}
                  aria-pressed={i.adherence === v}
                  onClick={() => save({ adherence: i.adherence === v ? undefined : v })}
                >
                  {v}
                </button>
              ))}
            </div>
            {fields('review', '가설 점검', '실제로 확인된 근거와 놓친 신호')}
            {fields('lesson', '다음 복기 질문', '같은 자리가 다시 오면 어떤 조건을 확인할까?')}
          </JournalGroup>
        </>
      )}
      {!isTrade(i) && !i.paper && !i.missed && plan &&
        <button className="j-primary" onClick={()=>editMissed(i)}><BookOpen/>미체결·폐기 복기로 이동</button>}
      {!isTrade(i) && !i.paper && !i.missed && (
        <div className="j-row">
          <button className="j-link" onClick={() => save({ archived: !i.archived })}>
            {i.archived ? '계획 복원' : '계획 보관'}
          </button>
          {!i.archived && (
            <button className="j-link" onClick={() => j.save({ ...i, paper: true, ...(j.paperStatus ? {paperSince:Date.now()} : {openedAt:Date.now()}) })}>
              모의매매로 전환
            </button>
          )}
        </div>
      )}
      {i.paper && !h && (!i.paperSince || i.openedAt) && plan && (
        <JournalGroup>
          <label>
            모의 종료가
            <input inputMode="decimal" value={exit} onChange={(e) => exitPrice(e.target.value)} />
          </label>
          <button
            className="j-primary"
            disabled={!result}
            onClick={() => {
              if (!result || !r || 'error' in r) return
              const closed = {
                id: i.id,
                at: Date.now(),
                openedAt: start,
                side: i.side,
                pnl: result.pnl,
                fee: -result.fee,
                funding: 0,
                entryPrice: plan.entry,
                exitPrice: Number(exit),
                quantity: r.quantity,
              }
              save({ closed })
              s.simulate(true)
              s.show('review', i)
            }}
          >
            모의 종료 {result && amount(result.pnl) + ' USDT'}
          </button>
        </JournalGroup>
      )}
      {h && sequence.length > 1 && index >= 0 && (
        <div className="j-row">
          <button
            className="j-link"
            disabled={!sequence[index + 1]}
            onClick={() => visit(sequence[index + 1])}
          >
            ← 이전 거래
          </button>
          <button
            className="j-link"
            disabled={!sequence[index - 1]}
            onClick={() => visit(sequence[index - 1])}
          >
            다음 거래 →
          </button>
        </div>
      )}
      <small className="j-foot">변경 내용 자동 저장 · {j.status}</small>
    </>
  )
}
