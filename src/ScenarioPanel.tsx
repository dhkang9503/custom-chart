import { useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  Check,
  ChevronRight,
  PanelRightClose,
  Crosshair,
  Eye,
  EyeOff,
  Route,
  ScanLine,
  Trash2,
  Waypoints,
  X,
} from 'lucide-react'
import {
  activeAnchors,
  anchorNames,
  cyclePeriods as periods,
  price,
  type Drawing,
  type Point,
  type Period,
} from './model.ts'
import {
  closed,
  drawingFractal,
  parsePrice,
  problem,
  validPlans,
  type Plan,
  type Fractal,
  type Macro,
} from './scenario.ts'

export type PickTask = {
  label: string
  multiple: boolean
  points: Point[]
  done: (points: Point[]) => void
}
type Props = {
  docked: boolean
  hiddenDock: boolean
  ratio?: number
  onEditorChange: (open: boolean) => void
  plans: Plan[]
  drawings: Drawing[]
  hidden: string[]
  muted: boolean
  visible: (hidden: string[], muted: boolean) => void
  save: (plans: Plan[]) => void
  focus: (p: Plan, applyMap?: boolean) => void
  close: () => void
  shared: boolean
  status: string
  conflict: boolean
  fractal?: Fractal
  picking: boolean
  pick: (task: PickTask) => void
}
type Editor = { original?: Plan }
const money = (n: number) => price(n, Number.isInteger(n) ? 0 : 1)
const mapName = (f: Fractal) =>
  anchorNames.slice(f.anchorRange?.[0] ?? 0, (f.anchorRange?.[1] ?? f.anchors[0].length - 1) + 1)
const mapDescription = (f: Fractal) =>
  mapName(f) +
  ' · ' +
  activeAnchors(f.anchors, f.anchorRange)[1]
    .map((p) => money(p.p))
    .join(' → ')
const visibility = (hide: boolean) => (hide ? <EyeOff /> : <Eye />)
function EditorForm({
  ctx,
  editor,
  back,
  commit,
}: {
  ctx: Props
  editor: Editor
  back: () => void
  commit: (p: Plan, remove?: boolean) => string
}) {
  const { original: o } = editor
  const m = o
  const fromFibs = drawingFractal(ctx.drawings)
  const [fields, set] = useState({
    title: o?.title ?? '',
    period: o?.period ?? '1W',
    reason: o?.reason ?? '',
    invalid: m?.invalid ?? '',
    support: m?.support.join(' ') ?? '',
    resistance: m?.resistance.join(' ') ?? '',
  })
  const [path, setPath] = useState<Point[]>(m?.path ?? [])
  const [fractal, attach] = useState(m?.fractal)
  const [error, report] = useState('')
  const [removing, confirm] = useState(false)
  const [id] = useState(() => o?.id ?? crypto.randomUUID())
  const [created] = useState(() => o?.created ?? Date.now())
  const change = (k: keyof typeof fields, v: string) => {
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
  const common = {
    id,
    created,
    updated: Date.now(),
    title: fields.title.trim(),
    reason: fields.reason.trim(),
    period: fields.period as Period,
  }
  const plan: Plan = {
    ...common,
    kind: 'macro',
    invalid: fields.invalid.trim(),
    path,
    fractal,
    support: many(fields.support),
    resistance: many(fields.resistance),
    archived: m?.archived ?? false,
  }
  const priceField = (
    k: 'support' | 'resistance',
    label: string,
    placeholder = '가격 입력',
  ) => {
    return (
      <div className={'sc-field sc-' + k}>
        <label htmlFor={'sc-' + k}>{label}</label>
        <div className="sc-money">
          <input
            id={'sc-' + k}
            {...bind(k)}
            placeholder={placeholder}
            inputMode="text"
            maxLength={140}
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
                  change(k, (fields[k] + ' ' + value).trim())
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
  function submit() {
    const issue = problem(plan)
    if (issue) {
      report(issue)
      return
    }
    const now = Date.now()
    const error = commit({ ...plan, created: o?.created ?? now, updated: now })
    report(error)
  }
  return (
    <form
      className="sc-form"
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
    >
      <div className="sc-scroll">
        <div className="sc-row sc-name">
          <label>
            이름
            <input
              {...bind('title')}
              placeholder="예시 · 2022년 하락 후 반등"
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
        <label>
          시나리오 근거
          <textarea
            {...bind('reason')}
            maxLength={800}
            placeholder="프랙탈의 유사점이나 다른 점"
          />
        </label>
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
  const dialog = useRef<HTMLDialogElement>(null)
  const [editor, edit] = useState<Editor>()
  const [archive, showArchive] = useState(false)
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
    const next = remove
      ? plans.filter((v) => v.id !== p.id)
      : found
        ? plans.map((v) => (v.id === p.id ? p : v))
        : [...plans, p]
    if (!validPlans(next)) return '시나리오 형식과 저장 용량을 확인해 주세요.'
    ctx.save(next)
    if (editor && !remove) showArchive(closed(p))
    open()
    return ''
  }
  const view = plans.filter((v) => closed(v) === archive).sort((a, b) => b.updated - a.updated)
  const count = plans.filter((p) => !closed(p)).length
  const allHidden = muted || view.every((p) => hidden.includes(p.id))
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
        <button aria-label={p.title + ' 편집'} onClick={() => open({ original: p })}>
          <ChevronRight />
        </button>
      </>
    )
  }
  function macro(m: Macro) {
    return (
      <section className="sc-family" key={m.id}>
        <article className="sc-card sc-macro">
          <div className="sc-line">
            <button className="sc-title" onClick={() => open({ original: m })}>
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
              ? '전체 시나리오 ' +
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
          />
        ) : (
          <>
            <div className="sc-tabs">
              <button aria-pressed={!archive} onClick={() => showArchive(false)}>진행 중 {count}</button>
              <button aria-pressed={archive} onClick={() => showArchive(true)}>종료 기록 {plans.length - count}</button>
              {!archive && !!count && (
                <button onClick={() => visible(allHidden ? [] : hidden, !allHidden)}>
                  {visibility(allHidden)}
                  {allHidden ? '모두 표시' : '모두 숨기기'}
                </button>
              )}
            </div>
            <div className="sc-scroll">
              {view.map(macro)}
              {!view.length && <div className="sc-empty"><div><Route /></div>
                <h3>{archive ? '종료 기록이 없어요' : '전체 시나리오를 추가해 보세요'}</h3>
                <p>{archive ? '종료한 시나리오는 여기에서 복원할 수 있어요.' : '프랙탈 기준점과 예상 경로, 지지·저항을 기록하세요.'}</p>
              </div>}
            </div>
              <div className="sc-bottom">
                {error && (
                  <p className="sc-error" role="alert">
                    {error}
                  </p>
                )}
                <div className="sc-actions">
                  <button className="sc-add" onClick={() => open({})}>
                    <Route />
                    전체 시나리오 추가
                  </button>
                </div>
              </div>
          </>
        )}
      </div>
    </dialog>
  )
}
