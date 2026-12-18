import { ChevronDown, Wallet } from 'lucide-react'
import type { ExchangeView } from './ExchangePanel.tsx'
import type { Position } from './exchange.ts'
import './exchange-summary.css'

const money = (value: number) =>
  value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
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

export function ExchangeSummary({ view, open, toggle, disabled }: {
  view: ExchangeView; open: boolean; toggle: () => void; disabled: boolean
}) {
  const { data, issue, status, hidden } = view
  const problem = issue || status === 'error'
  const label = issue ? '연동 확인' : status === 'error' ? '갱신 지연' : '조회 중'
  return (
    <div className="gate-slot">
      <button
        className="gate-trigger"
        aria-label="Gate 계좌와 주문"
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Gate 계좌와 주문"
        data-state={data ? 'ready' : problem ? 'warn' : 'waiting'}
        onClick={toggle}
        disabled={disabled}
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
    </div>
  )
}
