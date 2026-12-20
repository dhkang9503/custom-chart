import { useRef, type PointerEvent } from 'react'
import { clamp, price, type coordinates } from './model.ts'
import type { Levels } from './risk.ts'

type Key = keyof Levels
export type Guides = {
  levels: Partial<Levels>
  move?: (key: Key, n: number) => void
  points?: { name: string; t: number; p: number }[]
}

const styles = {
  stop: ['손절', '#ff8295'],
  target: ['익절', '#46dfbc'],
  entry: ['진입', '#87d3ff'],
} as const

export function TradeOverlay({ guides, co }: { guides: Guides; co: ReturnType<typeof coordinates> }) {
  const drag = useRef<{ id: number; y: number; price: number; unit: number } | undefined>(undefined)
  const { levels, move, points = [] } = guides
  const { w, h } = co
  if (h < 35 || w < 70) return null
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
        const [name, color] = styles[key]
        const top = clamp(y, Math.max(12, prev + gap), h - 12 - gap * (items.length - 1 - i))
        prev = top
        const down = (e: PointerEvent) => {
          if (!move || e.button !== 0) return
          e.currentTarget.setPointerCapture(e.pointerId)
          drag.current = { id: e.pointerId, y: e.clientY, price: p, unit: co.scale.range / h }
        }
        return (
          <div key={key} style={{ color }}>
            {y >= 0 && y < h && <i style={{ top: y }} />}
            <button
              style={{ top }}
              aria-label={name + '가 ' + (move ? '조절' : '표시')}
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
      {points.map(({ name, t, p }, i) => {
        const left = co.x(t),
          top = co.y(p)
        return left < 0 || left > w || top < 0 || top > h ? null : (
          <span className="trade-mark" key={i} style={{ left, top }} title={name + ' ' + price(p)}>
            <b>{name}</b>
          </span>
        )
      })}
    </div>
  )
}
