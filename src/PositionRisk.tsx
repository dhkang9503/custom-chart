import { useMemo } from 'react'
import type { ExchangeSnapshot } from './exchange.ts'
import { positionOutlook } from './gateLayers.ts'
import { price } from './model.ts'

type Props = {
  gate: ExchangeSnapshot
  placement: 'chart' | 'journal'
  hideAmounts?: boolean
}

const basis = 'Gate 평단과 전량 TP/SL 발동가 기준 · 수수료, 펀딩비, 슬리피지 제외'

function Amount({ pnl }: { pnl?: number }) {
  if (pnl == null) return <b>—</b>
  return (
    <b className={pnl > 0 ? 'green' : pnl < 0 ? 'red' : undefined}>
      {pnl > 0 ? '+' : ''}{price(pnl, 2)}
    </b>
  )
}

export function PositionRisk({ gate: { position, orders }, placement, hideAmounts }: Props) {
  const outlook = useMemo(() => position && positionOutlook(position, orders), [position, orders])
  if (!outlook) return null
  const { tp, sl, ratio } = outlook
  const reward = ratio == null ? '—' : '1 : ' + price(ratio, 2)
  if (placement === 'chart') {
    if (!tp && !sl) return null
    return (
      <div className="chart-risk" title={basis}>
        <span className="risk-ratio">손익비 <b>{reward}</b></span>
        {!hideAmounts && (
          <span className="risk-amounts">
            <span>익절 <Amount pnl={tp?.pnl} /></span>
            <span>손절 <Amount pnl={sl?.pnl} /></span>
            <small>USDT</small>
          </span>
        )}
      </div>
    )
  }
  return (
    <div className="j-risk" title={basis}>
      <p>손익비<b>{reward}</b></p>
      <p>
        <span>예상 익절 {tp && <span>{price(tp.trigger)}</span>}</span>
        <span><Amount pnl={tp?.pnl} />{tp && ' USDT'}</span>
      </p>
      <p>
        <span>예상 손절 {sl && <span>{price(sl.trigger)}</span>}</span>
        <span><Amount pnl={sl?.pnl} />{sl && ' USDT'}</span>
      </p>
      <small>{!tp || !sl ? '전량 TP와 SL이 각각 하나씩 있어야 손익비가 표시돼요.'
        : ratio == null ? '예상 이익과 손실이 모두 있을 때 손익비가 표시돼요.'
        : '발동가 기준 · 수수료, 펀딩비, 슬리피지 제외'}</small>
    </div>
  )
}
