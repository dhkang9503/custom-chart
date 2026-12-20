import { useEffect, useState } from 'react'
import { Calculator, PanelRightClose, RotateCcw, X, BookmarkPlus } from 'lucide-react'
import type { ExchangeSnapshot } from './exchange.ts'
import { price } from './model.ts'
import { sideName } from './journal.ts'
import { sizePlan, type Levels, type RiskPlan } from './risk.ts'
import { getMember, isActive } from './room.ts'

const prefs = 'risk.v1.' + (isActive() ? getMember()?.room : 'personal')
const defaults = {
  entry: '',
  stop: '',
  target: '',
  prefill: true,
  risk: '',
  unit: 'USDT',
  leverage: '10',
  balance: '',
  entryRate: '0.05',
  exitRate: '0.05',
  takerRate: '0.05',
  manual: false,
}
function read() {
  try {
    const values = JSON.parse(localStorage.getItem(prefs) ?? '{}')
    return Object.fromEntries(
      Object.entries(defaults).map(([k, v]) => [k, typeof values[k] === typeof v ? values[k] : v]),
    ) as typeof defaults
  } catch {
    return defaults
  }
}
const parse = (s: string) => (s.trim() === '' ? NaN : Number(s.replaceAll(',', '')))
export const labels = { entry: '진입가', stop: '손절가', target: '익절가' }
const levelKeys = Object.keys(labels) as (keyof Levels)[]
export const money = (n?: number | null) => (n == null || !Number.isFinite(n) ? '—' : price(n, 2))
export function useRisk(account?: ExchangeSnapshot['account']) {
  const [values, set] = useState(read)
  const [note, write] = useState('')
  const [name, title] = useState('')
  const [persisted, mark] = useState(true)
  const patch = (v: Partial<typeof values>) => set((old) => ({ ...old, ...v }))
  useEffect(() => {
    try {
      localStorage.setItem(prefs, JSON.stringify(values))
    } catch {
      mark(false)
    }
  }, [values])
  const num = (key: Fields) => parse(values[key])
  const auto = !values.manual && isActive()
  const balance = auto ? account?.balance : num('balance')
  const available = auto ? account?.available : balance
  const validBalance = balance !== undefined && Number.isFinite(balance) && balance > 0
  const budget = values.unit === '%' ? (validBalance ? (num('risk') * balance) / 100 : NaN) : num('risk')
  const plan: RiskPlan = {
    entry: num('entry'),
    stop: num('stop'),
    target: num('target'),
    budget,
    leverage: num('leverage'),
    entryRate: num('entryRate'),
    exitRate: num('exitRate'),
    takerRate: num('takerRate'),
  }
  const result = sizePlan(plan)
  const move = (key: keyof Levels, p: number) => patch({ [key]: p.toFixed(1) })
  function open(p?: number) {
    if (values.prefill && !values.entry && p) {
      move('entry', p)
      // Leave protective prices and maximum risk for the trader to specify.
    }
  }
  function unit(next: string) {
    const n = num('risk')
    patch({
      unit: next,
      risk:
        validBalance && n > 0
          ? String(+(next === '%' ? (n * 100) / balance : (n * balance) / 100).toFixed(6))
          : '',
    })
  }
  function load(plan: RiskPlan) {
    const { budget, ...rest } = plan
    patch({
      ...Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, String(v)])),
      risk: String(budget),
      unit: 'USDT',
    })
  }
  return {
    values,
    plan,
    result,
    balance,
    validBalance,
    available,
    auto,
    patch,
    unit,
    move,
    open,
    note,
    write,
    name,
    title,
    load,
    persisted,
  }
}

type Form = ReturnType<typeof useRisk>
type Fields = Exclude<keyof typeof defaults, 'unit' | 'manual' | 'prefill'>

export function CalculatorBar({ levels }: { levels: Levels }) {
  return (
    <footer aria-label="계산기 가격" className="calc-prices">
      {levelKeys.map((k) => (
        <button
          key={k}
          className={k}
          title={labels[k] + ' 입력'}
          onClick={() => document.getElementById('risk-' + k)?.focus()}
        >
          {labels[k]}
          <b>{Number.isFinite(levels[k]) && levels[k] > 0 ? price(levels[k]) : '—'}</b>
        </button>
      ))}
    </footer>
  )
}

export function CalculatorPanel({
  form,
  account,
  quote,
  ready,
  close,
  save,
  wide,
  ratio,
}: {
  form: Form
  account?: ExchangeSnapshot['account']
  quote?: number
  ready: boolean
  close: () => void
  save: (p: RiskPlan) => void
  wide: boolean
  ratio?: number
}) {
  const { values, plan, result: r, validBalance, balance, available, auto, patch } = form
  const [feesOpen, showFees] = useState(!validBalance)
  const excess = validBalance && plan.budget > balance!
  const input = (k: Fields, name: string, placeholder = '0') => (
    <label key={k}>
      {name}
      <input
        id={'risk-' + k}
        aria-label={name}
        value={values[k]}
        placeholder={placeholder}
        maxLength={20}
        inputMode="decimal"
        autoComplete="off"
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => patch({ [k]: e.target.value })}
      />
    </label>
  )
  return (
    <aside
      aria-label="리스크 계산기"
      className="j-side j-calc sc-docked"
      style={wide && ratio ? { width: ratio * 100 + '%' } : undefined}
    >
      <div className="j-head">
        <Calculator />
        <h2>리스크 계산기</h2>
        {r.side && <b className={r.side === 'LONG' ? 'green' : 'red'}>{sideName(r.side)}</b>}
        <span className="spacer" />
        <button onClick={close} aria-label="계산기 닫기">
          {wide ? <PanelRightClose /> : <X />}
        </button>
      </div>
      <div className="j-scroll">
        <div className="j-row j-price-actions">
          <small>가격표 드래그</small>
          <button className="j-link" disabled={!quote} onClick={() => form.move('entry', quote!)}>
            현재가 적용
          </button>
          <button
            className="j-link j-reset"
            title="진입가·손절가·익절가만 비우기"
            disabled={!levelKeys.some((k) => values[k])}
            onClick={() => patch({ entry: '', stop: '', target: '', prefill: false })}
          >
            <RotateCcw />가격 초기화
          </button>
        </div>
        <div className="j-fields">{levelKeys.map((k) => input(k, labels[k], '가격'))}</div>
        <div className="j-fields j-limit">
          <div>
            {input('risk', '1회 손실 한도', '한도')}
            <select
              aria-label="손실 한도 단위"
              value={values.unit}
              onChange={(e) => form.unit(e.target.value)}
            >
              <option>USDT</option>
              <option>%</option>
            </select>
          </div>
          {input('leverage', '레버리지 (배)')}
        </div>
        <details className="j-fees" open={feesOpen} onToggle={(e) => showFees(e.currentTarget.open)}>
          <summary>
            {auto ? 'Gate' : '수동'} 잔고 {money(balance)} · 수수료 {values.entryRate}% / {values.exitRate}%
          </summary>
          {isActive() && (
            <label className="j-check">
              <input type="checkbox" checked={auto} onChange={() => patch({ manual: auto })} />
              Gate 잔고 연동
            </label>
          )}
          {!auto && input('balance', '기준 잔고 (USDT)')}
          {auto && (
            <small>
              주문 가능 {money(account?.available)} USDT · {account ? '실시간 조회' : '잔고 조회 대기'}
            </small>
          )}
          <div className="j-fields">
            {input('entryRate', '진입 (%)')}
            {input('exitRate', '종료 (%)')}
            {input('takerRate', '테이커 (%)')}
          </div>
          <small>예약 증거금은 테이커 기준이에요. 실제 적용 요율은 Gate 계정에서 확인해 주세요.</small>
        </details>
        {excess && <p className="j-hint red">1회 손실 한도가 기준 잔고를 초과해요.</p>}
        {'error' in r ? (
          <p className="j-hint">{r.error}</p>
        ) : (
          <>
            <div className="j-banner">
              <div>
                <small>예상 초기증거금 · USDT</small>
                <strong>{money(r.initial)}</strong>
              </div>
              <div>
                <small>수량 · BTC</small>
                <strong>{r.quantity.toFixed(4)}</strong>
              </div>
            </div>
            <div className="j-info">
              <p>
                기본 증거금 + 종료 예약액
                <b>
                  {money(r.margin)} + {money(r.reserve)}
                </b>
              </p>
              <p>
                주문 시 필요 잔고<b>{money(r.orderCost)}</b>
              </p>
              <p>
                포지션 규모<b>{money(r.notional)}</b>
              </p>
              <p>
                왕복 수수료 · 손절 / 익절
                <b>
                  {money(r.lossFees)} / {money(r.winFees)}
                </b>
              </p>
              <p>
                예상 순손실
                <b className="red">
                  −{money(r.loss)}
                  {validBalance && ' (' + money((r.loss * 100) / balance!) + '%)'}
                </b>
              </p>
              <p>
                목표 순손익
                <b className={r.profit > 0 ? 'green' : 'red'}>
                  {r.profit > 0 ? '+' : ''}
                  {money(r.profit)}
                </b>
              </p>
              <p>
                손익비 · 비용 전 → 후
                <b className="j-amber">
                  1 : {money(r.grossR)} → {r.netR > 0 ? '1 : ' + money(r.netR) : '이익 없음'}
                </b>
              </p>
            </div>
            {available != null && r.orderCost > available && (
              <div className="j-hint red">필요 잔고가 주문 가능 금액을 초과해요.</div>
            )}
            {r.profit <= 0 && <div className="j-hint red">목표가에 체결돼도 수수료를 충당하지 못해요.</div>}
            <details>
              <summary>레버리지별 비교</summary>
              <div className="j-info">
                <p>
                  배율<b>초기증거금 / 필요 잔고</b>
                </p>
                {[...new Set([2, 3, 5, 10, 20, plan.leverage])]
                  .sort((a, b) => a - b)
                  .map((leverage) => {
                    const q = sizePlan({ ...plan, leverage })
                    return 'error' in q ? null : (
                      <p key={leverage}>
                        {leverage}×
                        <b>
                          {money(q.initial)} / {money(q.orderCost)}
                        </b>
                      </p>
                    )
                  })}
              </div>
            </details>
          </>
        )}
        <small className="j-foot">
          USDT 선물 · 입력가 체결 가정 · 펀딩과 슬리피지 제외 · 청산가 미반영
        </small>
        <label>
          계획 이름
          <input
            placeholder="예) 상단 저항 재시험"
            value={form.name}
            maxLength={70}
            onChange={(e) => form.title(e.target.value)}
          />
        </label>
        <label>
          진입 근거
          <textarea
            rows={2}
            placeholder="저장 후 매매일지에서도 작성할 수 있어요."
            maxLength={4000}
            value={form.note}
            onChange={(e) => form.write(e.target.value)}
          />
        </label>
        {!form.persisted && <small>기기에 설정을 저장하지 못했어요.</small>}
        <button
          className="j-primary"
          disabled={!ready || excess || 'error' in r}
          onClick={() => save(plan)}
        >
          <BookmarkPlus />
          {ready ? '매매 계획 저장' : '일지 연결 대기'}
        </button>
        <small className="j-foot">매매일지에만 저장해요. Gate에 주문을 보내지 않아요.</small>
      </div>
    </aside>
  )
}
