import { positionHit, positionLevelIndex, positionShapes, type PositionShapes } from './position.ts'
import { groupOrders, orderName, orderTint, quantityText, protective, type Overlay, type OrderGroup } from './gateLayers.ts'
import { type Plan } from './scenario.ts'
import type { Band } from './fibHistory.ts'
import { profiles, type VolumeZone } from './volumeProfile.ts'
import {
  anchorNames,
  boxCaption,
  boxColor,
  drawingColor,
  extended,
  clamp,
  date,
  price,
  percent,
  ratios,
  closest,
  type Candle,
  type Drawing,
  type Coords,
  type Point,
  type XY,
  DAY,
  HOUR,
} from './model.ts'

type Ctx = CanvasRenderingContext2D
export const up = '#21c5a1',
  down = '#f46477'
const muted = '#8c98aa',
  grid = '#202733',
  ink = '#edf1f8',
  accent = '#ffb455'
const fibColors = ['#a2afc3', '#fa748f', '#ffb55c', '#f6da79', '#37cf9f', '#5bbeee', '#a2afc3']
// Hex alpha for drawing strokes (50% / 70%) and small labels (85%).
const drawingAlpha = { normal: '80', selected: 'b3', label: 'd9' }
const typeface = 'ui-monospace, "SFMono-Regular", Consolas, "Liberation Mono", monospace'
export const axis = 69,
  bottom = 24

function line(ctx: Ctx, a: XY, b: XY, color: string, width = 1, dash: number[] = []) {
  ctx.strokeStyle = color
  ctx.lineWidth = width
  ctx.setLineDash(dash)
  ctx.beginPath()
  ctx.moveTo(a.x, a.y)
  ctx.lineTo(b.x, b.y)
  ctx.stroke()
  ctx.setLineDash([])
}
function priceLine(ctx: Ctx, w: number, y: number, tint: string, kind: 'last' | 'entry' | 'exit') {
  const alpha = kind === 'last' ? 'a0' : '80'
  line(ctx, { x: 0, y }, { x: w, y }, tint + alpha, 1, kind === 'entry' ? [] : [3, 4])
}
function text(
  ctx: Ctx,
  label: string,
  x: number,
  y: number,
  color = muted,
  align: CanvasTextAlign = 'left',
  size = 11,
) {
  ctx.fillStyle = color
  ctx.font = size + 'px ' + typeface
  ctx.textAlign = align
  ctx.textBaseline = 'middle'
  ctx.fillText(label, x, y)
}
function chip(ctx: Ctx, label: string, x: number, y: number, bg: string, fg = ink, width?: number) {
  ctx.font = '11px ' + typeface
  const w = width ?? ctx.measureText(label).width + 12
  ctx.fillStyle = bg
  ctx.beginPath()
  ctx.roundRect(x - w / 2, y - 9.5, w, 19, 3)
  ctx.fill()
  text(ctx, label, x, y + 0.5, fg, 'center')
}
function dot(ctx: Ctx, pos: XY, color: string, r: number) {
  ctx.beginPath()
  ctx.arc(pos.x, pos.y, r, 0, 2 * Math.PI)
  ctx.fillStyle = '#0c111b20'
  ctx.fill()
  ctx.lineWidth = 1.7
  ctx.strokeStyle = color + 'cc'
  ctx.stroke()
}

type Segment = [XY, XY]
type Rect = { left: number; right: number; top: number; bottom: number }
export type BoxTag = Rect & { id: string }
export function boxBounds(d: Drawing, co: Coords): Rect {
  const [a, b] = d.points.map(co.xy)
  return {
    left: Math.min(a.x, b.x),
    right: Math.max(a.x, b.x, d.extendRight ? co.w : -Infinity),
    top: Math.min(a.y, b.y),
    bottom: Math.max(a.y, b.y),
  }
}
function toRight(a: XY, b: XY, w: number): Segment {
  const [left, right] = a.x <= b.x ? [a, b] : [b, a]
  if (left.x === right.x || right.x >= w) return [left, right]
  return [left, { x: w, y: right.y + ((right.y - left.y) * (w - right.x)) / (right.x - left.x) }]
}
function segments(d: Drawing, co: Coords): Segment[] {
  const [a, b, c] = d.points.map(co.xy)
  if (d.tool === 'horizontal') {
    const x = extended(d) ? 0 : Math.max(0, a.x)
    return x > co.w ? [] : [[{ x, y: a.y }, { x: co.w, y: a.y }]]
  }
  if (!b) return []
  switch (d.tool) {
    case 'position': return []
    case 'measure':
    case 'box': {
      const { left, right, top, bottom } = boxBounds(d, co)
      const tl = {x:left, y:top}, tr = {x:right, y:top}
      const bl = {x:left, y:bottom}, br = {x:right, y:bottom}
      const edges: Segment[] = [[bl,tl], [tl,tr], [bl,br]]
      // An open-ended band has no vertical edge at the price axis.
      if (!d.extendRight) edges.push([tr,br])
      return edges
    }
    case 'fib': {
      const left = Math.min(a.x, b.x)
      const end = Math.max(a.x, b.x)
      const right = d.extendRight ? Math.max(end, co.w) : end
      return ratios.map((r) => {
        const y = d.flip ? a.y + r * (b.y - a.y) : b.y + r * (a.y - b.y)
        return [
          { x: left, y },
          { x: right, y },
        ]
      })
    }
    case 'line': {
      if (d.extendRight) return [toRight(a, b, co.w)]
      // Preserve the direction of previously saved rays.
      if (!d.ray || b.x === a.x) return [[a, b]]
      const x = b.x > a.x ? co.w : 0
      return [[a, { x, y: a.y + ((b.y - a.y) * (x - a.x)) / (b.x - a.x) }]]
    }
    case 'channel': {
      if (!c) return [[a, b]]
      const end = { x: c.x + b.x - a.x, y: c.y + b.y - a.y }
      return d.extendRight ? [toRight(a, b, co.w), toRight(c, end, co.w)] : [[a, b], [c, end]]
    }
  }
}
function distance(p: XY, [a, b]: Segment) {
  const dx = b.x - a.x,
    dy = b.y - a.y
  const k = clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1), 0, 1)
  return Math.hypot(p.x - a.x - k * dx, p.y - a.y - k * dy)
}
export function hit(drawings: Drawing[], co: Coords, mouse: XY, selected?: string, tags: BoxTag[] = [], shapes = positionShapes(drawings,co,selected)) {
  // Selected price bars and the newest position take priority over background drawings.
  const positions = drawings.filter(d => d.tool === 'position').reverse()
    .sort((a,b) => Number(b.id === selected) - Number(a.id === selected))
  let inside
  for (const d of positions) {
    const found = positionHit(d, co, mouse, shapes)
    if (found && found.index >= 0) return found
    inside ??= found
  }
  const tag = tags.find(r => mouse.x >= r.left && mouse.x <= r.right && mouse.y >= r.top && mouse.y <= r.bottom)
  if (tag) {
    const d = drawings.find(d => d.id === tag.id)
    if (d) return { d, index: -1 }
  }
  const ordered = drawings
    .slice()
    .reverse()
    .sort((a, b) => Number(b.id === selected) - Number(a.id === selected))
  for (const d of ordered) {
    if (d.tool === 'position') continue
    const i = d.points.findIndex((p) => Math.hypot(co.xy(p).x - mouse.x, co.y(p.p) - mouse.y) < 13)
    if (i >= 0) return { d, index: i }
    if (segments(d, co).some((s) => distance(mouse, s) < 8)) return { d, index: -1 }
  }
  return inside
}

function paintPosition(ctx: Ctx, d: Drawing, co: Coords, selected: boolean, fill: boolean, shapes: PositionShapes) {
  const shape = shapes.get(d.id)
  if (!shape) return
  const { left, right, ys } = shape
  const x = Math.max(0, left), end = Math.min(right, co.w)
  ys.forEach((y,i) => {
    const tint = [accent, up, down][positionLevelIndex(d, i)]
    if (fill) {
      if (i) {
        ctx.fillStyle = tint + (selected ? '33' : '21')
        ctx.fillRect(x, ys[0], end-x, y-ys[0])
      }
    } else {
      line(ctx, {x,y}, {x:end,y}, tint+(selected?'e0':'a8'), selected ? 1.5 : 1)
      if (selected) dot(ctx, {x:clamp(left,6,co.w-6),y}, tint, 4)
    }
  })
}

function paintChannelBand(ctx: Ctx, d: Drawing, co: Coords, selected: boolean) {
  // Use the displayed rails, including any extension and the offset of the third point.
  const [[a, b], [c, end]] = segments(d, co)
  const color = drawingColor(d)
  ctx.beginPath()
  ctx.moveTo(a.x, a.y)
  ctx.lineTo(b.x, b.y)
  ctx.lineTo(end.x, end.y)
  ctx.lineTo(c.x, c.y)
  ctx.closePath()
  ctx.fillStyle = color + (selected ? '10' : '0c')
  ctx.fill()

  const midpoint = (p: XY, q: XY) => ({ x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 })
  line(ctx, midpoint(a, c), midpoint(b, end), color + (selected ? '99' : '6b'), 1.2, [4, 4])
}

function paintDrawing(ctx: Ctx, d: Drawing, co: Coords, selected: boolean, step: number) {
  const segs = segments(d, co)
  const [a, b] = d.points.map(co.xy)
  const box = d.tool === 'box'
  const color = drawingColor(d)
  const alpha = box && d.boxTone ? (selected ? 'ff' : 'be') : selected ? drawingAlpha.selected : drawingAlpha.normal
  const dash = d.projected || d.boxTone === 'reference' ? [5, 4] : []
  if (b && (box || d.tool === 'measure')) {
    const r = boxBounds(d, co)
    ctx.fillStyle = color + (d.boxTone ? '18' : '11')
    ctx.fillRect(r.left, r.top, r.right - r.left, r.bottom - r.top)
  }
  if (b && d.tool === 'measure') {
    // A visual extension must not alter the measured delta or bar count.
    const [start, end] = d.points
    const delta = end.p - start.p
    const label =
      price(delta) +
      '  ' +
      percent((delta / start.p) * 100) +
      '  ·  ' +
      Math.abs(Math.round((end.t - start.t) / step)) +
      '봉'
    chip(
      ctx,
      label,
      clamp((a.x + b.x) / 2, 105, co.w - 105),
      clamp(Math.min(a.y, b.y) - 14, 12, co.h - 12),
      d.tone ? '#101926d9' : '#23475b' + alpha,
      d.tone ? color : ink + drawingAlpha.label,
    )
    line(ctx, a, b, color + alpha, 1, [3, 3])
  }
  if (b && d.tool === 'fib') {
    line(ctx, a, b, (d.tone ? color : '#a7b4c6') + alpha, 1, [4, 5])
    const [p, q] = d.flip ? [d.points[1], d.points[0]] : d.points
    const spacing = Math.abs(a.y - b.y)
    const [start, end] = segs[0]
    const lx = Math.max(0, start.x) + 4
    const available = Math.min(co.w, end.x) - lx - 4
    ctx.font = '10.5px ' + typeface
    for (const [i, [from, to]] of segs.entries()) {
      const tint = d.projected || d.tone ? color : fibColors[i]
      if (i) {
        ctx.fillStyle = tint + '08'
        ctx.fillRect(from.x, from.y, to.x - from.x, segs[i - 1][0].y - from.y)
      }
      line(ctx, from, to, tint + alpha, selected ? 1.7 : 1, dash)
      if (available <= 0) continue
      if (spacing < 120 && i % 2 !== 0) continue
      if (spacing < 58 && i !== 0 && i !== 6) continue
      if (spacing < 18 && i === 6) continue
      const full = ratios[i] + '  ' + price(q.p + ratios[i] * (p.p - q.p))
      const label = ctx.measureText(full).width <= available ? full : String(ratios[i])
      const width = ctx.measureText(label).width
      if (width > available) continue
      const ly = from.y < 14 ? from.y + 8 : from.y - 7
      ctx.fillStyle = '#0e131d' + alpha
      ctx.fillRect(lx - 2, ly - 6, width + 4, 12)
      text(ctx, label, lx, ly, tint + drawingAlpha.label, 'left', 10.5)
    }
  } else {
    for (const [a, b] of segs) line(ctx, a, b, color + alpha, selected ? 2.1 : 1.45, dash)
    if (d.tool === 'horizontal' && segs.length)
      chip(ctx, price(d.points[0].p), co.w - 39, a.y, d.tone ? '#101926d9' : '#315388' + alpha,
        d.tone ? color : ink + drawingAlpha.label)
  }
  if (selected && !box) for (const p of d.points) dot(ctx, co.xy(p), ink, 5)
}

function ticks(span: number, pixels: number, gap: number) {
  const raw = (span * gap) / pixels
  const power = 10 ** Math.floor(Math.log10(raw))
  return ([1, 2, 2.5, 5, 10].find((n) => n * power >= raw) ?? 10) * power
}
function timeGrid(ctx: Ctx, co: Coords) {
  const { w, h, view } = co
  const min = co.t(0),
    max = co.t(w)
  const gap = (view.span * (w < 500 ? 64 : 102)) / w
  const byMonths = gap >= 28 * DAY
  const interval =
    [
      HOUR / 12, HOUR / 6, HOUR / 4, HOUR / 2,
      HOUR,
      2 * HOUR,
      4 * HOUR,
      6 * HOUR,
      12 * HOUR,
      DAY,
      2 * DAY,
      3 * DAY,
      4 * DAY,
      7 * DAY,
      10 * DAY,
      14 * DAY,
      21 * DAY,
      28 * DAY,
    ].find((x) => x >= gap) ?? 28 * DAY
  const months = [1, 2, 3, 4, 6, 12, 24, 48, 96].find((n) => n * 31 * DAY >= gap) ?? 120
  const start = new Date(min)
  let month = Math.floor(start.getUTCMonth() / months) * months
  let t = byMonths ? Date.UTC(start.getUTCFullYear(), month) : Math.ceil(min / interval) * interval
  let lastX = -Infinity
  for (; t < max; t = byMonths ? Date.UTC(start.getUTCFullYear(), (month += months)) : t + interval) {
    const x = Math.round(co.x(t)) + 0.5
    if (x < 22 || x > w - 20 || x - lastX < 56) continue
    lastX = x
    const stamp = new Date(t).toISOString()
    const label = byMonths
      ? stamp.slice(0, 7).replace('-', '.')
      : interval < DAY && stamp.slice(11, 16) !== '00:00'
        ? stamp.slice(11, 16)
        : stamp.slice(5, 10).replace('-', '/')
    line(ctx, { x, y: 0 }, { x, y: h }, grid)
    text(ctx, label, x, h + 12, muted, 'center', 10.5)
  }
}
function compress(bars: Candle[], co: Coords) {
  if (bars.length <= co.w) return bars
  const reduced: Candle[] = []
  for (const bar of bars) {
    const last = reduced.at(-1)
    if (last && Math.floor(co.x(last.t)) === Math.floor(co.x(bar.t))) {
      last.h = Math.max(last.h, bar.h)
      last.l = Math.min(last.l, bar.l)
      last.c = bar.c
      last.v += bar.v
    } else reduced.push({ ...bar })
  }
  return reduced
}

// Scenario guides are separate from hit-tested drawings and their undo stack.
export type OrderTag = Rect & { group: OrderGroup }
function paintPlans(ctx: Ctx, co: Coords, plans: Plan[], preview?: Point[], exchange?: Overlay, orderTags?: OrderTag[]) {
  const { w, h } = co
  const occupied: Rect[] = []
  const tags: { label: string; y: number; tint: string; group?: OrderGroup }[] = []
  const purple = '#c0a1ff'
  function guide(p: number, label: string, tint: string, dash: number[] = [5,4]) {
    const y = co.y(p)
    if (y < 0 || y > h) return
    line(ctx, { x: 0, y }, { x: w, y }, tint + 'c2', 1.35, dash)
    tags.push({ label: label + ' ' + price(p, Number.isInteger(p) ? 0 : 1), y, tint })
  }
  function path(points: Point[]) {
    let prev: XY | undefined
    for (const pt of points) {
      const cur = co.xy(pt)
      if (prev) line(ctx, prev, cur, purple + 'dd', 1.9, [5, 4])
      dot(ctx, cur, purple, 3)
      prev = cur
    }
    if (prev && points.length > 1) {
      const before = co.xy(points.at(-2)!)
      const slope = Math.atan2(prev.y - before.y, prev.x - before.x)
      for (const d of [-0.5, 0.5])
        line(
          ctx,
          prev,
          { x: prev.x - 10 * Math.cos(slope + d), y: prev.y - 10 * Math.sin(slope + d) },
          purple,
          1.6,
        )
    }
  }
  for (const p of plans) {
    for (const v of p.support) guide(v, '지지', '#8cb7ff', [7, 5])
    for (const v of p.resistance) guide(v, '저항', purple, [7, 5])
    path(p.path)
  }
  if (exchange) {
    const pos = exchange.position
    const hidden = exchange.hidden ?? []
    // Draw ordinary orders first. When space is tight the last labels (TP/SL
    // and the average entry) win, without moving the underlying price lines.
    const groups = groupOrders(exchange.orders.filter(o =>
      !hidden.includes(o.kind === 'TP' ? 'tp' : o.kind === 'SL' ? 'sl' : 'open')
    ), co.y)
    groups.sort((a,b) => Number(protective(a.orders[0])) - Number(protective(b.orders[0])))
    for (const group of groups) {
      const { high, low, orders, quantity } = group
      const first = orders[0]
      const guard = protective(first)
      const top = co.y(high), end = co.y(low)
      const outside = end < 0 || top > h
      if (outside && !guard) continue
      const tint = orderTint(first)
      const name = orderName(first, pos)
      const multi = orders.length > 1
      const range = price(high, 1) + (high !== low ? '–' + price(low, 1) : '')
      const total = multi ? ' ×' + orders.length : ''
      const amount = !guard && !first.closeAll ? ' · ' + quantityText(quantity) + ' BTC' : ''
      const arrow = outside ? (end < 0 ? ' ↑' : ' ↓') : ''
      const y = outside ? (end < 0 ? 11 : h - 11) :
        (Math.max(0, top) + Math.min(end, h)) / 2
      if (multi && end > top) {
        ctx.fillStyle = tint + '12'
        ctx.fillRect(0, top, w, end - top)
      }
      for (const at of top === end ? [top] : [top, end]) {
        if (at < 0 || at > h) continue
        if (guard && first.closeAll) priceLine(ctx, w, at, tint, 'exit')
        else if (guard) line(ctx, { x: 0, y: at }, { x: w, y: at }, tint + 'e0', 1.4, [7, 4])
        else line(ctx, { x: 0, y: at }, { x: w, y: at }, tint + 'a5', 1, [3, 5])
      }
      ctx.font = '11px ' + typeface
      const base = name + total + ' ' + range + arrow
      const label = ctx.measureText(base + amount).width + 22 <= w ? base + amount : base
      tags.push({ label, tint, y, group })
    }
    if (pos && !hidden.includes('position')) {
      const y = co.y(pos.entryPrice)
      const side = pos.side === 'LONG' ? 'Gate 롱' : 'Gate 숏'
      const tint = '#ffb547'
      // Each device has its own zoom. Never draw a price line at a clamped price.
      if (y < 0 || y > h) {
        tags.push({
          label: side + ' ' + price(pos.entryPrice, 1) + (y < 0 ? ' ↑' : ' ↓'),
          y: y < 0 ? 11 : h - 11,
          tint,
        })
      } else {
        priceLine(ctx, w, y, tint, 'entry')
        tags.push({ label: side + ' ' + price(pos.entryPrice, Number.isInteger(pos.entryPrice) ? 0 : 1), y, tint })
      }
    }
    const cells = new Set<string>()
    if (!hidden.includes('fills')) for (const f of exchange.fills) {
      const at = co.xy({ t: f.at, p: f.price, snapped: true })
      if (at.x < 0 || at.x > w || at.y < 0 || at.y > h) continue
      const key = [Math.round(at.x / 8), Math.round(at.y / 8), f.side].join('/')
      if (cells.has(key)) continue
      cells.add(key)
      dot(ctx, at, f.side === 'BUY' ? up : down, 3)
    }
  }
  if (preview) path(preview)
  // Keep the underlying price exact even when tags need to move apart.
  const visible = tags.slice(-Math.max(1, Math.floor(h / 21))).sort((a, b) => a.y - b.y)
  let last = -11
  for (const [i, { label, y, tint, group }] of visible.entries()) {
    ctx.font = '11px ' + typeface
    const size = Math.min(w - 6, Math.ceil(ctx.measureText(label).width) + 18)
    const at = clamp(y, last + 21, h - 11 - (visible.length - i - 1) * 21)
    last = at
    const right=w-4
    const bounds = { left:right-size-4, right:w, top:at-10.5, bottom:at+10.5 }
    occupied.push(bounds)
    if (group) orderTags?.push({ ...bounds, group })
    if (Math.abs(y - at) > 2) line(ctx, { x:right-size, y: at }, { x:right-size-12, y }, tint + 'b0')
    chip(ctx, label, right-size/2, at, '#0e1726d6', tint, size)
    ctx.fillStyle = tint
    ctx.fillRect(right-2, at - 7, 2, 14)
  }
  return occupied
}

// Fit labels in the free space between wicks, trade tags and earlier labels.
// The underlying prices never move, even if a connector is needed.
function paintBoxLabels(ctx: Ctx, boxes: Drawing[], co: Coords, bars: Candle[], step: number,
  occupied: Rect[], selected?: string) {
  const tags: BoxTag[] = []
  if (!boxes.length || co.h < 24 || co.w < 48) return tags
  const candles = bars.map(b => {
    const x = co.x(b.t), pad = clamp((co.x(b.t + step) - x) * .35, 1, 17) + 3
    return {left:x-pad, right:x+pad, top:co.y(b.h)-2, bottom:co.y(b.l)+2}
  })
  const font = '600 11px system-ui, sans-serif'
  ctx.font = font
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  const order = boxes.slice().reverse().sort((a,b) => Number(b.id === selected) - Number(a.id === selected))
  for (const d of order) {
    const caption = boxCaption(d)
    if (!caption) continue
    const r = boxBounds(d, co)
    if (r.right < 0 || r.left > co.w || r.bottom < 0 || r.top > co.h) continue
    const start = Math.max(0, r.left), end = Math.min(co.w, r.right)
    const middle = (Math.max(0,r.top) + Math.min(co.h,r.bottom)) / 2
    const target = clamp(ctx.measureText(caption).width + 20, 42, Math.min(co.w * .65, 202))
    let best: BoxTag | undefined
    let score = -Infinity
    for (const dy of [0, -23, 23, -46, 46]) {
      const y = clamp(middle + dy, 12, co.h - 12)
      const blockers = [...occupied, ...tags, ...candles]
        .filter(b => b.top <= y+11 && b.bottom >= y-11)
        .sort((a,b) => b.right - a.right)
      let right = Math.min(co.w - 5, Math.max(end - 5, start + target))
      for (const block of [...blockers, {left:0,right:0}]) {
        const left = Math.max(4, block.right + 4, right - target)
        const width = right - left
        const value = width - Math.abs(y-middle) * .55 - Math.abs(end-right) * .04
        if (right >= start && width >= 42 && value > score) {
          best = {id:d.id, left, right, top:y-10, bottom:y+10}
          score = value
        }
        right = Math.min(right, block.left - 4)
        if (right < start) break
      }
      if (best && best.right - best.left >= target - .1) break
    }
    if (!best) continue
    const {left, right, top} = best
    const y = top + 10, color = boxColor(d)
    let label = caption
    const letters = Array.from(caption)
    while (letters.length && ctx.measureText(label).width > right-left-19) {
      letters.pop()
      label = letters.join('') + '…'
    }
    if (y < r.top || y > r.bottom)
      line(ctx, {x:right-4,y:clamp(y,r.top,r.bottom)}, {x:right-4,y}, color+'bb')
    ctx.fillStyle = '#0b111cf5'
    ctx.beginPath()
    ctx.roundRect(left, top, right-left, 20, 5)
    ctx.fill()
    ctx.strokeStyle = color+'88'
    ctx.lineWidth = 1
    ctx.stroke()
    ctx.fillStyle = color
    ctx.fillRect(left+4,top+4,2,12)
    ctx.fillText(label, left+11, y+.5)
    tags.push(best)
  }
  return tags
}

function paintVolumeZones(ctx: Ctx, co: Coords, zones: VolumeZone[]) {
  for (const zone of zones) {
    const top = co.y(zone.high), end = co.y(zone.low)
    if (end < 0 || top > co.h) continue
    const color = profiles[zone.source].color
    const height = Math.max(1, end - top)
    // Map 4H volume relative to the global maximum to an opacity of 6–18%.
    const alpha = zone.fourHour
      ? Math.round(255 * (0.03 + 0.15 * zone.fourHour.strength)).toString(16).padStart(2, '0')
      : zone.rank === 1 ? '2e' : zone.rank <= 3 ? '1f' : '0f'
    ctx.fillStyle = color + alpha
    ctx.fillRect(0, top, co.w, height)
    // Keep both edge marks visible even where the two profiles overlap.
    ctx.fillStyle = color + 'bb'
    ctx.fillRect(zone.source === 'fourHour' ? 1 : 5, top, 3, height)
    if (zone.poc !== undefined) {
      const y = co.y(zone.poc)
      line(ctx, {x: 0, y}, {x: co.w, y}, color + 'bf', 1, [2, 4])
    }
  }
}

export type PaintOptions = {
  shapes?: PositionShapes
  zones?: VolumeZone[]
  plans?: Plan[]
  exchange?: Overlay
  orderTags?: OrderTag[]
  preview?: Point[]
  step: number
  bars: Candle[]
  co: Coords
  band?: Band
  drawings: Drawing[]
  selected?: string
  anchors: Point[]
  anchorOffset?: number
  cursor?: Point
  snapped: boolean
  volume: boolean
  lineMode: boolean
  base?: number
  ghost?: XY[]
  marker: string
}
export function render(canvas: HTMLCanvasElement, options: PaintOptions): BoxTag[] {
  const ctx = canvas.getContext('2d')!
  const { co, step, drawings, selected, anchors, cursor, snapped, volume, base, lineMode, ghost } =
    options
  const { w, h } = co
  if (w < 1 || h < 1) return []
  const ratio = Math.min(3, window.devicePixelRatio || 1)
  const cw = Math.round((w + axis) * ratio),
    ch = Math.round((h + bottom) * ratio)
  if (canvas.width !== cw || canvas.height !== ch) {
    canvas.width = cw
    canvas.height = ch
  }
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
  ctx.fillStyle = '#0e131d'
  ctx.fillRect(0, 0, w + axis, h + bottom)
  const bars = compress(options.bars, co)
  const last = options.bars.at(-1)
  const format = (n: number) =>
    base ? percent((n / base - 1) * 100) : price(n, co.scale.range < 70 ? 1 : 0)
  const increment = ticks(co.scale.range, h, h < 220 ? 32 : 41)
  timeGrid(ctx, co)
  const lastY = last ? co.y(last.c) : -100
  for (let n = Math.ceil(co.p(h) / increment) * increment; n < co.p(0); n += increment) {
    const y = Math.round(co.y(n)) + 0.5
    if (y < 8 || y > h - 7) continue
    line(ctx, { x: 0, y }, { x: w, y }, grid)
    if (Math.abs(lastY - y) > 19) text(ctx, format(n), w + axis - 7, y, muted, 'right')
  }
  line(ctx, { x: w + 0.5, y: 0 }, { x: w + 0.5, y: h }, grid)
  line(ctx, { x: 0, y: h + 0.5 }, { x: w, y: h + 0.5 }, grid)
  ctx.save()
  ctx.beginPath()
  ctx.rect(0, 0, w, h)
  ctx.clip()
  if (options.zones) paintVolumeZones(ctx, co, options.zones)
  if (options.band) {
    const band = options.band
    const x = Math.max(0, co.xy({ t: band.from, p: band.top }).x)
    const top = co.y(band.top), bottom = co.y(band.bottom)
    if (x < w && top < h && bottom > 0) {
      ctx.fillStyle = '#96b4ff1a'
      ctx.fillRect(x, top, w - x, bottom - top)
      for (const y of [top,bottom])
        line(ctx, {x,y}, {x:w,y}, '#96b4ff99', 1, [5,4])
      text(ctx, '과거 80% · '+band.r.toFixed(3), w-5, Math.max(10,top+10),'#bacfff','right',10)
    }
  }
  // Paint the bands under the candles so neither body nor wick changes colour.
  for (const d of drawings) {
    if (d.tool === 'channel' && d.points.length === 3) paintChannelBand(ctx, d, co, d.id === selected)
  }
  const shapes = options.shapes ?? positionShapes(drawings,co,selected)
  const positions = drawings.filter(d => d.tool === 'position')
    .sort((a,b) => Number(a.id === selected) - Number(b.id === selected))
  for (const d of positions) paintPosition(ctx,d,co,d.id===selected,true,shapes)
  const boxes = drawings.filter(d => d.tool === 'box' && d.points.length === 2)
  for (const d of boxes) paintDrawing(ctx, d, co, d.id === selected, step)
  let maxVol = 1,
    high = bars[0],
    low = bars[0]
  for (const b of bars) {
    maxVol = Math.max(maxVol, b.v)
    if (b.h > high.h) high = b
    if (b.l < low.l) low = b
  }
  for (const b of bars) {
    const x = co.x(b.t)
    const width = clamp((co.x(b.t + step) - x) * 0.7, 1, 34)
    const color = b.c >= b.o ? up : down
    if (volume) {
      ctx.fillStyle = color + '49'
      ctx.fillRect(x - width / 2, h, width, (-b.v / maxVol) * h * 0.15)
    }
    if (!lineMode) {
      ctx.fillStyle = color
      ctx.fillRect(x - 0.5, co.y(b.h), 1, Math.max(0.75, co.y(b.l) - co.y(b.h)))
      ctx.fillRect(
        x - width / 2,
        Math.min(co.y(b.c), co.y(b.o)),
        width,
        Math.max(1, Math.abs(co.y(b.c) - co.y(b.o))),
      )
    }
  }
  function curve(points: XY[], color: string, dashed = false) {
    if (!points.length) return
    ctx.beginPath()
    for (const p of points) ctx.lineTo(p.x, p.y)
    ctx.strokeStyle = color
    ctx.setLineDash(dashed ? [4, 3] : [])
    ctx.lineWidth = 1.55
    ctx.stroke()
    ctx.setLineDash([])
  }
  if (lineMode)
    curve(
      bars.map((b) => ({ x: co.x(b.t), y: co.y(b.c) })),
      options.marker,
    )
  if (ghost) curve(ghost, '#b59afd', true)
  // Leave the candle visible under the cursor, even when guides and handles overlap.
  const cursorPos = cursor && co.xy(cursor)
  if (cursorPos) {
    ctx.save()
    ctx.beginPath()
    ctx.rect(0, 0, w, h)
    ctx.moveTo(cursorPos.x + 7, cursorPos.y)
    ctx.arc(cursorPos.x, cursorPos.y, 7, 0, 2 * Math.PI)
    ctx.clip('evenodd')
  }
  if (last && lastY >= 0 && lastY <= h)
    priceLine(ctx, w, lastY, last.c >= last.o ? up : down, 'last')
  for (const d of drawings) if (d.tool !== 'box' && d.tool !== 'position') paintDrawing(ctx, d, co, d.id === selected, step)
  for (const d of positions) paintPosition(ctx,d,co,d.id===selected,false,shapes)
  const occupied = paintPlans(ctx, co, options.plans ?? [], options.preview, options.exchange, options.orderTags)
  for (const d of positions) {
    const layout = shapes.get(d.id)
    for (const l of layout?.labels ?? [])
      occupied.push({left:l.x,right:l.x+l.width,top:l.y-11,bottom:l.y+11})
  }
  for (const d of boxes) if (d.id === selected) {
    for (const p of d.points) {
      const pos = co.xy(p)
      dot(ctx, pos, ink, 5)
      occupied.push({left:pos.x-9,right:pos.x+9,top:pos.y-9,bottom:pos.y+9})
    }
  }
  if (bars.length && h >= 80 && w >= 85) {
    // Reserve space for anchor badges and the OHLC readout before placing extrema.
    const avoid = [...occupied]
    for (const anchor of anchors) {
      const { x, y } = co.xy(anchor)
      avoid.push({ left: x - 12, right: x + 12, top: y - 31, bottom: y + 8 })
    }
    if (cursorPos && w > 250 && h > 100) {
      const y = cursorPos.y < 36 ? h - 14 : 14
      avoid.push({ left: 0, right: 285, top: y - 11, bottom: y + 11 })
    }
    for (const [bar, value, dy] of [[high, high.h, -13], [low, low.l, 13]] as const) {
      const x = clamp(co.x(bar.t), 0, w), y = co.y(value)
      if (y < 0 || y > h) continue
      const label = price(value)
      ctx.font = '10.5px ' + typeface
      const width = ctx.measureText(label).width + 6
      const side = x < w / 2 ? 1 : -1
      const candidates = [dy, 2.5 * dy, -dy].flatMap(offset => [side, -side].map(dir => {
        const left = clamp(x + (dir > 0 ? 10 : -10 - width), 1, w - width - 1)
        const top = clamp(y + offset - 8, 1, h - 17)
        return { left, right: left + width, top, bottom: top + 16 }
      }))
      const tag = candidates.find(r => (r.left > x || r.right < x) && !avoid.some(o =>
        o.left <= r.right && o.right >= r.left && o.top <= r.bottom && o.bottom >= r.top
      )) ?? candidates[0]
      line(ctx, { x, y }, { x: tag.left > x ? tag.left : tag.right, y: tag.top + 8 }, '#8391a5')
      ctx.fillStyle = '#0e131dd9'
      ctx.fillRect(tag.left, tag.top, width, 16)
      text(ctx, label, tag.left + 3, tag.top + 8, '#cfdae9', 'left', 10.5)
      occupied.push(tag)
      avoid.push(tag)
    }
  }
  const boxTags = paintBoxLabels(ctx, boxes, co, bars, step, occupied, selected)
  for (const [i, anchor] of anchors.entries()) {
    const pos = co.xy(anchor)
    line(ctx, { x: pos.x, y: 0 }, { x: pos.x, y: h }, accent + drawingAlpha.normal, 1, [3, 5])
    dot(ctx, pos, accent, 5)
    chip(
      ctx,
      anchorNames[i + (options.anchorOffset ?? 0)],
      pos.x,
      clamp(pos.y - 19, 12, h - 12),
      accent + drawingAlpha.selected,
      '#16191e' + drawingAlpha.label,
    )
  }
  if (cursorPos) {
    const pos = cursorPos
    line(ctx, { x: pos.x, y: 0 }, { x: pos.x, y: h }, '#adb8c9', 1, [4, 4])
    line(ctx, { x: 0, y: pos.y }, { x: w, y: pos.y }, '#adb8c9', 1, [4, 4])
    ctx.restore()
    dot(ctx, pos, snapped ? accent : ink, snapped ? 6 : 3.5)
    const cursorTime = co.t(pos.x)
    const bar = closest(options.bars, cursorTime)
    if (bar && Math.abs(bar.t - cursorTime) <= step / 2 && h > 100) {
      const label =
        'O ' +
        price(bar.o, 0) +
        '  H ' +
        price(bar.h, 0) +
        '  L ' +
        price(bar.l, 0) +
        '  C ' +
        price(bar.c, 0)
      if (w > 250) chip(ctx, label, Math.min(146, w / 2), pos.y < 36 ? h - 14 : 14, '#1a2534ed')
    }
  }
  ctx.restore()
  if (last && lastY > 0 && lastY < h)
    chip(
      ctx,
      base ? format(last.c) : price(last.c),
      w + axis / 2,
      clamp(lastY, 10, h - 10),
      last.c >= last.o ? up : down,
      '#081315',
      axis - 2,
    )
  if (cursor && cursorPos) {
    const pos = cursorPos
    const label =
      date(cursor.t) + (step < DAY ? ' ' + new Date(cursor.t).toISOString().slice(11, 16) : '')
    if (pos.x >= 0 && pos.x <= w) chip(ctx, label, clamp(pos.x, 63, w - 63), h + 12, '#38475d')
    if (pos.y >= 0 && pos.y <= h)
      chip(
        ctx,
        base ? format(cursor.p) : price(cursor.p),
        w + axis / 2,
        clamp(pos.y, 10, h - 10),
        '#435269',
        ink,
        axis - 2,
      )
  }
  return boxTags
}
