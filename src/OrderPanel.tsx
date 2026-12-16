import { useEffect, useRef, useState } from 'react'
import { getMember } from './room.ts'
import { RiskControl } from './RiskControl.tsx'
import { kst, type Trade } from './scenario.ts'
import {
  orderPlan,
  validRisk,
  type ExchangeSnapshot,
  type GridSettings,
  type GuardStatus,
  type Quote,
  type Run,
  type RecordEntry,
} from './exchange.ts'

const n = (x: number | string | null) =>
  x == null ? '—' : Number(x).toLocaleString('en-US', { maximumFractionDigits: 8 })
const money = (x: number | null) =>
  x == null ? '—' : x.toLocaleString('en-US', { maximumFractionDigits: 3 })
const side = (x: string) => (x === 'LONG' ? '롱' : '숏')
const reasons: Record<string, string> = {
  denied: '주문 권한이 없어요.',
  stale: '계획이나 계좌 상태가 바뀌었어요. 동기화 후 다시 확인해 주세요.',
  invalid: '주문 설정과 가격을 확인해 주세요.',
  expired: '이미 미체결 폐기선에 도달했어요.',
  tick: '호가 단위가 맞지 않거나 분할 가격이 겹쳐요.',
  risk: '시드 리스크는 0.1~5%예요. 손절 폭은 최초 계획보다 넓힐 수 없어요.',
  deviation: '매집 구간이 Gate 지정가 허용 범위를 벗어났어요.',
  busy: '기존 BTC 포지션 또는 주문이 있어 새로 실행할 수 없어요.',
  leverage: 'Gate에서 적용 가능한 레버리지를 확인해 주세요.',
  contract: '계약 정보를 확인할 수 없어요.',
  minimum: '최소 주문 수량 미달이에요. 분할 수나 정리 비율을 조절해 주세요.',
  balance: '주문 가능 잔고가 부족해요.',
  marketable: '변경할 익절가나 손절가가 이미 발동 조건에 도달했어요.',
  stopReached: 'Gate 현재가 또는 진입 호가가 이미 손절선에 도달했어요.',
  targetReached: 'Gate 현재가가 이미 익절선에 도달했어요.',
  market: 'Binance 폐기선 확인이 지연되고 있어요. Gate에서 주문을 확인해 주세요.',
  mixed: '시나리오 체결량과 실제 포지션이 달라요. Gate에서 확인해 주세요.',
  protection: '전량 지정가 등록 미확인 · Gate에서 익절·손절 주문을 확인하세요.',
  guardConflict: '기존 주문 또는 포지션 상태가 바뀌어 중복 등록을 차단했어요.',
  limitPending: '전량 지정가가 발동했지만 포지션이 남아 있어요. Gate에서 체결 상태를 확인하세요.',
  settling: 'Gate 종료 내역을 대조하고 있어요.',
  uncertain: '처리 결과 확인 중 · 재주문하지 말고 Gate 주문과 체결을 확인하세요.',
  resetChecking: 'Gate에서 미체결 주문의 취소 결과를 확인하고 있어요.',
  resetWaiting: '취소 내역이 없어 주문 실행 후 최소 2분간 확인합니다. 확인이 끝나면 자동으로 대기로 돌아갑니다.',
  resetNeeded: '주문 접수 기록이 없어요. 주문 재설정을 누르면 Gate 내역을 다시 확인합니다.',
  resetLookup: 'Gate 주문 내역 조회가 지연되고 있어요. 자동으로 다시 확인합니다.',
  resetConflict: '주문·체결 기록이 일치하지 않아 재설정을 보류했어요. Gate에서 주문과 체결을 확인하세요.',
  unavailable: '서버에 연결할 수 없어요. 잠시 후 다시 확인해 주세요.',
  partial: '일부 주문이 거절되어 남은 진입 주문을 취소하고 있어요.',
  cancelFirst: '남은 진입 주문을 먼저 취소해 주세요.',
}
const guardLabels: Record<GuardStatus, string> = {
  waiting: '첫 체결 대기',
  checking: '등록 확인 중',
  confirmed: '전량 지정가 확인',
  triggered: '발동 · 체결 확인 필요',
  unknown: '접수 여부 불명',
  error: '등록 확인 실패',
}
type Preview = { ticket: string; expires: number; quote: Quote }
type Intent = { name: string; body: Record<string, unknown>; label: string; detail: string }
const when = (x: number) => kst(x).replace('T', ' ') + ' KST'

function GuardErrors({ errors }: { errors?: Run['guardErrors'] }) {
  if (!errors?.SL && !errors?.TP) return null
  return (
    <div className="sc-warn">
      {errors.SL && <small>손절 등록 거절 · {errors.SL}</small>}
      {errors.TP && <small>익절 등록 거절 · {errors.TP}</small>}
    </div>
  )
}

export function JournalRow({ item }: { item: RecordEntry }) {
  const r = item.result
  return (
    <div className="ex-record">
      <div className="ex-row">
        <strong>{r ? 'Gate · ' + item.stage : item.cause}</strong>
        {r && <b className={r.pnl >= 0 ? 'green' : 'red'}>{money(r.pnl)} USDT</b>}
      </div>
      {r && (
        <>
          <small>
            평단 {money(r.entryPrice)} → 종료 {money(r.exitPrice)} · {n(r.quantity)} BTC
          </small>
          <small>
            수수료 {n(r.fee)} · 펀딩 {n(r.funding)} USDT
          </small>
          <small>
            최초 전량 체결 예상 · 익절 {money(item.profit)} / 손절 −{money(item.loss)} USDT
          </small>
        </>
      )}
      <small>{when(item.ended)}</small>
      <GuardErrors errors={item.guardErrors} />
    </div>
  )
}

function Grid({
  trade,
  equity,
  onRisk,
  synced,
  preview,
  settings,
  change,
  request,
  busy,
  confirm,
}: {
  trade: Trade
  equity: number
  onRisk?: (risk: number) => string
  synced: boolean
  preview?: Preview
  settings: GridSettings
  change: (s: GridSettings) => void
  request: () => void
  busy: boolean
  confirm: (i: Intent) => void
}) {
  const [now, setNow] = useState(Date.now())
  const [editing, setEditing] = useState(false)
  const [riskError, setRiskError] = useState('')
  useEffect(() => {
    if (!preview) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [preview])
  const q = preview?.quote
  const left = preview ? Math.max(0, Math.ceil((preview.expires - now) / 1000)) : 0
  return (
    <>
      <div className="ex-row">
        <strong>분할 진입 · {side(trade.side)}</strong>
        {!onRisk && <span>리스크 {trade.risk}%</span>}
      </div>
      <div className="ex-row">
        <b>
          {n(trade.low)} – {n(trade.high)}
        </b>
        <span>USDT</span>
      </div>
      <div className="ex-row">
        <span className="green">익절 {n(trade.tp)}</span>
        <span className="red">손절 {n(trade.sl)}</span>
      </div>
      <small>
        첫 체결 확인 후 전량 익절·손절을 등록해요. 발동가와 지정가가 같아 급변 시 체결되지 않을 수 있어요.
      </small>
      <small>
        {trade.cancel
          ? '미체결 폐기 · Binance ' + n(trade.cancel) + ' ' + trade.trigger
          : '미체결 폐기선 없음'}
        {trade.deadline ? ' · 재검토 ' + when(trade.deadline) : ''}
      </small>
      {onRisk && (
        <RiskControl
          value={trade.risk}
          equity={equity}
          busy={busy}
          onEditing={(open) => {
            setEditing(open)
            setRiskError('')
            if (open) change(settings)
          }}
          apply={(percent) => setRiskError(onRisk(percent))}
        />
      )}
      {riskError && <p role="alert" className="sc-warn">{riskError}</p>}
      <fieldset disabled={busy} className="ex-fields">
        <label>
          레버리지
          <input
            inputMode="numeric"
            type="number"
            min="1"
            value={settings.leverage || ''}
            onChange={(e) => change({ ...settings, leverage: +e.target.value })}
          />
        </label>
        <label>
          분할 수
          <input
            inputMode="numeric"
            type="number"
            min="1"
            max="100"
            value={settings.count || ''}
            onChange={(e) => change({ ...settings, count: +e.target.value })}
          />
        </label>
        <label>
          수량 배분
          <select
            value={settings.shape}
            onChange={(e) => change({ ...settings, shape: e.target.value as GridSettings['shape'] })}
          >
            <option value="flat">균등</option>
            <option value="up">증가</option>
            <option value="down">감소</option>
          </select>
        </label>
      </fieldset>
      <small>매집 초입부터 안쪽 순서 · 증거금은 순자산의 최대 20%</small>
      <small>호가와 겹치는 지정가는 즉시 체결될 수 있어요. 남은 수량은 해당 지정가에 대기합니다.</small>
      <button disabled={busy || editing || !synced || !validRisk(trade.risk)} className="ex-wide" onClick={request}>
        {!synced ? '공유 저장 확인 중' : preview ? '다시 계산' : '주문 미리보기'}
      </button>
      {!validRisk(trade.risk) && <small>리스크를 0.1~5%로 변경해 주세요.</small>}
      {preview && q && (
        <>
          <div className="ex-row">
            <strong>지정가 기준 예상</strong>
            <span>
              {q.mode === 'CROSS' ? '교차' : '격리'}{' '}
              {q.previousLeverage !== settings.leverage ? q.previousLeverage + '× → ' : ''}
              {settings.leverage}×
            </span>
          </div>
          {q.immediateCount > 0 && (
            <div className="sc-warn" role="status">
              <strong>즉시 체결 가능 {q.immediateCount}/{q.orders.length}건 · 최대 {n(q.immediateQuantity)} BTC</strong>
              <small>
                Gate 최우선 {trade.side === 'LONG' ? '매도' : '매수'} 호가 {n(q.bestPrice)} 기준 ·
                호가와 잔량에 따라 달라지며 테이커 수수료가 적용될 수 있어요.
              </small>
            </div>
          )}
          <div className="ex-row">
            <span>예상 평단</span>
            <b>{n(q.average)}</b>
          </div>
          <div className="ex-row">
            <span>총 수량</span>
            <b>{n(q.quantity)} BTC</b>
          </div>
          <div className="ex-row">
            <span>증거금 / 한도</span>
            <b>
              {money(q.margin)} / {money(q.marginLimit)}
            </b>
          </div>
          <div className="ex-row">
            <span>예상 익절</span>
            <b className="green">{money(q.profit)} USDT</b>
          </div>
          <div className="ex-row">
            <span>예상 손실 / 한도</span>
            <b className="red">
              {money(q.loss)} / {money(q.riskLimit)}
            </b>
          </div>
          <small>
            편도 수수료 {n(q.feeBps / 100)}% · 청산 슬리피지 {n(q.slipBps / 100)}% 가정. 펀딩 제외.
            급변 시 손실이 한도를 넘을 수 있어요.
          </small>
          <div className="ex-ladder" tabIndex={0} aria-label="지정가 주문 목록">
            <table>
              <thead>
                <tr>
                  <th>순서</th>
                  <th>지정가</th>
                  <th>수량 BTC</th>
                </tr>
              </thead>
              <tbody>
                {q.orders.map((o, i) => (
                  <tr key={i}>
                    <td>{i + 1}</td>
                    <td>{n(o.price)}</td>
                    <td>{n(o.quantity)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <button
            disabled={!left || busy || !synced || editing}
            className="ex-wide ex-live"
            onClick={() =>
              confirm({
                name: 'execute',
                body: { ticket: preview.ticket, plan: orderPlan(trade) },
                label: '실주문 확정',
                detail:
                  'Gate BTCUSDT ' +
                  side(trade.side) +
                  ' ' +
                  q.orders.length +
                  '건 · ' +
                  n(q.quantity) +
                  ' BTC · ' +
                  settings.leverage +
                  '×' +
                  (q.previousLeverage !== settings.leverage ? '로 배율 변경' : '') +
                  ' · 리스크 ' + trade.risk + '% · 예상 손실 ' + money(q.loss) +
                  ' / ' + money(q.riskLimit) + ' USDT' +
                  (q.immediateCount > 0
                    ? ' · 미리보기 호가에서 ' + q.immediateCount + '건 즉시 체결 가능'
                    : ' · 호가 변동 시 즉시 체결 가능') +
                  ' · 첫 체결 후 전량 지정가 익절 ' +
                  n(trade.tp) +
                  ' / 손절 ' +
                  n(trade.sl),
              })
            }
          >
            {left ? '실주문 검토 · ' + left + '초' : '만료 · 다시 계산하세요'}
          </button>
        </>
      )}
    </>
  )
}

function Manage({
  run,
  data,
  confirm,
  busy,
}: {
  run: Run
  data: ExchangeSnapshot
  confirm: (i: Intent) => void
  busy: boolean
}) {
  const [tp, setTp] = useState(String(run.plan.tp))
  const [sl, setSl] = useState(String(run.plan.sl))
  const [pct, setPct] = useState('50')
  const ask = (action: string, label: string, detail: string, extra = {}) =>
    confirm({
      name: 'manage',
      label,
      detail,
      body: { ticket: run.ticket, revision: run.revision, action, ...extra },
    })
  const open = run.open.length
  const held = run.held
  const retry = run.retryGuards ?? []
  const retryLevels = retry.map((k) =>
    k === 'SL' ? '손절 ' + n(run.plan.sl) : '익절 ' + n(run.plan.tp),
  ).join(' / ')
  return (
    <>
      <div className="ex-row">
        <strong>실주문 · {side(run.plan.side)}</strong>
        <b>{run.stage}</b>
      </div>
      <div className="ex-row">
        <span>보유 {n(held)} BTC</span>
        <span>진입 대기 {open}건</span>
      </div>
      {(['TP', 'SL'] as const).map((kind) => {
        const state = run.protection?.[kind]
        return (
          <div className="ex-row" key={kind}>
            <span>
              {kind === 'TP' ? '익절 ' + n(run.plan.tp) : '손절 ' + n(run.plan.sl)}
            </span>
            <small className={state === 'confirmed' ? 'green' : undefined}>
              {state ? guardLabels[state] : '등록 미확인'}
            </small>
          </div>
        )
      })}
      <small>
        전량 체결 예상 · 평단 {money(run.quote.average)} · 리스크 {run.plan.risk}% · 최초 손절 −{money(run.quote.loss)} USDT
      </small>
      {!!held && run.protected && (
        <small>발동 시 보유 전량 · 현재 {n(held)} BTC · 추가 체결분 포함</small>
      )}
      <GuardErrors errors={run.guardErrors} />
      {!!held && data.orders
        .filter((o) => (o.kind === 'SL' || o.kind === 'TP') && run.guardErrors?.[o.kind]
          && o.closeAll && o.reduceOnly && o.side === (run.plan.side === 'LONG' ? 'SELL' : 'BUY'))
        .map((o) => (
          <small key={o.id}>
            Gate 별도 전량 {o.kind === 'SL' ? '손절' : '익절'} · 발동 {n(o.triggerPrice)} ·{' '}
            {o.price ? '지정가 ' + n(o.price) : '시장가'} · 자동 변경 제외
          </small>
        ))}
      {run.warning && (
        <p className="sc-warn" role="alert">
          {reasons[run.warning]} {run.failed.length ? '거절 순번 ' + run.failed.join(', ') : ''}
        </p>
      )}
      <fieldset disabled={busy}>
        {!!retry.length && (
          <>
            <small>거절된 {retryLevels}만 전량 조건부 지정가로 다시 요청할 수 있어요. 신규 진입은 없습니다.</small>
            <button
              className="ex-wide"
              onClick={() =>
                ask('retryGuards', '보호 주문 재등록',
                  side(run.plan.side) + ' ' + n(held) + ' BTC · ' + retryLevels +
                  ' · Gate 전량 조건부 지정가 · 발동가와 지정가가 같아 미체결될 수 있습니다.',
                  { id: retry.join('+'), tp: run.plan.tp, sl: run.plan.sl })
              }
            >
              보호 주문 재등록
            </button>
          </>
        )}
        {data.orders
          .filter((o) => run.open.includes(o.id))
          .map((o) => (
            <div className="ex-row" key={o.id}>
              <span>
                {n(o.price)} · {n(o.remainingQuantity)} BTC
              </span>
              <button
                onClick={() =>
                  ask(
                    'cancel',
                    '지정가 취소',
                    n(o.price) + ' USDT · 미체결 ' + n(o.remainingQuantity) + ' BTC',
                    { id: o.id },
                  )
                }
              >
                취소
              </button>
            </div>
          ))}
        {!!open && (
          <button
            className="ex-wide"
            onClick={() =>
              ask(
                'cancel',
                '진입 주문 일괄 취소',
                '미체결 ' + open + '건만 취소합니다. 보유분과 보호 주문은 유지됩니다.',
              )
            }
          >
            진입 주문 일괄 취소
          </button>
        )}
        {!held && run.stopping !== 'reset' &&
          (!!open || run.warning === 'uncertain' || run.warning === 'resetNeeded') && (
          <button
            className="ex-wide"
            onClick={() =>
              ask(
                'reset',
                '주문 재설정',
                '기존 미체결분을 취소하고 대기로 돌립니다. 설정을 변경한 후 새 미리보기가 필요합니다.',
              )
            }
          >
            주문 재설정
          </button>
        )}
        {!!held &&
          (open ? (
            <small>정리 또는 익절·손절 변경 전에 미체결 진입 주문을 취소하세요.</small>
          ) : (
            <>
              <div className="ex-fields">
                <label>
                  익절가
                  <input inputMode="decimal" value={tp} onChange={(e) => setTp(e.target.value)} />
                </label>
                <label>
                  손절가
                  <input inputMode="decimal" value={sl} onChange={(e) => setSl(e.target.value)} />
                </label>
              </div>
              <button
                className="ex-wide"
                disabled={!run.protected || !!run.pendingClose || (+tp === run.plan.tp && +sl === run.plan.sl)}
                onClick={() =>
                  ask('protect', '보호 주문 변경', '전량 지정가 익절 ' + n(tp) + ' / 손절 ' + n(sl), {
                    tp: +tp,
                    sl: +sl,
                  })
                }
              >
                익절·손절 변경
              </button>
              <div className="ex-fields">
                <label>
                  정리 비율 (%)
                  <input
                    type="number"
                    min="1"
                    max="99"
                    value={pct}
                    onChange={(e) => setPct(e.target.value)}
                  />
                </label>
                <button
                  disabled={!!run.pendingClose || !(+pct >= 1 && +pct < 100)}
                  onClick={() =>
                    ask(
                      'close',
                      '일부 시장가 정리',
                      n(held) + ' BTC의 ' + pct + '% · 최소 수량 단위로 내림',
                      { percent: +pct },
                    )
                  }
                >
                  일부 정리
                </button>
              </div>
              <button
                className="ex-wide ex-live"
                disabled={!!run.pendingClose}
                onClick={() =>
                  ask(
                    'close',
                    '전량 시장가 정리',
                    side(run.plan.side) + ' ' + n(held) + ' BTC · 감축 전용',
                    { percent: 100 },
                  )
                }
              >
                전량 정리
              </button>
            </>
          ))}
      </fieldset>
    </>
  )
}

type PanelProps = {
  trade?: Trade
  data: ExchangeSnapshot
  reload: () => void
  synced: boolean
  onRisk?: (risk: number) => string
}

export function OrderPanel(props: PanelProps) {
  const [settings, setSettings] = useState<GridSettings>({ count: 10, leverage: 10, shape: 'flat' })
  const run = props.data.trading?.active
  // Keep the grid settings but discard every preview and confirmation on plan changes.
  return (
    <OrderSession
      key={run ? run.revision : props.trade && JSON.stringify(orderPlan(props.trade))}
      {...props}
      settings={settings}
      setSettings={setSettings}
    />
  )
}

function OrderSession({
  trade, data, reload, synced, onRisk, settings, setSettings,
}: PanelProps & {
  settings: GridSettings
  setSettings: (value: GridSettings) => void
}) {
  const [preview, setPreview] = useState<Preview>()
  const [intent, confirm] = useState<Intent>()
  const [notice, report] = useState('')
  const [busy, setBusy] = useState(false)
  const sending = useRef(false)
  const run = data.trading?.active
  async function submit(name: string, body: Record<string, unknown>) {
    if (sending.current) return
    if (name === 'execute' && (!preview || preview.expires <= Date.now())) {
      confirm(undefined)
      setPreview(undefined)
      report(reasons.stale)
      return
    }
    sending.current = true
    setBusy(true)
    report('')
    confirm(undefined)
    setPreview(undefined)
    try {
      const member = getMember()
      if (!member) throw Error('denied')
      const res = await fetch('/api/exchange/' + name, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        redirect: 'error',
        body: JSON.stringify({ ...member, command: body }),
        signal: AbortSignal.timeout(30000),
      })
      const reply = await res.json()
      if (!res.ok) throw Error(reply.error)
      if (name === 'preview') setPreview(reply)
      else report(reply.warning ? reasons[reply.warning] : '요청 접수 · Gate 결과를 확인하고 있어요.')
    } catch (e) {
      report(
        (e instanceof Error && reasons[e.message]) ||
          reasons[name === 'preview' ? 'unavailable' : 'uncertain'],
      )
    } finally {
      sending.current = false
      setBusy(false)
      if (name !== 'preview') reload()
    }
  }
  if (!data.canTrade || (!run && (!trade || trade.stage !== '대기'))) return null
  return (
    <div className="ex-card ex-trading">
      <fieldset disabled={!!intent}>
        {run ? (
          <Manage run={run} data={data} confirm={confirm} busy={busy} />
        ) : (
          trade && (
            <Grid
              trade={trade}
              equity={data.account.equity}
              synced={synced}
              onRisk={onRisk}
              settings={settings}
              preview={preview}
              busy={busy}
              change={(v) => {
                setSettings(v)
                setPreview(undefined)
                confirm(undefined)
                report('')
              }}
              request={() => submit('preview', { plan: orderPlan(trade), settings })}
              confirm={confirm}
            />
          )
        )}
      </fieldset>
      {intent && (
        <div className="ex-confirm" role="alert">
          <strong>Gate 실계좌에서 실행합니다</strong>
          <p>{intent.detail}</p>
          <div className="ex-row">
            <button onClick={() => confirm(undefined)}>돌아가기</button>
            <button className="ex-live" disabled={intent.name === 'execute' && !synced} onClick={() => void submit(intent.name, intent.body)}>
              {intent.label} 확인
            </button>
          </div>
        </div>
      )}
      {(notice || busy) && (
        <p role="status" className="sc-warn">
          {busy ? 'Gate 확인 중…' : notice}
        </p>
      )}
    </div>
  )
}
