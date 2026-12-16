import { useRef, useState } from 'react'
import { ChevronDown, Eye, EyeOff, RefreshCw, Wallet, X } from 'lucide-react'
import type { ExchangeView } from './ExchangePanel.tsx'
import type { ExchangeSnapshot, Position } from './exchange.ts'
import { RiskControl } from './RiskControl.tsx'
import './exchange-summary.css'

const hideKey = 'fractal.hideGateAmounts.v1'
const money = (value: number) =>
  value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const clock = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul',
  hourCycle: 'h23',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
})

function Side({ position }: { position: Position | null }) {
  if (!position)
    return (
      <span className="gate-flat">
        <span>포지션 </span>없음
      </span>
    )
  const long = position.side === 'LONG'
  return (
    <b className={long ? 'gate-long' : 'gate-short'}>
      {long ? '롱' : '숏'}
      {position.leverage ? <span> {position.leverage}×</span> : null}
    </b>
  )
}

function Pnl({ value }: { value: number }) {
  return (
    <b className={value > 0 ? 'green' : value < 0 ? 'red' : ''}>
      {value > 0 ? '+' : ''}
      {money(value)}
    </b>
  )
}

function Account({ data }: { data: ExchangeSnapshot }) {
  const { account, position, orders } = data
  return (
    <>
      <div className="gate-balance">
        <span>선물 잔고</span>
        <strong>
          {money(account.balance)} <small>USDT</small>
        </strong>
      </div>
      <dl className="gate-grid">
        <div>
          <dt>순자산</dt>
          <dd>{money(account.equity)}</dd>
        </div>
        <div>
          <dt>주문 가능</dt>
          <dd>{money(account.available)}</dd>
        </div>
        <div>
          <dt>포지션 증거금</dt>
          <dd>{money(account.positionMargin)}</dd>
        </div>
        <div>
          <dt>주문 증거금</dt>
          <dd>{money(account.orderMargin)}</dd>
        </div>
      </dl>
      <div className="gate-position">
        <div>
          <strong>BTCUSDT</strong>
          <Side position={position} />
          {position && <span>{position.marginMode === 'CROSS' ? '교차' : '격리'}</span>}
        </div>
        {position && (
          <dl>
            <div>
              <dt>보유 수량</dt>
              <dd>{position.quantity.toLocaleString('en-US', { maximumFractionDigits: 8 })} BTC</dd>
            </div>
            <div>
              <dt>진입 평단</dt>
              <dd>{money(position.entryPrice)} USDT</dd>
            </div>
            <div>
              <dt>미실현 손익</dt>
              <dd>
                <Pnl value={position.unrealizedPnl} /> USDT
              </dd>
            </div>
          </dl>
        )}
        <dl>
          <div>
            <dt>활성 주문</dt>
            <dd>{orders.length}건</dd>
          </div>
        </dl>
      </div>
    </>
  )
}

// Reuse the chart's single authenticated poll. Amount visibility stays on this device.
export function ExchangeSummary({ view }: { view: ExchangeView }) {
  const { data, issue, status, refreshing, reload } = view
  const dialog = useRef<HTMLDialogElement>(null)
  const [open, setOpen] = useState(false)
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem(hideKey) === '1'
    } catch {
      return false
    }
  })
  function toggleAmounts() {
    setHidden(!hidden)
    try {
      localStorage.setItem(hideKey, hidden ? '0' : '1')
    } catch {
      // The switch still works for this tab when storage is unavailable.
    }
  }
  const problem =
    issue === 'disabled'
      ? '운영 Worker의 EXCHANGE_ROOM_ID와 PROXY_SECRET 설정을 확인해 주세요.'
      : issue === 'denied'
        ? '이 공유 차트에는 Gate 조회 권한이 없어요.'
        : status === 'error'
          ? view.problem || '계좌 갱신이 지연되어 이전 잔고와 포지션을 숨겼어요.'
          : ''
  const label = issue ? '연동 확인' : status === 'error' ? '갱신 지연' : '조회 중'
  return (
    <div className="gate-slot">
      <button
        className="gate-trigger"
        aria-label="Gate 계좌 요약"
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Gate 계좌 요약"
        data-state={data ? 'ready' : problem ? 'warn' : 'waiting'}
        onClick={() => {
          dialog.current?.showModal()
          setOpen(true)
        }}
      >
        <span className="gate-mark">
          <Wallet />
        </span>
        <span className="gate-name">Gate</span>
        {data ? (
          <>
            {!hidden && (
              <span className="gate-amount">
                {money(data.account.balance)} <small>USDT</small>
              </span>
            )}
            <Side position={data.position} />
            {!hidden && data.position && (
              <span className="gate-pnl">
                <Pnl value={data.position.unrealizedPnl} />
              </span>
            )}
          </>
        ) : (
          <span className="gate-state">{label}</span>
        )}
        <ChevronDown />
      </button>
      <dialog
        ref={dialog}
        className="gate-summary"
        aria-label="Gate 선물 계좌"
        onClose={() => setOpen(false)}
        onKeyDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          if (e.target === e.currentTarget) e.currentTarget.close()
        }}
      >
        {open && (
          <div className="gate-content">
            <div className="gate-heading">
              <Wallet />
              <strong>Gate 선물</strong>
              {data && <span>{data.canTrade ? '실주문 가능' : '읽기 전용'}</span>}
              <button aria-label="계좌 요약 닫기" onClick={() => dialog.current?.close()}>
                <X />
              </button>
            </div>
            {data ? (
              <Account data={data} />
            ) : (
              <div className="gate-note" role="status">
                <strong>{label}</strong>
                {problem || 'Gate에서 계좌 정보를 가져오고 있어요.'}
              </div>
            )}
            {data && (
              <RiskControl
                key={data.risk?.revision ?? 'unknown'}
                isDefault
                value={data.risk?.percent}
                equity={data.account.equity}
                busy={view.savingRisk}
                apply={view.saveRisk}
              />
            )}
            {view.riskError && <div role="status" className="gate-note">{view.riskError}</div>}
            <div className="gate-foot">
              {data && (
                <button onClick={toggleAmounts}>
                  {hidden ? <EyeOff /> : <Eye />} {hidden ? '상단 금액 표시' : '상단 금액 숨기기'}
                </button>
              )}
              <button disabled={refreshing} onClick={reload} aria-label="계좌 다시 조회">
                {refreshing ? '조회 중' : data ? clock.format(data.syncedAt) + ' KST' : '다시 조회'}
                <RefreshCw />
              </button>
            </div>
          </div>
        )}
      </dialog>
    </div>
  )
}
