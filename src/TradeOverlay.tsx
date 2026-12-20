import { useRef, type PointerEvent } from 'react'
import { clamp, price, type Candle, type Coords } from './model.ts'
import { tradeMarks, type TradePoint } from './replay.ts'
import { localStamp } from './journal.ts'
import type { Levels } from './risk.ts'

type Key = keyof Levels
export type Guides = {
  levels: Partial<Levels>
  labels?: Partial<Record<Key, string>>
  move?: (key: Key, n: number) => void
  points?: TradePoint[]
}

const styles = {
  stop: ['손절', '#ff8295'],
  target: ['익절', '#46dfbc'],
  entry: ['진입', '#ffb547'],
} as const

export function TradeOverlay({
  guides,
  co,
  bars,
  step,
}: {
  guides: Guides
  co: Coords
  bars: Candle[]
  step: number
}) {
  const drag = useRef<{ id: number; y: number; price: number; unit: number } | undefined>(undefined)
  const { levels, move, points = [] } = guides
  const { w, h } = co
  if (h < 35 || w < 70) return null
  const marks = tradeMarks(points, bars, co, step)
  const items = (Object.keys(styles) as Key[])
    .flatMap((key) => {
      const p = levels[key]
      return p && Number.isFinite(p) && p > 0 ? [{ key, p, y: co.y(p) }] : []
    })
    .sort((a, b) => a.y - b.y)
  const gap = Math.min(27, (h - 24) / Math.max(1, items.length - 1))
  let prev = -gap
  return (
    <div className="trade-guide" style={{ width: w, height: h }}>
      {items.map(({ key, p, y }, i) => {
        const [defaultName, color] = styles[key]
        const name = guides.labels?.[key] ?? defaultName
        const top = clamp(y, Math.max(12, prev + gap), h - 12 - gap * (items.length - 1 - i))
        prev = top
        // On phones the fill often sits under its own right-aligned price tag.
        const left = marks.some(m => m.x > Math.max(w / 2, w - 135) &&
          (Math.abs(m.y - top) < 18 || Math.abs(m.labelY - top) < 22))
        const down = (e: PointerEvent) => {
          if (!move || e.button !== 0) return
          e.currentTarget.setPointerCapture(e.pointerId)
          drag.current = { id: e.pointerId, y: e.clientY, price: p, unit: co.scale.range / h }
        }
        return (
          <div key={key} style={{ color }}>
            {y >= 0 && y < h && <i className={key} style={{ top: y }} />}
            <button
              style={left ? { top, left: 4, right: 'auto' } : { top }}
              aria-label={guides.labels?.[key] ? name + ' ' + price(p) : name + '가 ' + (move ? '조절' : '표시')}
              disabled={!move}
              onPointerDown={down}
              onPointerMove={(e) => {
                const d = drag.current
                if (d && d.id === e.pointerId && e.currentTarget.hasPointerCapture(e.pointerId))
                  move?.(key, Math.max(0.1, d.price + (d.y - e.clientY) * d.unit))
              }}
              onLostPointerCapture={() => {
                drag.current = undefined
              }}
              onKeyDown={(e) => {
                if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                  e.preventDefault()
                  move?.(key, Math.max(0.1, p + (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 10 : 0.1)))
                }
              }}
            >
              {y < 0 ? '↑ ' : y > h ? '↓ ' : ''}
              {name} {price(p)}
            </button>
          </div>
        )
      })}
      {marks.map(({ point, x, y, wick, labelX, labelY }) => {
        const { name, p, t } = point
        const description = name + ' ' + localStamp(t) + ' KST · ' + price(p)
        return (
          <div
            role="img"
            aria-label={description}
            className={'trade-event ' + (name === '진입' ? 'entry' : 'exit')}
            key={name}
          >
            {Math.abs(wick - y) > 4 && (
              <span
                className="trade-gap"
                style={{ left: x, top: Math.min(y, wick), height: Math.abs(wick - y) }}
              />
            )}
            <span className="trade-mark" style={{ left: x, top: y }} />
            <b style={{ left: labelX, top: labelY }}>{name}</b>
          </div>
        )
      })}
    </div>
  )
}
