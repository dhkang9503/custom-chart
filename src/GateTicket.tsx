import { useLayoutEffect, useRef, useState } from 'react'
import { LockKeyhole, RefreshCw, X } from 'lucide-react'
import type { ExchangeSnapshot } from './exchange.ts'
import { price, type Drawing, type Period } from './model.ts'
import { positionPlan } from './position.ts'
import { getMember } from './room.ts'
import { samePlan, sizeTicket, ticketErrors, type ChartTicket } from './ticket.ts'
import './ticket.css'

export type TicketSelection = {
  drawing?: Drawing
  existing?: ChartTicket
  period: Period
  journal: boolean
}
type Action = 'place' | 'replace' | 'cancel'
const labels = { place: '지정가 주문', replace: '취소 후 재주문', cancel: '잔량 취소' }
const states = {
  pending: '접수 확인 중',
  unknown: '상태 미확인',
  open: '미체결',
  partial: '부분체결',
  filled: '체결 종료',
  cancelled: '취소 완료',
}
const quote = (n?: number | null) => (n ? price(n) : '미수신')
const signed = (n: number, digits = 2) => (n > 0 ? '+' : '') + price(n, digits)
const fresh = (data?: ExchangeSnapshot) =>
  data && Math.abs(Date.now() - data.syncedAt) < 45000 && data.orderEnabled && data.readOnly === false

export function GateTicket({
  selection,
  data,
  current,
  binance,
  conflict,
  close,
  reload,
}: {
  selection: TicketSelection
  data?: ExchangeSnapshot
  current?: Drawing
  binance?: number
  conflict: boolean
  close: () => void
  reload: () => void
}) {
  const modal = useRef<HTMLDialogElement>(null)
  const pass = useRef<HTMLInputElement>(null)
  const pending = useRef(false)
  const [action, confirm] = useState<Action>()
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ text: string; ok: boolean }>()
  useLayoutEffect(() => {
    const el = modal.current!
    el.showModal()
    return () => el.close()
  }, [])
  const { drawing, existing: old, period, journal } = selection
  const id = drawing?.id ?? old!.drawingId
  const live = data?.chartTickets?.find((t) => t.drawingId === id)
  const revised = drawing && positionPlan(drawing)
  const changed = !!old && !!revised && !samePlan(old.plan, revised)
  const canCancel = !!old && (old.status === 'open' || old.status === 'partial')
  const canEdit = changed && old?.status === 'open' && !old.filled
  const plan = action === 'cancel' || (old && !canEdit) ? old!.plan : revised!
  const r = sizeTicket(plan)
  const side = plan.entry > plan.stop ? '롱' : '숏'
  const gate = data?.gatePrice
  const diff = gate && binance ? gate - binance : undefined
  const setup = data?.orderSetup
  const locked = !data?.orderEnabled || data.readOnly !== false
  const stale =
    live?.orderId !== old?.orderId ||
    live?.status !== old?.status ||
    old?.created !== live?.created ||
    old?.filled !== live?.filled
  const editError =
    !revised ||
    !current ||
    current.tool !== 'position' ||
    !samePlan(revised, positionPlan(current)) ||
    conflict
      ? ticketErrors.drawing
      : 'error' in r
        ? r.error
        : !gate || !data
          ? 'Gate 시세를 확인할 수 없어요.'
          : data.position
            ? ticketErrors.position
            : data.orders.some((o) => o.id !== old?.orderId)
              ? ticketErrors.existing
              : old && (old.plan.entry > old.plan.stop) !== (plan.entry > plan.stop)
                ? '주문 방향은 변경할 수 없어요.'
                : data.gateLeverage !== plan.leverage
                  ? ticketErrors.leverage
                  : !old && data.account.available < r.orderCost
                    ? ticketErrors.funds
                    : (side === '롱' ? plan.entry >= gate : plan.entry <= gate)
                      ? ticketErrors.crossed
                      : ''
  const disabled = !fresh(data) || stale || busy
  const block = stale ? ticketErrors.changed : action !== 'cancel' && (!old || canEdit) ? editError : ''
  async function submit() {
    if (!action || pending.current || disabled || !fresh(data) || block || result) return
    const member = getMember()
    const password = pass.current?.value
    if (!member || !password || password.length < 16) return pass.current?.reportValidity()
    if (action === 'cancel' ? !canCancel : 'error' in r || (action === 'replace' ? !canEdit : !!old))
      return
    const ticket = {
      action,
      requestId: crypto.randomUUID().replaceAll('-', ''),
      at: Date.now(),
      drawingId: id,
      orderId: old?.orderId,
      password,
      ...(action !== 'cancel' &&
        !('error' in r) && {
          desk: journal ? 'journal' : 'cycle',
          period,
          plan,
          quantity: r.quantity,
          margin: r.marginLimit,
        }),
    }
    pending.current = true
    setBusy(true)
    if (pass.current) pass.current.value = ''
    try {
      const res = await fetch('/api/exchange/ticket', {
        method: 'POST',
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...member, ticket }),
      })
      const answer = await res.json()
      if (!res.ok || !['accepted', 'cancelled', 'partial'].includes(answer?.result)) {
        const msg = Object.hasOwn(ticketErrors, answer?.error)
          ? ticketErrors[answer.error]
          : ticketErrors.unknown
        setResult({ text: msg, ok: false })
      } else {
        setResult({
          text:
            answer.result === 'accepted'
              ? '지정가와 TP·SL 접수 확인 · #' + answer.orderId
              : answer.result === 'cancelled'
                ? '미체결 주문을 취소했어요.'
                : '체결분이 있어요. Gate에서 포지션과 TP·SL을 확인해 주세요.',
          ok: answer.result !== 'partial',
        })
      }
    } catch {
      setResult({ text: ticketErrors.unknown, ok: false })
    } finally {
      setBusy(false)
      reload()
      window.setTimeout(reload, 3000)
    }
  }

  function dismiss() {
    if (!pending.current || result) close()
  }
  return (
    <dialog
      ref={modal}
      aria-label="Gate 주문 확인"
      className="gt"
      onCancel={(e) => {
        e.preventDefault()
        dismiss()
      }}
    >
      <div className="gt-head">
        <div>
          <small>Gate · BTC_USDT 무기한</small>
          <h2>{action ? labels[action] + ' 확인' : old ? 'Gate 주문 관리' : 'Gate 주문 확인'}</h2>
        </div>
        <button aria-label="Gate 주문 새로고침" disabled={busy} onClick={reload}>
          <RefreshCw />
        </button>
        <button aria-label="Gate 주문 닫기" disabled={busy} onClick={dismiss}>
          <X />
        </button>
      </div>
      <div className="gt-scroll">
        <div className="gt-market">
          <span>Binance {quote(binance)}</span>
          <span>
            Gate {quote(gate)} {diff !== undefined && <b>({signed(diff, 1)})</b>}
          </span>
        </div>
        {old && (
          <div className="gt-note">
            <b>
              {states[old.status]} · {old.filled.toFixed(4)} / {old.quantity.toFixed(4)} BTC
            </b>
            {old.orderId && <div>주문 #{old.orderId}</div>}
            {canEdit && action !== 'cancel' && (
              <div>
                기존 진입 {price(old.plan.entry)} · SL {price(old.plan.stop)} · TP{' '}
                {price(old.plan.target)}
              </div>
            )}
            {canCancel && !changed && drawing && (
              <div>차트에서 가격을 옮긴 뒤 여기서 변경을 확정하세요.</div>
            )}
            {old.status === 'partial' && <div>체결분은 유지하고 미체결 잔량만 취소할 수 있어요.</div>}
            {old.protected !== undefined && (
              <div>
                {old.protected
                  ? '보유 수량의 TP·SL 확인 완료'
                  : 'TP·SL 보호 미확인 · Gate에서 즉시 확인하세요.'}
              </div>
            )}
          </div>
        )}
        <section className="gt-levels">
          <div>
            <strong>
              {side} {plan.leverage}× · {canEdit && action !== 'cancel' ? '변경안' : '지정가'}
            </strong>
            <b>{!('error' in r) && '손익비 1 : ' + price(r.netR, 2)}</b>
          </div>
          <div>
            <span>진입</span>
            <b>{price(plan.entry)}</b>
            <span>Post Only</span>
          </div>
          <div>
            <span>손절 SL</span>
            <b>{price(plan.stop)}</b>
            <b>{!('error' in r) && signed(-r.loss)}</b>
          </div>
          <div>
            <span>익절 TP</span>
            <b>{price(plan.target)}</b>
            <b>{!('error' in r) && signed(r.profit)}</b>
          </div>
        </section>
        {'error' in r ? (
          <p className="gt-warn">{r.error}</p>
        ) : (
          <>
            <div className="gt-details">
              <div>
                <span>기본 증거금 → 정수 한도</span>
                <b>
                  {price(r.rawMargin, 2)} → {price(r.marginLimit, 0)} USDT
                </b>
              </div>
              <div>
                <span>주문 수량</span>
                <b>{r.quantity.toFixed(4)} BTC</b>
              </div>
              <div>
                <span>수량 적용 증거금</span>
                <b>{price(r.margin, 2)} USDT</b>
              </div>
              <div>
                <span>수수료 예비분 포함 필요액</span>
                <b>{price(r.orderCost, 2)} USDT</b>
              </div>
              <div>
                <span>예상 왕복 수수료 · 손절 / 익절</span>
                <b>
                  {price(r.lossFees, 2)} / {price(r.winFees, 2)}
                </b>
              </div>
              <div>
                <span>Gate 설정 · 주문 가능</span>
                <b>
                  {data?.gateLeverage
                    ? (data.gateMode === 'CROSS' ? '교차' : '격리') + ' ' + data.gateLeverage + '×'
                    : '—'}{' '}
                  · {data ? price(data.account.available, 2) : '—'}
                </b>
              </div>
            </div>
            <small>
              손익은 설정 수수료를 반영한 USDT 예상치예요. TP·SL은 발동가이며 실제 체결가와 손실은 달라질
              수 있어요.
            </small>
          </>
        )}
        {result ? (
          <p role="status" className={result.ok ? 'gt-ok' : 'gt-warn'}>
            {result.text}
          </p>
        ) : locked ? (
          <div className="gt-note">
            <strong>
              <LockKeyhole /> {data ? '조회 전용 · 실주문 잠김' : '계좌 미연결 · 실주문 잠김'}
            </strong>
            {data?.setupPending && <div>{data.setupPending} 갱신 대기 중 · 계좌 조회만 가능해요.</div>}
            {setup && (
              <>
                <div>
                  {setup.paired
                    ? '주문 서명 연결 확인'
                    : !setup.server || !setup.worker
                      ? [!setup.server && 'EC2', !setup.worker && 'Worker'].filter(Boolean).join('·') +
                        ' 주문 서명 설정 필요'
                      : 'EC2·Worker 주문 서명 불일치'}
                </div>
                <div>
                  주문 스위치 {setup.enabled ? '켜짐' : '꺼짐'} · 확인 비밀번호{' '}
                  {setup.password ? '설정됨' : '미설정'}
                </div>
              </>
            )}
          </div>
        ) : (
          <>
            {block && <p className="gt-warn">{block}</p>}
            {action && (
              <div className="gt-confirm">
                <p>
                  {action === 'replace'
                    ? '기존 주문을 먼저 취소해요. 재주문이 실패하면 기존 주문은 복구되지 않아요.'
                    : action === 'cancel'
                      ? '위 주문의 남은 진입 수량만 취소해요. 체결분은 유지돼요.'
                      : '실제 Gate 계좌로 진입과 TP·SL을 함께 전송해요.'}
                </p>
                <label>
                  주문 확인 비밀번호
                  <input
                    ref={pass}
                    type="password"
                    required
                    minLength={16}
                    maxLength={128}
                    autoComplete="off"
                    placeholder="주문 전용 비밀번호"
                  />
                </label>
              </div>
            )}
          </>
        )}
      </div>
      <div className="gt-buttons">
        <button onClick={action && !result ? () => confirm(undefined) : dismiss} disabled={busy}>
          {action && !result ? '뒤로' : '닫기'}
        </button>
        {!result &&
          (action ? (
            <button className="gt-final" disabled={disabled || !!block} onClick={submit}>
              {busy ? '처리 중…' : '실제 ' + labels[action] + ' 확정'}
            </button>
          ) : (
            <>
              {canCancel && (
                <button disabled={disabled} className="gt-cancel" onClick={() => confirm('cancel')}>
                  잔량 취소
                </button>
              )}
              {(!old || canEdit) && (
                <button
                  className="gt-next"
                  disabled={disabled || !!block}
                  onClick={() => confirm(old ? 'replace' : 'place')}
                >
                  {old ? '변경 확인' : '주문 진행'}
                </button>
              )}
            </>
          ))}
      </div>
    </dialog>
  )
}
