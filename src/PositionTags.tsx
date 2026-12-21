import { price, type Coords, type Drawing } from './model.ts'
import { type PositionShapes, positionLevelIndex, positionResult } from './position.ts'

const signed = (n: number) => (n > 0 ? '+' : '') + price(n, 2)
export const netRatio = (r: number) => (r > 0 ? '1 : ' + price(r, 2) : '이익 없음')

export function PositionTags({
  shapes,
  drawings,
  co,
  selected,
  hideAmounts,
}: {
  shapes: PositionShapes
  drawings: Drawing[]
  co: Coords
  selected?: string
  hideAmounts?: boolean
}) {
  const list = drawings.filter((d) => d.tool === 'position')
  if (!list.length) return null
  return (
    <div className="pos-tags" style={{ width: co.w, height: co.h }}>
      {list.map((d) => {
        const layout = shapes.get(d.id)
        if (!layout) return null
        const r = positionResult(d)
        const stop = d.points.at(-1)!
        const side = d.points.length === 1 ? '진입' : stop.p < d.points[0].p ? '롱' : '숏'
        const names = [side, '익절', '손절']
        const stats = !('error' in r)
          ? ['netR' in r ? netRatio(r.netR) : '', 'profit' in r ? signed(r.profit) : '', signed(-r.loss)]
          : []
        return (
          <div key={d.id} className="pos-shape" data-active={selected === d.id}>
            {layout.labels.map(({ i, x, y, width }) => {
              const level = positionLevelIndex(d, i)
              return (
                <div key={level} className={'pos-tag pos-l' + level} style={{ left: x, top: y, width }}>
                  <span>
                    {names[level]} {price(d.points[i].p)}
                  </span>
                  {width > 128 && (!hideAmounts || !level) && <b>{stats[level]}</b>}
                </div>
              )
            })}
          </div>
        )
      })}
    </div>
  )
}

export function PositionSummary({ drawing }: { drawing: Drawing }) {
  const r = positionResult(drawing)
  return (
    <section className="pos-summary" aria-label="포지션 계산 결과">
      {'error' in r ? (
        <span className="red">{r.error}</span>
      ) : (
        <>
          <b className={r.side === 'LONG' ? 'green' : 'red'}>
            {r.side === 'LONG' ? '롱' : '숏'} {drawing.risk!.leverage}×
          </b>
          {'netR' in r && (
            <span className="pos-ratio">
              손익비 <small>수수료 전 → 후</small>{' '}
              <b>
                1 : {price(r.grossR, 2)} → <em>{netRatio(r.netR)}</em>
              </b>
            </span>
          )}
          <span>
            초기증거금 <b>{price(r.initial, 2)} USDT</b>
          </span>
          <span>
            수량 <b>{r.quantity.toFixed(4)} BTC</b>
          </span>
          <span>
            {'profit' in r && (
              <>
                익절 <b className={r.profit > 0 ? 'green' : 'red'}>{signed(r.profit)}</b> ·{' '}
              </>
            )}
            손절 <b className="red">{signed(-r.loss)}</b> USDT
          </span>
        </>
      )}
    </section>
  )
}
