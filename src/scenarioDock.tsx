import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { GripVertical } from 'lucide-react'
import { clamp } from './model.ts'

const layoutKey = 'fractal.scenarioDock.v1'
const landscape = '(orientation: landscape) and (min-width: 951px) and (min-height: 551px)'
type Preference = { hidden?: boolean; ratio?: number }
function readPreference(): Preference {
  try {
    const pref = JSON.parse(localStorage.getItem(layoutKey) ?? '{}')
    return {
      hidden: pref.hidden === true,
      ratio: Number.isFinite(pref.ratio) ? pref.ratio : undefined,
    }
  } catch {
    return {}
  }
}

// These are local display preferences, never part of a shared chart revision.
export function useScenarioDock() {
  const [pref, setPref] = useState(readPreference)
  const [wide, setWide] = useState(() => matchMedia(landscape).matches)
  useEffect(() => {
    const media = matchMedia(landscape)
    const change = () => setWide(media.matches)
    media.addEventListener('change', change)
    return () => media.removeEventListener('change', change)
  }, [])
  useEffect(() => {
    try {
      localStorage.setItem(layoutKey, JSON.stringify(pref))
    } catch {
      // The current session still supports resizing with storage disabled.
    }
  }, [pref])
  return {
    wide,
    open: wide && !pref.hidden,
    toggle: () => setPref((p) => ({ ...p, hidden: !p.hidden })),
    ratio: pref.ratio,
    resize: (ratio?: number) => setPref((p) => ({ ...p, ratio })),
  }
}

export function DockDivider({ resize, ratio }: ReturnType<typeof useScenarioDock>) {
  const divider = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(window.innerWidth)
  useEffect(() => {
    const observer = new ResizeObserver(([board]) => setWidth(board.contentRect.width))
    observer.observe(divider.current!.parentElement!)
    return () => observer.disconnect()
  }, [])
  const min = 320 / width
  const fraction = clamp(ratio ?? (window.innerWidth >= 1320 ? 0.25 : 0.3), min, 0.44)

  function drag(e: PointerEvent<HTMLDivElement>) {
    const el = e.currentTarget
    if (!el.hasPointerCapture(e.pointerId)) return
    const board = el.parentElement!.getBoundingClientRect()
    resize(clamp((board.right - e.clientX) / board.width, 320 / board.width, 0.44))
  }
  function adjust(e: KeyboardEvent<HTMLDivElement>) {
    const board = e.currentTarget.parentElement!.getBoundingClientRect()
    const current = board.right - e.currentTarget.getBoundingClientRect().right
    if (e.key === 'Home') resize()
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const next = current + (e.key === 'ArrowLeft' ? 24 : -24)
      resize(clamp(next / board.width, 320 / board.width, 0.44))
    } else return
    e.preventDefault()
  }
  return (
    <div
      ref={divider}
      role="separator"
      className="sc-divider"
      aria-label="시나리오 패널 너비 조절"
      aria-controls="scenario-panel"
      aria-orientation="vertical"
      aria-valuemin={Math.round(min * 100)}
      aria-valuemax={44}
      aria-valuenow={Math.round(fraction * 100)}
      aria-valuetext={`시나리오 너비 ${Math.round(fraction * 100)}%`}
      tabIndex={0}
      title="드래그로 너비 조절 · 더블 클릭으로 초기화"
      onKeyDown={adjust}
      onDoubleClick={() => resize()}
      onPointerDown={(e) => {
        if (e.isPrimary && e.button === 0) e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={drag}
    >
      <GripVertical />
    </div>
  )
}
