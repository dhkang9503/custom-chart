import { PositionTags } from './PositionTags.tsx'
import { dragPosition, positionShapes, previewPosition } from './position.ts'
import { TradeOverlay, type Guides } from './TradeOverlay.tsx'
import { PositionRisk } from './PositionRisk.tsx'
import { orderName, orderPrice, orderTint, quantityText, type Overlay } from './gateLayers.ts'
import type { Plan } from './scenario.ts'
import type { Band } from './fibHistory.ts'
import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointer } from 'react'
import { fourHourBars, volumeZones } from './volumeProfile.ts'
import { VolumeTooltip } from './VolumeLayers.tsx'
import { Maximize2, Minimize2, RotateCcw } from 'lucide-react'
import { axis, bottom, hit, render, type BoxTag, type OrderTag } from './draw.ts'
import {
  clamp,
  coordinates,
  date,
  fullView,
  localView,
  price,
  snap,
  fibEndpoint,
  bucket,
  SPLIT,
  PAST_END,
  START,
  visibleBars,
  type Candle,
  type Drawing,
  type Magnet,
  type Point,
  type Side,
  type TimeAxis,
  type View,
  type XY,
  type Scale,
  DAY,
  HOUR,
} from './model.ts'

export type Cursor = {
  side: Side
  point: Point
  raw?: Point
  snapped: boolean
  touch?: boolean
  handle?: number
}
type Props = {
  guides?: Guides
  minute?: boolean
  plans?: Plan[]
  exchange?: Overlay
  hideAmounts?: boolean
  lockedIds: string[]
  preview?: Point[]
  side: Side
  data: Candle[]
  step: number
  view: View
  axis?: TimeAxis
  scale: Scale
  volume: boolean
  screenVolume: boolean
  profileHours?: Candle[]
  replay?: number
  lineMode: boolean
  base?: number
  ghost?: Candle[]
  expanded: boolean
  anchors: Point[]
  anchorOffset?: number
  cursor?: Cursor
  band?: Band
  drawings: Drawing[]
  draft?: Drawing
  selected?: string
  placing: boolean
  placingPosition: boolean
  onPositionPreview: (d?: Drawing) => void
  locked: boolean
  magnet: Magnet
  onView: (view: View) => void
  onCursor: (cursor?: Cursor) => void
  onPlace: (p: Point) => void
  onConfirm: () => void
  onSelect: (id?: string) => void
  onEdit: (d: Drawing) => void
  onExpand?: () => void
  focusPlan?: { title: string; exit: () => void }
  onReset: () => void
}
type Gesture = {
  origin: XY
  view: View
  scale: Scale
  start: number
  mode: 'pan' | 'draw' | 'edit' | 'scale' | 'inspect' | 'pinch' | 'cancel'
  target?: { d: Drawing; index: number }
  distance?: number
  cursorStart?: XY
  handle?: number
  moved?: boolean
  tapAction?: 'confirm' | 'dismiss'
}
const distance = (a: XY, b: XY) => Math.hypot(a.x - b.x, a.y - b.y)
const midpoint = (a: XY, b: XY) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
function position(event: ReactPointer<HTMLCanvasElement>): XY {
  const rect = event.currentTarget.getBoundingClientRect()
  return { x: event.clientX - rect.left, y: event.clientY - rect.top }
}

export default function Chart(props: Props) {
  const { data, side, step, view, scale, expanded, drawings, draft, cursor, selected, anchors } = props
  const canvas = useRef<HTMLCanvasElement>(null)
  const orderTags = useRef<OrderTag[]>([])
  const [details, setDetails] = useState<string[]>([])
  const orders = props.exchange?.orders.filter(o => details.includes(o.id))
    .sort((a,b) => orderPrice(b) - orderPrice(a)) ?? []
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const el = dialog.current
    if (el && !el.open) el.showModal()
    if (details.length && !orders.length) setDetails([])
  }, [details, orders.length])
  const boxTags = useRef<BoxTag[]>([])
  const [size, setSize] = useState({ w: 1, h: 1 })
  const [editing, setEditing] = useState<Drawing>()
  const pointers = useRef(new Map<number, XY>())
  const gesture = useRef<Gesture | null>(null)
  const editRef = useRef<Drawing | undefined>(undefined)
  const longPress = useRef(0)
  const lastTap = useRef<{ time: number; pos: XY }>({ time: 0, pos: { x: 0, y: 0 } })
  const { w, h } = size
  const co = coordinates(w, h, view, scale, step, props.axis)
  // Pan and zoom in shared screen time so the finger stays on the same candle
  // even when a gesture crosses a boundary with a different time ratio.
  const timeView = props.axis ? { ...props.axis.view, scale: view.scale } : view
  function setTimeView(next: View) {
    props.onView(props.axis ? localView(next, props.axis.fromAxis) : next)
  }
  const bars = useMemo(() => visibleBars(data, view, step), [data, view, step])
  const screenZones = useMemo(() => props.screenVolume ? volumeZones(bars, 'screen') : [],
    [bars, props.screenVolume])
  const last = bars.at(-1)
  const cutoff = last ? Math.min(last.t + step, props.replay ?? Date.now(), side === 0 ? PAST_END : Infinity) : 0
  const fourHourEnd = bucket(cutoff, 4 * HOUR)
  const closedFourHours = useMemo(() => props.profileHours && fourHourEnd
    ? fourHourBars(props.profileHours, fourHourEnd) : [],
    [props.profileHours, fourHourEnd])
  // Use the chart's price line, including when reviewing a historical trade.
  const majorZones = useMemo(() => closedFourHours.length && last
    ? volumeZones(closedFourHours, 'fourHour', last.c) : [], [closedFourHours, last?.c])
  const zones = [...majorZones, ...screenZones]
  const marker = side === 0 ? '#8ba9ff' : '#36cead'
  const start = side === 0 ? START : SPLIT,
    end = side === 0 ? bucket(PAST_END - 1, step) : Date.now()
  const label = side === 0 ? '과거' : '현재'

  useLayoutEffect(() => {
    const el = canvas.current!
    const observer = new ResizeObserver(([entry]) => {
      setSize({
        w: Math.max(1, entry.contentRect.width - axis),
        h: Math.max(1, entry.contentRect.height - bottom),
      })
    })
    observer.observe(el)
    return () => {
      observer.disconnect()
      clearTimeout(longPress.current)
    }
  }, [])

  const active = editing ? drawings.map((d) => (d.id === editing.id ? editing : d)) : drawings.slice()
  if (draft) {
    const point = cursor?.point
    active.push(!point ? draft : draft.tool === 'position'
      ? previewPosition(draft, point)
      : { ...draft, points: [...draft.points, point] })
  }
  const shapes = positionShapes(active, co, draft?.id ?? selected)
  useLayoutEffect(() => {
    orderTags.current = []
    boxTags.current = render(canvas.current!, {
      co,
      plans: props.plans,
      exchange: props.exchange,
      orderTags: orderTags.current,
      preview: props.preview,
      step,
      bars,
      zones,
      marker,
      anchors,
      band: props.band,
      anchorOffset: props.anchorOffset,
      drawings: active,
      shapes,
      selected: draft?.id ?? selected,
      volume: props.volume,
      lineMode: props.lineMode,
      base: props.base,
      cursor: cursor?.point,
      snapped: !!cursor?.snapped,
      ghost: props.ghost && visibleBars(props.ghost, view, step).map((b) => co.xy({ t: b.t, p: b.c })),
    })
  })
  function zoom(from: View, factor: number, oldX: number, newX: number) {
    const limit = props.minute ? step * 4000 : fullView(props.axis ? 1 : side, step).span * 2
    const span = clamp(from.span * factor, step * 6, Math.max(limit, from.span))
    const center = from.center + (oldX / w - 0.5) * from.span - (newX / w - 0.5) * span
    setTimeView({ center, span, scale: from.scale })
  }
  function scalePrice(from: View, initial: Scale, factor: number) {
    props.onView({
      ...from,
      scale: { mid: initial.mid, range: clamp(initial.range * factor, 1, 5000000) },
    })
  }
  const wheelHandler = useRef<(event: WheelEvent) => void>(() => {})
  wheelHandler.current = (event) => {
    event.preventDefault()
    const x = event.clientX - canvas.current!.getBoundingClientRect().left
    const factor = Math.exp(clamp(event.deltaY * 0.0018, -0.45, 0.45))
    props.onCursor()
    if (x >= w) scalePrice(view, scale, factor)
    else zoom(timeView, factor, x, x)
  }
  useLayoutEffect(() => {
    const el = canvas.current!
    const listener = (event: WheelEvent) => wheelHandler.current(event)
    el.addEventListener('wheel', listener, { passive: false })
    return () => el.removeEventListener('wheel', listener)
  }, [])
  function inspect(pos: XY, touch = false, handle?: number) {
    const position = props.placingPosition ||
      (handle !== undefined && drawings.some(d => d.id === selected && d.tool === 'position'))
    const result = snap({ x: clamp(pos.x, 0, w), y: clamp(pos.y, 0, h) }, co, data, props.magnet,
      position ? drawings : undefined)
    props.onCursor({ side, ...result, touch, handle })
    return result.point
  }
  // Re-evaluate the original position when switching modes. A linked cursor has no raw position.
  useLayoutEffect(() => {
    if (cursor?.raw && w > 1 && h > 1) inspect(co.xy(cursor.raw), cursor.touch, cursor.handle)
  }, [props.magnet, props.placingPosition])
  function down(event: ReactPointer<HTMLCanvasElement>) {
    if (event.button !== 0 || !data.length) return
    const pos = position(event)
    const touch = event.pointerType !== 'mouse'
    event.currentTarget.setPointerCapture(event.pointerId)
    pointers.current.set(event.pointerId, pos)
    const common = { origin: pos, view: timeView, scale, start: performance.now() }
    if (pointers.current.size > 1) {
      clearTimeout(longPress.current)
      const [a, b] = pointers.current.values()
      gesture.current = {
        ...common,
        mode: 'pinch',
        origin: midpoint(a, b),
        distance: Math.max(5, distance(a, b)),
      }
      if (editRef.current?.tool === 'position') props.onPositionPreview()
      setEditing(undefined)
      editRef.current = undefined
      props.onCursor()
      return
    }
    if (pos.x >= w) {
      gesture.current = { ...common, view, mode: 'scale' }
      return
    }
    const current = cursor?.touch && touch ? co.xy(cursor.point) : undefined
    if (current && current.x >= 0 && current.x <= w && current.y >= 0 && current.y <= h) {
      gesture.current = {
        ...common,
        mode: 'inspect',
        cursorStart: current,
        handle: cursor?.handle,
        tapAction: props.placing || cursor?.handle !== undefined ? 'confirm' : 'dismiss',
      }
      return
    }
    if (props.placing) {
      gesture.current = { ...common, mode: touch ? 'inspect' : 'draw', cursorStart: pos }
      inspect(pos, touch)
      return
    }
    const editable = drawings.filter(d => !props.lockedIds.includes(d.id))
    const target = hit(editable, co, pos, selected, boxTags.current.filter(t => !props.lockedIds.includes(t.id)), shapes)
    if (target && !props.locked && target.d.id === selected) {
      if (touch && target.index >= 0) {
        const anchor = target.d.points[target.index]
        // A price line is editable along its whole length, even if the anchor is off screen.
        const point = target.d.tool === 'position' ? { t: co.t(pos.x), p: anchor.p } : anchor
        gesture.current = { ...common, mode: 'inspect', cursorStart: co.xy(point), handle: target.index }
        const raw = { t: co.t(co.xy(point).x), p: point.p }
        props.onCursor({ side, point, raw, snapped: !!point.snapped, touch, handle: target.index })
        return
      }
      gesture.current = { ...common, mode: 'edit', target }
      return
    }
    gesture.current = { ...common, mode: 'pan', target: props.locked ? undefined : target }
    longPress.current = window.setTimeout(() => {
      if (gesture.current?.mode === 'pan') {
        gesture.current.mode = 'inspect'
        gesture.current.cursorStart = pos
        inspect(pos, touch)
      }
    }, 330)
  }
  function edit(g: Gesture, pos: XY) {
    const { d, index } = g.target!
    if (d.tool === 'position') {
      const endpoint = index >= 0 && props.magnet === 'weak' ? fibEndpoint(pos,co,drawings) : undefined
      const dp = endpoint ? endpoint.point.p - d.points[index].p : co.p(pos.y)-co.p(g.origin.y)
      const next = dragPosition(d,index,dp,co.t(pos.x)-co.t(g.origin.x))
      editRef.current = next
      setEditing(next)
      props.onPositionPreview(next)
      props.onCursor()
      return
    }
    const points = d.points.slice()
    if (index >= 0) {
      points[index] = inspect(pos)
    } else {
      const dt = co.t(pos.x) - co.t(g.origin.x),
        dp = co.p(pos.y) - co.p(g.origin.y)
      points.forEach((p, i) => {
        points[i] = { t: p.t + dt, p: p.p + dp }
      })
    }
    editRef.current = { ...d, points }
    setEditing(editRef.current)
  }
  function move(event: ReactPointer<HTMLCanvasElement>) {
    const pos = position(event)
    const g = gesture.current
    if (!g || !pointers.current.has(event.pointerId)) {
        if (!g && event.pointerType === 'mouse') {
          if (pos.x < w && pos.y < h) inspect(pos)
          else if (cursor?.raw) props.onCursor()
        }
      return
    }
    pointers.current.set(event.pointerId, pos)
    if (distance(pos, g.origin) > 4) clearTimeout(longPress.current)
    if (g.mode === 'pinch') {
      const [a, b] = pointers.current.values()
      if (a && b) zoom(g.view, g.distance! / Math.max(distance(a, b), 5), g.origin.x, midpoint(a, b).x)
    } else if (g.mode === 'inspect' && g.cursorStart) {
      if (!g.moved && distance(pos, g.origin) < 2) return
      g.moved = true
      // Each drag starts at the visible crosshair, regardless of where the finger lands.
      const next = {
        x: g.cursorStart.x + (pos.x - g.origin.x),
        y: g.cursorStart.y + (pos.y - g.origin.y),
      }
      inspect(next, event.pointerType !== 'mouse', g.handle)
    } else if (g.mode === 'draw') inspect(pos)
    else if (g.mode === 'edit' && distance(pos, g.origin) > 2) edit(g, pos)
    else if (g.mode === 'scale') scalePrice(g.view, g.scale, Math.exp((pos.y - g.origin.y) * 0.008))
    else if (g.mode === 'pan' && distance(pos, g.origin) > 4) {
      props.onCursor()
      const center = g.view.center - ((pos.x - g.origin.x) * g.view.span) / w
      const manual = g.view.scale
        ? { ...g.scale, mid: g.scale.mid + ((pos.y - g.origin.y) * g.scale.range) / h }
        : undefined
      setTimeView({ ...g.view, center, scale: manual })
    }
  }
  function up(event: ReactPointer<HTMLCanvasElement>, cancel = false) {
    clearTimeout(longPress.current)
    pointers.current.delete(event.pointerId)
    const g = gesture.current
    if (!g) return
    const pos = position(event)
    if (!cancel) {
      const tap = !g.moved && distance(pos, g.origin) < 5 && performance.now() - g.start < 330
      if (tap && g.tapAction === 'confirm') props.onConfirm()
      if (g.mode === 'draw') {
        const p = inspect(pos)
        props.onPlace(p)
        props.onCursor()
      }
      if (g.mode === 'edit' && editRef.current) {
        props.onEdit(editRef.current)
        props.onCursor()
      }
      if ((g.mode === 'pan' || g.mode === 'scale' || g.tapAction === 'dismiss') && tap) {
        const tag = g.mode === 'pan' && orderTags.current.find(t =>
          pos.x >= t.left && pos.x <= t.right && pos.y >= t.top && pos.y <= t.bottom)
        if (tag) {
          lastTap.current.time = 0
          setDetails(tag.group.orders.map(o => o.id))
          props.onCursor()
        } else {
          const last = lastTap.current
          if (g.start - last.time < 310 && distance(pos, last.pos) < 22) {
            if (g.mode === 'scale') props.onView({ ...view, scale: undefined })
            else props.onReset()
            props.onCursor()
            lastTap.current.time = 0
          } else {
            lastTap.current = { time: g.start, pos }
            props.onSelect(g.target?.d.id)
            if (g.target || g.tapAction === 'dismiss') props.onCursor()
            else if (g.mode === 'pan') inspect(pos, event.pointerType !== 'mouse')
          }
        }
      }
    }
    gesture.current = pointers.current.size ? { ...g, mode: 'cancel' } : null
    if (editRef.current?.tool === 'position') props.onPositionPreview()
    setEditing(undefined)
    editRef.current = undefined
  }
  const rangeStart = bars[0]?.t ?? start,
    rangeEnd = bars.at(-1)?.t ?? end
  const showFull =
    view.span >= fullView(side, step).span * 0.99 &&
    Math.abs(view.center - fullView(side, step).center) < view.span * 0.02
  const periodText = (t: number) =>
    date(t) +
    (step < DAY && !showFull && view.span < DAY * 3 ? ' ' + new Date(t).toISOString().slice(11, 16) : '')
  const delta = bars.length ? (bars.at(-1)!.c / bars[0].o - 1) * 100 : 0
  return (
    <section className={'panel side' + side} aria-label={label + ' 차트'}>
      <div className="panel-title">
        <strong>
          <i />
          {label} 사이클
        </strong>
        {props.focusPlan ? (
          <button
            className="sc-focused"
            onClick={props.focusPlan.exit}
            title="시나리오 집중 보기 종료"
            aria-label="시나리오 집중 보기 종료"
          >
            <span>{props.focusPlan.title}</span> ×
          </button>
        ) : (
          <>
            <span className="range">
              {periodText(showFull ? start : rangeStart)} <em>–</em>{' '}
              {showFull && side === 1 ? '현재' : periodText(showFull ? end : rangeEnd)}
            </span>
            <span className={'rangeDelta ' + (delta >= 0 ? 'green' : 'red')}>
              {delta >= 0 ? '+' : ''}
              {price(delta, 1)}%
            </span>
          </>
        )}
        <div className="spacer" />
        {props.exchange?.position && !props.exchange.hidden.some(l => l === 'position' || l === 'tp' || l === 'sl') && (
          <PositionRisk gate={props.exchange} placement="chart" hideAmounts={props.hideAmounts} />
        )}
        {view.scale && (
          <button className="auto" onClick={() => props.onView({ ...view, scale: undefined })}>
            자동
          </button>
        )}
        {props.onExpand && (
          <button
            aria-label={label + ' 차트 ' + (expanded ? '축소' : '확대')}
            title="차트 확대 / 축소"
            onClick={props.onExpand}
          >
            {expanded ? <Minimize2 /> : <Maximize2 />}
          </button>
        )}
      </div>
      <div className="plot">
        <canvas
          ref={canvas}
          aria-label={label + ' BTCUSDT 캔들'}
          className={props.placing ? 'drawing' : ''}
          onPointerDown={down}
          onPointerMove={move}
          onPointerUp={(e) => up(e)}
          onPointerCancel={(e) => up(e, true)}
          onPointerLeave={(e) => {
            if (!gesture.current && e.pointerType === 'mouse') props.onCursor()
          }}
        />
        <PositionTags shapes={shapes} drawings={active} co={co} selected={draft?.id ?? selected} hideAmounts={props.hideAmounts} />
        {props.guides && <TradeOverlay guides={props.guides}
          positionLabels={props.guides.positionId ? shapes.get(props.guides.positionId)?.labels : undefined} co={co} bars={bars} step={step} />}
        {!!zones.length && cursor?.raw && !props.placing && !editing && cursor.handle === undefined &&
          <VolumeTooltip zones={zones} point={cursor.raw} co={co} />}
        {!!orders.length && props.exchange && (
          <dialog className="box-editor order-detail" aria-label="Gate 주문 상세" ref={dialog}
            onCancel={() => setDetails([])} onKeyDown={e => e.stopPropagation()}
            onClick={e => { if (e.target === dialog.current) setDetails([]) }}>
            <div className="box-head">
              <h2 style={{ color: orderTint(orders[0]) }}>Gate {orderName(orders[0], props.exchange.position)}</h2>
              <small>{orders.length}건 · {orders[0].closeAll ? '전량' :
                quantityText(orders.reduce((sum, o) => sum + o.remainingQuantity, 0)) + ' BTC'}</small>
              <button onClick={() => setDetails([])} aria-label="주문 상세 닫기">닫기</button>
            </div>
            <div className="box-rows">
              {orders.map(o => <div className="ex-row" key={o.id}>
                <span>{price(orderPrice(o), 1)} USDT
                  {o.triggerPrice !== null && <small> 발동 후 {o.price ? '지정가 ' + price(o.price,1) : '시장가'}</small>}
                </span>
                <b>{o.closeAll ? '전량' : quantityText(o.remainingQuantity) + ' BTC'}</b>
              </div>)}
            </div>
          </dialog>
        )}
        {!bars.length && data.length > 0 && (
          <button className="recenter" onClick={props.onReset}>
            <RotateCcw />
            차트로 돌아가기
          </button>
        )}
      </div>
    </section>
  )
}
