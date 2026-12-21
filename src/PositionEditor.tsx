import { useEffect, useRef, useState } from 'react'
import { BookmarkPlus, Check, ChartNoAxesCombined, X } from 'lucide-react'
import { money, type Drawing } from './model.ts'
import { sideName } from './journal.ts'
import { sizePlan } from './risk.ts'
import { isActive } from './room.ts'
import { positionLabels, positionPlan, priceKeys, settingsOf, tick, withPlan } from './position.ts'
import {
  decimal,
  readPreferences,
  riskSettings,
  type Account,
  type Preferences,
} from './positionDefaults.ts'

export type PlanNotes = { title: string; thesis: string }
export function PositionEditor({
  drawing,
  account,
  quote,
  ready,
  close,
  apply,
  saving,
}: {
  drawing: Drawing
  account?: Account
  quote?: number
  ready: boolean
  saving: boolean
  close: () => void
  apply: (next: Drawing, prefs: Preferences, save?: PlanNotes) => void
}) {
  const modal = useRef<HTMLDialogElement>(null)
  const initial = positionPlan(drawing)
  const pct = drawing.risk!.percent
  const [values, set] = useState(() => ({
    ...readPreferences(),
    entry: String(initial.entry),
    target: String(initial.target),
    stop: String(initial.stop),
    leverage: String(initial.leverage),
    risk: String(pct ?? initial.budget),
    unit: pct ? '%' : 'USDT',
    entryRate: String(initial.entryRate),
    exitRate: String(initial.exitRate),
    takerRate: String(initial.takerRate),
  }))
  const [notes, note] = useState({ title: '', thesis: '' })
  const [showPlan, show] = useState(saving)
  const [frozen, freeze] = useState(pct !== undefined)
  const auto = isActive() && !values.manual
  const balance = auto ? account?.balance : decimal(values.balance)
  const validBalance = balance != null && Number.isFinite(balance) && balance > 0
  const available = auto ? account?.available : balance
  const settings = riskSettings(values, balance)
  if (frozen) settings.budget = initial.budget
  const plan = {
    ...settingsOf(settings),
    entry: tick(decimal(values.entry)),
    target: tick(decimal(values.target)),
    stop: tick(decimal(values.stop)),
  }
  const r = sizePlan(plan)
  const excess = validBalance && plan.budget > balance!
  const badPercent = settings.percent != null && !(settings.percent > 0 && settings.percent <= 100)
  const disabled =
    excess || badPercent || 'error' in r || Math.max(plan.entry, plan.stop, plan.target) >= 1e9
  const [feesOpen, showFees] = useState(false)
  useEffect(() => {
    const el = modal.current!
    el.showModal()
    return () => el.close()
  }, [])
  const patch = (delta: Partial<typeof values>) => {
    if ('risk' in delta || 'unit' in delta || 'balance' in delta || 'manual' in delta) freeze(false)
    set((old) => ({ ...old, ...delta }))
  }
  function unit(next: string) {
    const amount = next === 'USDT' ? plan.budget : validBalance ? (plan.budget * 100) / balance! : NaN
    patch({ unit: next, risk: amount > 0 ? String(+amount.toFixed(8)) : '' })
    if (!validBalance && next === '%') showFees(true)
  }
  function finish(save: boolean) {
    if (!disabled && (!save || ready))
      apply(withPlan(drawing, plan, settings.percent), values, save ? notes : undefined)
  }
  const input = (k: keyof Omit<typeof values, 'manual' | 'unit'>, name: string, placeholder = '0') => (
    <label key={k}>
      {name}
      <input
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
    <dialog
      className="box-editor pos-editor"
      aria-label="포지션 설정"
      ref={modal}
      onKeyDown={(e) => e.stopPropagation()}
      onCancel={close}
      onClick={(e) => {
        if (e.target === modal.current) close()
      }}
    >
      <div className="j-side">
        <div className="j-head">
          <ChartNoAxesCombined />
          <h2>{showPlan ? '매매 계획 저장' : '포지션 설정'}</h2>
          {r.side && <b className={r.side === 'LONG' ? 'green' : 'red'}>{sideName(r.side)}</b>}
          <span className="spacer" />
          <button onClick={close} aria-label="변경 취소">
            <X />
          </button>
        </div>
        <div className="j-scroll">
          {showPlan && (
            <div className="pos-notes">
              <label>
                계획 이름
                <input
                  value={notes.title}
                  placeholder="예) 상단 저항 재시험"
                  maxLength={70}
                  onChange={(e) => note({ ...notes, title: e.target.value })}
                />
              </label>
              <label>
                진입 근거
                <textarea
                  rows={2}
                  value={notes.thesis}
                  placeholder="저장 후 매매일지에서도 작성할 수 있어요."
                  maxLength={4000}
                  onChange={(e) => note({ ...notes, thesis: e.target.value })}
                />
              </label>
            </div>
          )}
          <div className="j-row">
            <small>가격 · USDT</small>
            <button className="j-link" disabled={!quote} onClick={() => patch({ entry: String(quote) })}>
              현재가로 진입가 설정
            </button>
          </div>
          <div className="j-fields pos-prices">
            {priceKeys.map((k, i) => input(k, positionLabels[i]))}
          </div>
          <div className="j-fields j-limit">
            <div>
              {input('risk', '리스크 · 1회 손실 한도', '한도')}
              <select
                aria-label="손실 한도 단위"
                value={values.unit}
                onChange={(e) => unit(e.target.value)}
              >
                <option>USDT</option>
                <option>%</option>
              </select>
            </div>
            {input('leverage', '레버리지 (배)')}
          </div>
          {values.unit === '%' && (
            <div className="j-row">
              <small>
                {frozen ? '저장된 한도' : '잔고 기준'} · {money(plan.budget)} USDT
              </small>
              {frozen && (
                <button className="j-link" disabled={!validBalance} onClick={() => freeze(false)}>
                  현재 잔고로 재계산
                </button>
              )}
              {!validBalance && <small>기준 잔고를 확인해 주세요.</small>}
            </div>
          )}
          {badPercent && <p className="j-hint red">잔고 비율은 0% 초과 100% 이하로 입력해 주세요.</p>}
          <details className="j-fees" open={feesOpen} onToggle={(e) => showFees(e.currentTarget.open)}>
            <summary>
              {auto ? 'Gate' : '수동'} 잔고 {money(balance)} · 수수료 {values.entryRate}% /{' '}
              {values.exitRate}%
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
              {r.profit <= 0 && (
                <div className="j-hint red">목표가에 체결돼도 수수료를 충당하지 못해요.</div>
              )}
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
          <small>작도와 매매 계획에만 반영돼요. 실제 주문은 전송하지 않아요.</small>
        </div>
        <div className="box-save">
          {showPlan ? (
            <>
              <button onClick={() => show(false)}>설정으로</button>
              <button type="submit" disabled={disabled || !ready} onClick={() => finish(true)}>
                <BookmarkPlus />
                {ready ? '매매 계획 저장' : '일지 연결 대기'}
              </button>
            </>
          ) : (
            <>
              <button
                onClick={() => {
                  show(true)
                  modal.current?.querySelector('.j-scroll')?.scrollTo(0, 0)
                }}
              >
                <BookmarkPlus />
                계획 저장
              </button>
              <button type="submit" disabled={disabled} onClick={() => finish(false)}>
                <Check />
                작도에 적용
              </button>
            </>
          )}
        </div>
      </div>
    </dialog>
  )
}
