import { activeTrade, isLive, type Observation } from './watch.ts'
import { JournalRow } from './OrderPanel.tsx'
import { defaultRisk, orderPlan, validRisk } from './exchange.ts'
import { ExchangePanel, type ExchangeView } from './ExchangePanel.tsx'
import { probeMonitor } from './room.ts'
import { useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowDownRight,
  ArrowUpRight,
  Check,
  ChevronRight,
  PanelRightClose,
  Crosshair,
  Eye,
  EyeOff,
  GitBranch,
  MapPin,
  Plus,
  Route,
  ScanLine,
  Trash2,
  Waypoints,
  X,
} from 'lucide-react'
import {
  activeAnchors,
  anchorNames,
  periods,
  price,
  type Drawing,
  type Point,
  type Period,
} from './model.ts'
import {
  closed,
  reviewDue,
  drawingFractal,
  kst,
  metrics,
  parsePrice,
  problem,
  stages,
  validPlans,
  type Plan,
  type Fractal,
  type Trade,
  type Macro,
} from './scenario.ts'

export type PickTask = {
  label: string
  multiple: boolean
  points: Point[]
  done: (points: Point[]) => void
}
type Props = {
  exchange: ExchangeView
  docked: boolean
  hiddenDock: boolean
  ratio?: number
  onEditorChange: (open: boolean) => void
  plans: Plan[]
  records: Observation[]
  drawings: Drawing[]
  hidden: string[]
  muted: boolean
  visible: (hidden: string[], muted: boolean) => void
  save: (plans: Plan[]) => void
  focus: (p: Plan, applyMap?: boolean) => void
  close: () => void
  shared: boolean
  serverWatch?: boolean
  status: string
  conflict: boolean
  fractal?: Fractal
  picking: boolean
  pick: (task: PickTask) => void
  period: Period
}
type Editor = { kind: Plan['kind']; original?: Plan; parent?: string }
const money = (n: number) => price(n, Number.isInteger(n) ? 0 : 1)
const stamp = (v: number) => kst(v).slice(2).replace('T', ' ').replaceAll('-', '.')
const fmt = (v?: number) => (v === undefined ? '' : String(v))
const mapName = (f: Fractal) =>
  anchorNames.slice(f.anchorRange?.[0] ?? 0, (f.anchorRange?.[1] ?? f.anchors[0].length - 1) + 1)
const mapDescription = (f: Fractal) =>
  mapName(f) +
  ' · ' +
  activeAnchors(f.anchors, f.anchorRange)[1]
    .map((p) => money(p.p))
    .join(' → ')
const visibility = (hide: boolean) => (hide ? <EyeOff /> : <Eye />)
const rightSide = (trade: Trade) => (trade.side === 'LONG' ? 'green' : 'red')
const cancelRule = (t: Trade) => (t.cancel ? money(t.cancel) + ' ' + t.trigger : '없음')
function Ratio({ trade: t }: { trade: Trade }) {
  const { entry, ratio, gainPct, lossPct } = metrics(t)
  return (
    <div className="sc-ratio">
      <div>
        <small>{t.avg ? '예상 평단' : '구간 중간값'}</small>
        <b>{money(entry)}</b>
      </div>
      <div>
        <small>목표 / 손절 폭</small>
        <b>
          <span className="green">{gainPct.toFixed(2)}%</span> /{' '}
          <span className="red">{lossPct.toFixed(2)}%</span>
        </b>
      </div>
      <div>
        <small>예상 손익비</small>
        <b>1 : {ratio.toFixed(2)}</b>
      </div>
    </div>
  )
}
function EditorForm({
  ctx,
  editor,
  back,
  openGate,
  commit,
}: {
  ctx: Props
  editor: Editor
  back: () => void
  openGate: () => void
  commit: (p: Plan, remove?: boolean) => string
}) {
  const { original: o, kind } = editor
  const m = o?.kind === 'macro' ? o : undefined
  const t = o?.kind === 'trade' ? o : undefined
  const fromFibs = kind === 'macro' ? drawingFractal(ctx.drawings) : undefined
  const macro = kind === 'macro'
  const initialRisk = t?.risk ?? ctx.exchange.data?.risk?.percent ??
    (!ctx.shared || ctx.exchange.issue ? defaultRisk : undefined)
  const [fields, set] = useState({
    title: o?.title ?? '',
    period: o?.period ?? (macro ? '1W' : ['1D', '1W'].includes(ctx.period) ? '4H' : ctx.period),
    reason: o?.reason ?? '',
    invalid: m?.invalid ?? '',
    support: m?.support.join(' ') ?? '',
    resistance: m?.resistance.join(' ') ?? '',
    parent: t?.parent ?? editor.parent ?? '',
    side: t?.side ?? 'SHORT',
    stage: t?.stage ?? '대기',
    review: t?.review ?? '',
    low: fmt(t?.low),
    high: fmt(t?.high),
    tp: fmt(t?.tp),
    sl: fmt(t?.sl),
    cancel: fmt(t?.cancel),
    trigger: t?.trigger ?? '이하',
    deadline: t?.deadline ? kst(t.deadline) : '',
    avg: fmt(t?.avg),
    risk: fmt(initialRisk),
  })
  // An editor can open before the first account snapshot. Never replace a
  // value the trader has already typed with a later poll from another device.
  const [awaitingRisk, waitRisk] = useState(!fields.risk)
  useLayoutEffect(() => {
    if (awaitingRisk && initialRisk !== undefined) {
      set((old) => ({ ...old, risk: fmt(initialRisk) }))
      waitRisk(false)
    }
  }, [awaitingRisk, initialRisk])
  const [path, setPath] = useState<Point[]>(m?.path ?? [])
  const [fractal, attach] = useState(m?.fractal)
  const [error, report] = useState('')
  const [removing, confirm] = useState(false)
  const [id] = useState(() => o?.id ?? crypto.randomUUID())
  const [created] = useState(() => o?.created ?? Date.now())
  const change = (k: keyof typeof fields, v: string) => {
    if (k === 'risk') waitRisk(false)
    set((old) => ({ ...old, [k]: v }))
    report('')
  }
  const bind = (k: keyof typeof fields) => ({
    value: fields[k],
    onChange: (e: { target: { value: string } }) => change(k, e.target.value),
  })
  const many = (s: string) =>
    s.trim()
      ? s
          .trim()
          .split(/[\s;]+/)
          .map(parsePrice)
      : []
  const optional = (s: string) => (s.trim() ? parsePrice(s) : undefined)
  const common = {
    id,
    created,
    updated: Date.now(),
    title: fields.title.trim(),
    reason: fields.reason.trim(),
    period: fields.period as Period,
  }
  const plan: Plan = macro
    ? {
        ...common,
        kind: 'macro',
        invalid: fields.invalid.trim(),
        path,
        fractal,
        support: many(fields.support),
        resistance: many(fields.resistance),
        archived: m?.archived ?? false,
      }
    : {
        ...common,
        kind: 'trade',
        side: fields.side,
        low: parsePrice(fields.low),
        high: parsePrice(fields.high),
        tp: parsePrice(fields.tp),
        sl: parsePrice(fields.sl),
        parent: fields.parent,
        cancel: optional(fields.cancel),
        avg: optional(fields.avg),
        trigger: fields.trigger,
        deadline: fields.deadline ? Date.parse(fields.deadline + '+09:00') : undefined,
        risk: parsePrice(fields.risk),
        stage: fields.stage,
        review: fields.review.trim(),
      }
  const ready =
    plan.kind === 'trade' && !problem({ ...plan, title: '미리보기', cancel: plan.cancel ?? 1 })
  const priceField = (
    k: 'low' | 'high' | 'tp' | 'sl' | 'avg' | 'cancel' | 'support' | 'resistance',
    label: string,
    placeholder = '가격 입력',
  ) => {
    const list = k === 'support' || k === 'resistance'
    return (
      <div className={'sc-field sc-' + k}>
        <label htmlFor={'sc-' + k}>{label}</label>
        <div className="sc-money">
          <input
            id={'sc-' + k}
            {...bind(k)}
            placeholder={placeholder}
            inputMode={list ? 'text' : 'decimal'}
            maxLength={list ? 140 : 18}
          />
          <button
            type="button"
            aria-label={label + ' 차트에서 찍기'}
            title="현재 차트에서 가격 찍기"
            onClick={() =>
              ctx.pick({
                label,
                multiple: false,
                points: [],
                done: ([v]) => {
                  const value = String(+v.p.toFixed(1))
                  change(k, list ? (fields[k] + ' ' + value).trim() : value)
                },
              })
            }
          >
            <Crosshair />
          </button>
        </div>
      </div>
    )
  }
  function submit(gate = false) {
    if (plan.kind === 'trade' && plan.stage === '대기' && !validRisk(plan.risk)) {
      report('시드 리스크를 0.1~5% 범위에서 입력해 주세요.')
      return
    }
    const issue = problem(plan)
    if (issue) {
      report(issue)
      return
    }
    const now = Date.now()
    const error = commit({ ...plan, created: o?.created ?? now, updated: now })
    report(error)
    if (!error && gate) openGate()
  }
  const parents = ctx.plans.filter(
    (p): p is Macro => p.kind === 'macro' && (!p.archived || p.id === fields.parent),
  )
  return (
    <form
      className="sc-form"
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
    >
      <div className="sc-scroll">
        {!macro && (
          <label>
            연결할 전체 시나리오
            <select {...bind('parent')}>
              <option value="">독립 단기 시나리오</option>
              {parents.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.title}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="sc-row sc-name">
          <label>
            이름
            <input
              {...bind('title')}
              placeholder={macro ? '예시 · 2022년 하락 후 반등' : '예시 · 1차 되돌림 숏'}
              maxLength={50}
            />
          </label>
          <label>
            기준 봉
            <select {...bind('period')}>
              {Object.keys(periods).map((p) => (
                <option key={p}>{p}</option>
              ))}
            </select>
          </label>
        </div>
        {macro ? (
          <>
            <div className="sc-block">
              <div className="sc-line">
                <b>
                  <ScanLine />
                  프랙탈 기준점
                </b>
                {ctx.fractal && (
                  <button type="button" onClick={() => attach(ctx.fractal)}>
                    {fractal ? '현재 값으로 교체' : '현재 기준점 담기'}
                  </button>
                )}
                {fractal && (
                  <button type="button" onClick={() => attach(undefined)}>
                    빼기
                  </button>
                )}
              </div>
              {fromFibs && (
                <button type="button" className="sc-map" onClick={() => attach(fromFibs)}>
                  피보나치 작도에서 ABC 담기
                </button>
              )}
              {fractal ? (
                <p>
                  과거 ·{' '}
                  {activeAnchors(fractal.anchors, fractal.anchorRange)[0]
                    .map((v) => money(v.p))
                    .join(' → ')}
                  <br />
                  현재 · {mapDescription(fractal)}
                  <br />두 사이클의 기준점이 시나리오에 저장돼요.
                </p>
              ) : (
                <p>
                  {ctx.fractal
                    ? '저장하면 다른 기기에서도 이 프랙탈을 열 수 있어요.'
                    : '차트에서 프랙탈 기준점을 설정한 뒤 여기에 담을 수 있어요.'}
                </p>
              )}
            </div>
            <div className="sc-block">
              <div className="sc-line">
                <b>
                  <Route />
                  예상 경로 {path.length ? path.length + '점' : ''}
                </b>
                <button
                  type="button"
                  onClick={() =>
                    ctx.pick({ label: '예상 경로', multiple: true, points: path, done: setPath })
                  }
                >
                  <Crosshair />
                  {path.length ? '경로 편집' : '차트에서 그리기'}
                </button>
                {path.length > 0 && (
                  <button type="button" onClick={() => setPath([])}>
                    지우기
                  </button>
                )}
              </div>
              <p>
                {path.length
                  ? path.map((v) => money(v.p)).join(' → ')
                  : '현재 사이클에서 시간 순으로 2~24점을 찍으면 보라색 점선으로 이어져요.'}
              </p>
            </div>
            <div className="sc-row">
              {priceField('support', '지지선', '선택')}
              {priceField('resistance', '저항선', '선택')}
            </div>
            <p className="sc-tip">가격은 공백으로 구분하거나 조준점 버튼으로 추가해요.</p>
            <label>
              무효화 조건
              <textarea
                {...bind('invalid')}
                placeholder="이 관점을 폐기할 가격이나 조건"
                maxLength={800}
              />
            </label>
          </>
        ) : (
          <>
            <div className="sc-row">
              <div className="sc-field">
                <span>방향</span>
                <div className="sc-switch">
                  {(['LONG', 'SHORT'] as const).map((side) => (
                    <button
                      type="button"
                      key={side}
                      className={side}
                      aria-pressed={fields.side === side}
                      onClick={() => change('side', side)}
                    >
                      {side === 'LONG' ? '롱' : '숏'}
                    </button>
                  ))}
                </div>
              </div>
              <label>
                진행 상태
                <select {...bind('stage')}>
                  {stages.map((v) => (
                    <option key={v}>{v}</option>
                  ))}
                </select>
              </label>
            </div>
            <div className="sc-row">
              {priceField('low', '매집 하단')}
              {priceField('high', '매집 상단')}
            </div>
            <div className="sc-row">
              {priceField('tp', '익절가')}
              {priceField('sl', '손절가')}
            </div>
            <div className="sc-row">
              {priceField('avg', '예상 평단', '자동 · 중간값')}
              <label>
                시드 리스크 (%)
                <input
                  {...bind('risk')}
                  inputMode="decimal"
                  placeholder="0.1~5"
                  maxLength={8}
                  disabled={ctx.records.some((r) => r.id === t?.id && r.executing)}
                />
              </label>
            </div>
            {ready && (
              <>
                <Ratio trade={plan as Trade} />
                <p className="sc-tip">가격 변동 기준 · 수수료, 펀딩비, 슬리피지 제외</p>
              </>
            )}
            <div className="sc-block">
              <div className="sc-line">
                <b>미체결 시 폐기</b>
                <small>바이낸스 선물 1분봉</small>
              </div>
              <div className="sc-row sc-rule">
                {priceField('cancel', '폐기 가격', '선택')}
                <label>
                  도달 조건
                  <select {...bind('trigger')}>
                    <option>이하</option>
                    <option>이상</option>
                  </select>
                </label>
              </div>
              <p>
                매집 구간보다 폐기 가격에 먼저 닿으면 자동 폐기해요. 매집 구간에 먼저 닿으면 체결
                확인을 기다려요. Gate 실행 시 실제 체결 전까지 폐기선을 감시하고 연결된 주문을
                취소해요.
              </p>
            </div>
            <div className="sc-block sc-reminder">
              <label>
                재검토 기한 (한국 시간)
                <input type="datetime-local" {...bind('deadline')} />
              </label>
              <p>대기 중 기한이 지나면 ‘재검토 필요’로 표시하고 가격 감시는 계속해요.</p>
            </div>
          </>
        )}
        <label>
          {macro ? '시나리오 근거' : '진입 근거'}
          <textarea
            {...bind('reason')}
            maxLength={800}
            placeholder={macro ? '프랙탈의 유사점이나 다른 점' : '피보나치, 지지·저항 등'}
          />
        </label>
        {!macro && (
          <label>
            복기 메모
            <textarea
              {...bind('review')}
              maxLength={800}
              placeholder="체결 결과와 다음에 참고할 점"
            />
          </label>
        )}
        {o && !removing && (
          <button type="button" className="red sc-remove" onClick={() => confirm(true)}>
            <Trash2 />
            시나리오 삭제
          </button>
        )}
      </div>
      <div className="sc-bottom">
        {error && (
          <p className="sc-error" role="alert">
            {error}
          </p>
        )}
        {removing && o ? (
          <>
            <p>
              {ctx.shared ? '연결된 모든 기기에서 ' : ''}‘{o.title}’을 삭제할까요?
            </p>
            <div className="sc-actions">
              <button
                type="button"
                onClick={() => {
                  confirm(false)
                  report('')
                }}
              >
                돌아가기
              </button>
              <button type="button" className="red" onClick={() => report(commit(o, true))}>
                삭제 확인
              </button>
            </div>
          </>
        ) : (
          <div className="sc-actions">
            <button type="button" onClick={back}>
              취소
            </button>
            {!macro &&
              fields.stage === '대기' &&
              ctx.exchange.data?.canTrade &&
              !ctx.exchange.data.trading?.active && (
                <button
                  type="button"
                  className="sc-add"
                  disabled={ctx.conflict}
                  onClick={() => submit(true)}
                >
                  저장 후 주문 설정
                </button>
              )}
            <button className="sc-primary" type="submit" disabled={ctx.conflict}>
              <Check />
              {o ? '수정 저장' : '시나리오 저장'}
            </button>
          </div>
        )}
      </div>
    </form>
  )
}

export default function ScenarioPanel(ctx: Props) {
  const { plans, hidden, muted, visible, focus } = ctx
  const live = activeTrade(plans)
  const latestAuto = ctx.records
    .filter((v) => v.ended && (v.cause === '폐기선 도달' || v.cause === '기한 만료'))
    .sort((a, b) => b.ended! - a.ended!)[0]
  const [probe, setProbe] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  const [editor, edit] = useState<Editor>()
  const [archive, showArchive] = useState(false)
  const [gateTab, showGate] = useState(false)
  const gate = gateTab && ctx.exchange.status !== 'off'
  const [error, report] = useState('')
  useLayoutEffect(() => {
    const el = dialog.current!
    // Keep the same editor mounted when rotating and when picking a chart price.
    if (ctx.docked) el.open = !ctx.hiddenDock
    else if (!ctx.picking) el.showModal()
    return () => el.close()
  }, [ctx.docked, ctx.hiddenDock, ctx.picking])
  function open(next?: Editor) {
    report('')
    if (ctx.docked) ctx.onEditorChange(!!next)
    edit(next)
  }
  function back() {
    if (editor) open()
    else ctx.close()
  }
  function update(p: Plan, remove = false, old = editor?.original): string {
    if (ctx.conflict) return '설정에서 동시 수정 충돌을 먼저 해결해 주세요.'
    const found = plans.find((v) => v.id === p.id)
    if (JSON.stringify(found) !== JSON.stringify(old))
      return '다른 기기에서 변경했어요. 목록에서 다시 열어 주세요.'
    if (
      p.kind === 'trade' &&
      found?.kind === 'trade' &&
      ctx.records.some((r) => r.id === p.id && r.executing) &&
      (remove || JSON.stringify(orderPlan(found)) !== JSON.stringify(orderPlan(p)))
    )
      return 'Gate 주문 진행 중이에요. 주문 변경은 Gate 탭을 이용하세요.'
    if (p.kind === 'macro') {
      const children = plans.filter((v) => v.kind === 'trade' && v.parent === p.id)
      if (remove && children.length) return '연결된 단기 시나리오의 연결을 먼저 해제해 주세요.'
      if (p.archived && children.some((v) => !closed(v)))
        return '진행 중인 단기를 먼저 종료하거나 연결을 해제해 주세요.'
    } else if (
      p.parent &&
      !closed(p) &&
      !plans.some((v) => v.kind === 'macro' && v.id === p.parent && !v.archived)
    ) {
      return '전체 시나리오를 복원하거나 연결을 변경해 주세요.'
    }
    if (!remove && isLive(p) && plans.some((v) => isLive(v) && v.id !== p.id))
      return '이미 진행 중인 단기가 있어요. 먼저 종료해 주세요.'
    const next = remove
      ? plans.filter((v) => v.id !== p.id)
      : found
        ? plans.map((v) => (v.id === p.id ? p : v))
        : [...plans, p]
    if (!validPlans(next, next.filter(isLive).length < plans.filter(isLive).length))
      return '연결된 전체 시나리오와 저장 용량을 확인해 주세요.'
    ctx.save(next)
    if (editor && !remove) showArchive(closed(p))
    open()
    return ''
  }
  const view = plans.filter((v) => closed(v) === archive).sort((a, b) => b.updated - a.updated)
  const tradeFirst = ctx.docked && !archive
  const trades = view.filter((v): v is Trade => v.kind === 'trade')
  const done = trades.filter((t) => t.stage === '익절' || t.stage === '손절')
  const wins = done.filter((t) => t.stage === '익절').length
  const count = plans.filter((p) => !closed(p)).length
  const allHidden = muted || view.every((p) => hidden.includes(p.id))
  const macros = view.filter((p): p is Macro => p.kind === 'macro')
  function controls(p: Plan) {
    const hide = muted || hidden.includes(p.id)
    return (
      <>
        {!archive && (
          <button
            aria-label={p.title + (hide ? ' 표시' : ' 숨기기')}
            title={hide ? '차트 표시' : '차트 숨기기'}
            className={hide ? '' : 'sc-on'}
            onClick={() => {
              const mask = muted ? plans.map((p) => p.id) : hidden
              visible(hide ? mask.filter((id) => id !== p.id) : [...mask, p.id], false)
            }}
          >
            {visibility(hide)}
          </button>
        )}
        <button aria-label={p.title + ' 편집'} onClick={() => open({ kind: p.kind, original: p })}>
          <ChevronRight />
        </button>
      </>
    )
  }
  function trade(t: Trade) {
    const r = ctx.records.find((v) => v.id === t.id)
    const held = !r?.executing && t.stage === '대기' && r?.touched
    const journal = ctx.exchange.data?.trading?.journal.find(
      (item) => item.planId === t.id && item.result,
    )
    const due = reviewDue(t)
    const parent = plans.find((m) => m.id === t.parent)
    return (
      <article className="sc-card sc-trade" key={t.id}>
        {parent && (tradeFirst || !macros.some((m) => m.id === parent.id)) && (
          <small className="sc-parent">
            <GitBranch />
            {parent.title}
          </small>
        )}
        <div className="sc-line">
          <button className="sc-title" onClick={() => open({ kind: 'trade', original: t })}>
            <span className={rightSide(t)}>
              {t.side === 'LONG' ? <ArrowUpRight /> : <ArrowDownRight />}
              {t.side === 'LONG' ? '롱' : '숏'}
            </span>
            {t.title}
          </button>
          {controls(t)}
        </div>
        <div className="sc-levels">
          <div>
            <small>매집 구간 · {t.period}</small>
            <b>
              {money(t.low)}–{money(t.high)}
            </b>
          </div>
          <div>
            <small>익절</small>
            <b className="green">{money(t.tp)}</b>
          </div>
          <div>
            <small>손절</small>
            <b className="red">{money(t.sl)}</b>
          </div>
        </div>
        <div className="sc-facts">
          <span>예상 평단 {money(metrics(t).entry)}</span>
          <span>리스크 {t.risk}%</span>
          <span>예상 손익비 1 : {metrics(t).ratio.toFixed(2)}</span>
        </div>
        {(t.stage === '대기' || t.stage === '폐기') && t.cancel !== undefined && (
          <p>미체결 폐기 · {cancelRule(t)}</p>
        )}
        {t.stage === '대기' && t.deadline !== undefined && (
          <div className={due ? 'sc-reminder sc-due' : 'sc-reminder'} role="status">
            <span>
              <b>{due ? '재검토 필요' : '재검토 기한'}</b> · {stamp(t.deadline)} KST
            </span>
            {due && (
              <button onClick={() => open({ kind: 'trade', original: t })}>
                재검토 <ChevronRight />
              </button>
            )}
          </div>
        )}
        {!archive && ctx.exchange.data?.canTrade && (r?.executing || t.stage === '대기') && (
          <button
            className="ex-launch"
            onClick={() => {
              showGate(true)
              report('')
            }}
          >
            {r?.executing ? 'Gate 주문 관리' : 'Gate 분할 주문 설정'} <ChevronRight />
          </button>
        )}
        {archive && journal && <JournalRow item={journal} />}
        {r && (
          <div className="sc-watch">
            {r.executing ? (
              <strong>Gate 주문 관리 중</strong>
            ) : held ? (
              <strong>매집 구간 도달 · 체결 확인 필요</strong>
            ) : (
              !archive && (
                <b>
                  {t.stage === '대기'
                    ? ctx.serverWatch
                      ? r.failure
                        ? '기기에서 보완 중'
                        : '서버 감시'
                      : '기기 감시'
                    : '자동 폐기 해제'}
                </b>
              )
            )}
            {held && (
              <p>자동 폐기 보류 중이에요. 실제 체결 여부를 확인하고 아래에서 상태를 바꿔 주세요.</p>
            )}
            {!archive && r.failure && (
              <p className="sc-warn">
                {ctx.shared && ctx.serverWatch
                  ? '서버 ' + r.failure + ' · 앱에서 누락 구간을 확인해요.'
                  : '시세 확인 지연 · ' + r.failure + ' · 재시도 중'}
              </p>
            )}
            {r.cause && (
              <p className="sc-warn">
                {r.cause}
                {r.exit !== undefined
                  ? ' · ' + (r.cause === '폐기선 도달' ? '도달가 ' : '마지막 관측가 ') + money(r.exit)
                  : ''}
              </p>
            )}
            {archive &&
              r.cause &&
              r.cause !== '수동 종료' &&
              r.cause !== 'Gate 종료' &&
              !ctx.exchange.data?.trading?.journal.some((v) => v.planId === t.id) && (
                <p>거래소 주문은 별도로 확인해 주세요.</p>
              )}
            <small>
              등록 {stamp(r.start)} ·{' '}
              {r.ended
                ? '종료 ' + stamp(r.ended)
                : r.last
                  ? '확인 ' + stamp(r.cursor)
                  : '첫 확인 대기'}{' '}
              KST
            </small>
            {r.min !== undefined && r.max !== undefined && (
              <small>
                관측 저가 {money(r.min)} · 고가 {money(r.max)}
              </small>
            )}
            {archive && (
              <details>
                <summary>최초 계획</summary>
                <p>
                  {r.original.title} · {r.original.side} · {r.original.period}
                  <br />
                  매집 {money(r.original.low)}–{money(r.original.high)} · 평단{' '}
                  {money(metrics(r.original).entry)}
                  <br />
                  익절 {money(r.original.tp)} · 손절 {money(r.original.sl)} · 1 :{' '}
                  {metrics(r.original).ratio.toFixed(2)}
                  <br />
                  리스크 {r.original.risk}% · 미체결 폐기 {cancelRule(r.original)}
                  {r.original.deadline && (
                    <>
                      <br />
                      {r.cause === '기한 만료' ? '당시 폐기 기한' : '재검토 기한'} ·{' '}
                      {stamp(r.original.deadline)} KST
                    </>
                  )}
                  <br />
                  {r.original.reason}
                </p>
              </details>
            )}
          </div>
        )}
        {t.reason && <p>근거 · {t.reason}</p>}
        {t.review && <p>복기 · {t.review}</p>}
        <div className="sc-tail">
          <select
            aria-label={t.title + ' 진행 상태'}
            disabled={r?.executing}
            value={t.stage}
            onChange={(e) =>
              report(
                update(
                  { ...t, stage: e.target.value as Trade['stage'], updated: Date.now() },
                  false,
                  t,
                ),
              )
            }
          >
            {stages.map((stage) => (
              <option key={stage}>{stage}</option>
            ))}
          </select>
          {archive && !r && <small>{stamp(t.updated)}</small>}
          <button onClick={() => focus(t)}>
            <Crosshair />
            차트 보기
          </button>
        </div>
      </article>
    )
  }
  function macro(m: Macro) {
    const kids = tradeFirst ? [] : trades.filter((t) => t.parent === m.id)
    return (
      <section className="sc-family" key={m.id}>
        <article className="sc-card sc-macro">
          <div className="sc-line">
            <button className="sc-title" onClick={() => open({ kind: 'macro', original: m })}>
              <span>
                <Route />
                전체 · {m.period}
              </span>
              {m.title}
            </button>
            {controls(m)}
          </div>
          {m.reason && <p>{m.reason}</p>}
          {!!m.path.length && (
            <p className="sc-path">경로 · {m.path.map((v) => money(v.p)).join(' → ')}</p>
          )}
          {!!m.support.length && <p>지지 · {m.support.map(money).join(' / ')}</p>}
          {!!m.resistance.length && <p>저항 · {m.resistance.map(money).join(' / ')}</p>}
          {m.invalid && <p>무효 · {m.invalid}</p>}
          {m.fractal && (
            <button className="sc-map" onClick={() => focus(m, true)}>
              <ScanLine />
              {mapName(m.fractal)} 프랙탈 열기
            </button>
          )}
          <div className="sc-tail">
            {!archive && !live && (
              <button onClick={() => open({ kind: 'trade', parent: m.id })}>
                <Plus />
                단기 추가
              </button>
            )}
            <button
              onClick={() =>
                report(update({ ...m, archived: !m.archived, updated: Date.now() }, false, m))
              }
            >
              {archive ? '복원' : '종료'}
            </button>
            <button onClick={() => focus(m)}>
              <Crosshair />
              차트 보기
            </button>
          </div>
        </article>
        {!!kids.length && <div className="sc-children">{kids.map(trade)}</div>}
      </section>
    )
  }
  return (
    <dialog
      ref={dialog}
      id="scenario-panel"
      className={ctx.docked ? 'sc-panel sc-docked' : 'sc-panel'}
      style={ctx.docked && ctx.ratio ? { width: ctx.ratio * 100 + '%' } : undefined}
      aria-label="시나리오"
      aria-modal={!ctx.docked}
      inert={ctx.docked && ctx.picking}
      onCancel={(e) => {
        e.preventDefault()
        back()
      }}
      onClick={(e) => {
        if (!ctx.docked && e.target === dialog.current && !editor) back()
      }}
    >
      <div className="sc-wrap">
        <div className="sc-head">
          {editor ? (
            <button onClick={back} aria-label="목록으로">
              <ArrowLeft />
            </button>
          ) : (
            <Waypoints />
          )}
          <h2>
            {editor
              ? (editor.kind === 'macro' ? '전체' : '단기') +
                ' 시나리오 ' +
                (editor.original ? '수정' : '추가')
              : '시나리오'}
          </h2>
          {!editor && (
            <span className={'sc-sync ' + (ctx.conflict ? 'red' : '')}>
              {ctx.shared ? ctx.status : '개인 차트'}
            </span>
          )}
          <button
            aria-label={ctx.docked ? '시나리오 패널 접기' : '시나리오 닫기'}
            onClick={ctx.close}
          >
            {ctx.docked ? <PanelRightClose /> : <X />}
          </button>
        </div>
        {ctx.conflict && (
          <p className="sc-error">동시 수정 충돌 · 설정에서 유지할 버전을 선택해 주세요.</p>
        )}
        {editor ? (
          <EditorForm
            ctx={ctx}
            editor={editor}
            back={back}
            commit={update}
            openGate={() => showGate(true)}
          />
        ) : (
          <>
            <div className="sc-tabs">
              <button
                aria-pressed={!gate && !archive}
                onClick={() => {
                  showGate(false)
                  showArchive(false)
                  report('')
                }}
              >
                진행 중 <b>{count}</b>
              </button>
              <button
                aria-pressed={!gate && archive}
                onClick={() => {
                  showGate(false)
                  showArchive(true)
                  report('')
                }}
              >
                종료 기록 <b>{plans.length - count}</b>
              </button>
              {ctx.exchange.status !== 'off' && (
                <button
                  className="ex-tab"
                  aria-pressed={gate}
                  onClick={() => {
                    showGate(true)
                    report('')
                  }}
                >
                  Gate{ctx.exchange.status === 'error' ? ' !' : ''}
                </button>
              )}
              {!gate && !archive && !!count && (
                <button onClick={() => visible(allHidden ? [] : hidden, !allHidden)}>
                  {visibility(allHidden)}
                  {allHidden ? '모두 표시' : '모두 숨기기'}
                </button>
              )}
            </div>
            {gate ? (
              <div className="sc-scroll" key="gate">
                <ExchangePanel
                  view={ctx.exchange}
                  trade={live}
                  synced={!ctx.conflict && ctx.status === '공유 저장 완료'}
                  onRisk={live && !ctx.records.some((r) => r.id === live.id && r.executing)
                    ? (risk) => update({ ...live, risk, updated: Date.now() }, false, live)
                    : undefined}
                />
              </div>
            ) : (
              <div className="sc-scroll" key={String(archive)}>
                {archive && !!done.length && (
                  <div className="sc-summary">
                    <b>
                      익절 {wins} · 손절 {done.length - wins}
                    </b>
                    <span>승률 {((wins * 100) / done.length).toFixed(1)}%</span>
                    <small>폐기 제외 · 종료 기록 기준</small>
                  </div>
                )}
                {!archive && !live && latestAuto && (
                  <button className="sc-result" onClick={() => showArchive(true)}>
                    <span>
                      최근 자동 폐기 · {latestAuto.cause} · {stamp(latestAuto.ended!)} KST
                    </span>
                    <ChevronRight />
                  </button>
                )}
                {!view.length && (
                  <div className="sc-empty">
                    <div>
                      <Route />
                    </div>
                    <h3>{archive ? '아직 종료한 계획이 없어요' : '큰 흐름부터 타점까지'}</h3>
                    {archive ? (
                      <p>익절·손절·폐기한 단기 계획과 종료한 전체 시나리오가 여기에 남아요.</p>
                    ) : (
                      <p>
                        전체 시나리오에 예상 경로와 근거를 남기고
                        <br />
                        지금 유효한 단기 계획 하나를 연결해 보세요.
                      </p>
                    )}
                    {!archive && (
                      <div className="sc-legend">
                        <span>예상 경로</span>
                        <span>매집</span>
                        <span>익절</span>
                        <span>손절</span>
                        <span>폐기</span>
                        <span>재검토</span>
                      </div>
                    )}
                  </div>
                )}
                {!archive && plans.filter(isLive).length > 1 && (
                  <p className="sc-warn">
                    기존 단기가 여러 개라 감시를 보류했어요. 하나만 남기고 나머지는 종료해 주세요.
                  </p>
                )}
                {tradeFirst ? (
                  <>
                    {!!trades.length && (
                      <section className="sc-current">
                        <h3>단기 시나리오</h3>
                        {trades.map(trade)}
                      </section>
                    )}
                    {!!macros.length && (
                      <details className="sc-overview" open={!live}>
                        <summary>
                          <ChevronRight /> 전체 시나리오 <small>{macros.length}</small>
                        </summary>
                        {macros.map(macro)}
                      </details>
                    )}
                  </>
                ) : (
                  <>
                    {macros.map(macro)}
                    {trades.filter((t) => !macros.some((m) => m.id === t.parent)).map(trade)}
                  </>
                )}
                {!!trades.length && (
                  <p className="sc-tip">
                    Gate에서 실행한 시나리오는 체결과 종료를 자동 기록해요. 직접 등록한 외부 주문은
                    별도로 관리해 주세요.
                  </p>
                )}
                {!archive && (
                  <div className="sc-check">
                    {ctx.shared ? (
                      <>
                        <button
                          disabled={probe === '확인 중'}
                          onClick={async () => {
                            setProbe('확인 중')
                            setProbe(await probeMonitor())
                          }}
                        >
                          시세 점검
                        </button>
                        <small>
                          {probe ||
                            (ctx.serverWatch === undefined
                              ? '공유 서버 확인 중'
                              : ctx.serverWatch
                                ? '서버가 1분마다 확인해요. 수신이 지연되면 앱을 다시 열 때 확인해요.'
                                : '서버 감시 대기 · 기기에서 확인하고 다시 열면 누락된 구간도 확인해요.')}
                        </small>
                      </>
                    ) : (
                      <small>개인 차트는 다시 열면 누락된 구간을 확인해요.</small>
                    )}
                  </div>
                )}
              </div>
            )}
            {!gate && (
              <div className="sc-bottom">
                {error && (
                  <p className="sc-error" role="alert">
                    {error}
                  </p>
                )}
                <div className="sc-actions">
                  <button className="sc-add" onClick={() => open({ kind: 'macro' })}>
                    <Route />
                    전체 추가
                  </button>
                  {live ? (
                    <button className="sc-primary" onClick={() => focus(live)}>
                      <Crosshair />
                      진행 단기 보기
                    </button>
                  ) : (
                    <button className="sc-primary" onClick={() => open({ kind: 'trade' })}>
                      <MapPin />
                      단기 추가
                    </button>
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </dialog>
  )
}
