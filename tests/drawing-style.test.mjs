import test from 'node:test'
import assert from 'node:assert/strict'
import { HOUR, START, coordinates, drawingColor, extended, periods, toggleExtension } from '../src/model.ts'
import { hit, render, up } from '../src/draw.ts'
import { validDrawings } from '../worker/validation.js'

const co = coordinates(400, 240, { center: START + 10*HOUR, span: 20*HOUR }, { mid: 100, range: 120 }, HOUR)
const point = (t, p) => ({ t: START + t * HOUR, p })
const a = point(2, 90), b = point(6, 100), c = point(4, 120)
const make = (tool, points = [a,b]) => ({ id: tool, side: 1, tool, points })
const on = (d, x, p) => !!hit([d], co, { x, y: co.y(p) })

test('channel and trend extensions stay on their slopes and keep the saved points', () => {
  for (const line of [make('line'), make('line', [b,a]), make('channel', [a,b,c])]) {
    const next = toggleExtension(line)
    assert.equal(extended(next), true)
    assert.equal(next.points, line.points)
    assert.ok(on(next, 280, 120))
    assert.ok(!on(next, 280, 104))
    assert.ok(!on(toggleExtension(next), 280, 120))
    if (line.tool === 'channel') assert.ok(on(next, 280, 145))
  }
  const legacy = { ...make('line', [b,a]), ray: true }
  assert.ok(on(legacy, 0, 85))
  assert.ok(!on(toggleExtension(legacy), 0, 85))
  assert.ok(!on(toggleExtension(make('line', [a,point(2,120)])), 280, 90))
})

test('Gate uses half-opacity solid entry and dashed full TP/SL lines on both sides', () => {
  const strokes = []
  const ctx = new Proxy({
    measureText: t => ({width: t.length*6}),
    setLineDash(dash) { this.dash = dash },
    stroke() { strokes.push({color: this.strokeStyle, width: this.lineWidth, dash: this.dash}) },
  }, {get:(o,k)=>o[k]??(()=>{})})
  globalThis.window = {devicePixelRatio: 1}
  try {
    for (const side of ['LONG', 'SHORT']) {
      strokes.length = 0
      const direction = side === 'LONG' ? 1 : -1
      const exit = {side: direction === 1 ? 'SELL' : 'BUY', closeAll: true, remainingQuantity: 0}
      render({getContext: () => ctx}, {
        co, step: HOUR, anchors: [], drawings: [],
        bars: [{t: a.t, o: 100, c: 102, l: 98, h: 104, v: 1}],
        exchange: {
          position: {side, entryPrice: 122, quantity: 1}, fills: [],
          orders: [
            {...exit, kind: 'TP', triggerPrice: 122 + direction * 22},
            {...exit, kind: 'SL', triggerPrice: 122 - direction * 22},
            {...exit, kind: 'TP', triggerPrice: 122 + direction * 10, closeAll: false, remainingQuantity: 0.5},
          ],
        },
      })
      function checkStroke(color, width, dash) {
        assert.deepEqual(strokes.filter(s => s.color === color), [{color, width, dash}])
      }
      checkStroke(up + 'a0', 1, [3, 4])
      checkStroke('#ffb54780', 1, [])
      checkStroke('#50e2ac80', 1, [3, 4])
      checkStroke('#ff718880', 1, [3, 4])
      checkStroke('#50e2ace0', 1.4, [7, 4])
    }
  } finally { delete globalThis.window }
})

test('Gate fills align with the candle wick at every interval and retain the execution price', () => {
  // Monday 00:00 UTC is also a weekly opening.
  const t = Date.UTC(2025, 2, 17)
  const dots = []
  const ctx = new Proxy({
    measureText: text => ({width: text.length * 6}),
    arc(x, y, r) { if (r === 3) dots.push([x, y]) },
  }, {get: (o, k) => o[k] ?? (() => {})})
  globalThis.window = {devicePixelRatio: 2}
  try {
    for (const step of Object.values(periods)) {
      const co = coordinates(600, 320, {center: t, span: 20 * step}, {mid: 100, range: 40}, step)
      const fills = [
        {at: t + step / 2, price: 100, side: 'BUY'},
        {at: t + step - 1, price: 105, side: 'SELL'},
        {at: t + step, price: 98, side: 'BUY'},
      ]
      const paint = hidden => {
        dots.length = 0
        render({getContext: () => ctx}, {
          co, step, anchors: [], drawings: [],
          bars: [t, t + step].map(t => ({t, o: 100, c: 102, l: 98, h: 104, v: 1})),
          exchange: {fills, orders: [], hidden},
        })
      }
      paint([])
      assert.deepEqual(dots, [[co.x(t), co.y(100)], [co.x(t), co.y(105)], [co.x(t + step), co.y(98)]])
      paint(['fills'])
      assert.deepEqual(dots, [])
    }
  } finally { delete globalThis.window }
})

test('channel fill and dashed midpoint follow both visible rails behind the candles', () => {
  const channel = { ...make('channel', [a,b,c]), tone: 'watch' }
  const paint = (d, selected = false) => {
    const events = []
    let path, dash
    const ctx = new Proxy({
      beginPath() { path = [] },
      // The projected endpoint at the top edge may round to negative zero.
      moveTo(x,y) { path.push([Math.round(x) + 0, Math.round(y) + 0]) },
      lineTo(x,y) { this.moveTo(x,y) },
      setLineDash(parts) { dash = parts },
      fill() { events.push({ path, color: this.fillStyle }) },
      fillRect() { if (this.fillStyle === up) events.push({ candle: true }) },
      stroke() { events.push({ path, color: this.strokeStyle, dash }) },
      measureText: () => ({width: 30}),
    }, {get: (o,k) => o[k] ?? (() => {})})
    render({getContext: () => ctx}, {
      co, step: HOUR, drawings: [d], selected: selected ? d.id : undefined, anchors: [],
      bars: [{t: a.t, o: 100, c: 102, l: 98, h: 104, v: 1}],
    })
    return events.filter(e => e.candle || e.color.startsWith(drawingColor(d)))
  }
  globalThis.window = {devicePixelRatio: 1}
  try {
    const events = paint(channel)
    const [fill, mid, candle] = events
    const [first, second] = events.slice(-2)
    assert.deepEqual(fill.path, [[40,140],[120,120],[160,60],[80,80]])
    assert.deepEqual(mid.path, [[60,110],[140,90]])
    assert.deepEqual(mid.dash, [4,4])
    assert.ok(candle.candle)
    assert.deepEqual(first.dash, [])
    assert.deepEqual(second.dash, [])
    const alpha = event => parseInt(event.color.slice(7), 16)
    assert.equal(alpha(fill), 12)
    assert.ok(0 < alpha(fill) && alpha(fill) < alpha(mid) && alpha(mid) <= alpha(first))
    for (const points of [[a,b,c], [b,a,point(8,130)]]) {
      const [area, center] = paint({ ...channel, tone:'violet', extendRight:true, points }, true)
      assert.deepEqual(area.path, [[40,140],[400,50],[400,0],[80,80]])
      assert.deepEqual(center.path, [[60,110],[400,25]])
      assert.equal(alpha(area), 16)
      assert.ok(alpha(area) < alpha(center))
    }
    assert.equal(paint(make('channel')).filter(e => e.path).length, 1)
  } finally { delete globalThis.window }
})

test('horizontal switches from full width to a right ray. Extended measures retain the original span', () => {
  const level = make('horizontal', [b])
  assert.ok(extended(level) && on(level, 15, 100))
  assert.ok(!on(toggleExtension(level), 15, 100))
  assert.ok(on(toggleExtension(level), 260, 100))
  const measure = make('measure')
  const next = toggleExtension(measure)
  assert.ok(on(next, 310, 90) && on(next, 310, 100))
  assert.ok(!on(next, 310, 95) && !on(measure, 310, 90))
  assert.deepEqual(next.points, [a,b])
})

test('drawings accept only known tones and preserve the old defaults', () => {
  const list = [make('fib'), make('measure'), make('channel',[a,b,c]), make('horizontal',[a]), make('line')]
  for (const d of list) {
    assert.equal(drawingColor(d), d.tool === 'measure' ? '#75dccc' : '#6fa7ff')
    assert.equal(drawingColor({...d,projected:true}), '#c49bff')
    assert.equal(drawingColor({...d,projected:true,tone:'watch'}), '#ffc45e')
    for (const tone of ['constructor', [], '#ff0000', null]) assert.ok(!validDrawings([{...d,tone}]))
  }
  assert.ok(validDrawings(list.map(d => ({ ...toggleExtension(d), tone:'watch' }))))
  assert.ok(!validDrawings([{...make('box'), tone:'support'}]))
})

test('high and low labels remain visible around drawings, selected handles and the crosshair', () => {
  const bars = Array.from({length: 12}, (_,i) => ({
    t: START+(i+1)*HOUR, h:i===2?134.5:110, l:i===10?68.7:90, o:95,c:103,v:10,
  }))
  const labels = []
  const strokes = []
  const ctx = new Proxy({
    measureText: t => ({width: t.length*6}),
    fillText: (label,x,y) => labels.push({label,x,y}),
    stroke() { strokes.push(this.strokeStyle) },
  }, {get:(o,k)=>o[k]??(()=>{})})
  const line = {...make('line', [point(11,68.7), point(13,80)]), tone:'watch', extendRight:true}
  globalThis.window={devicePixelRatio:1}
  try {
    for (const drawings of [[],[line],[line,{...make('measure'),extendRight:true}]]) {
      labels.length = strokes.length = 0
      render({getContext:()=>ctx}, {co,bars,step:HOUR,drawings,selected:line.id,
        cursor:point(11,68.7), anchors:[],volume:false,snapped:true})
      for (const p of ['134.5','68.7']) {
        const tag = labels.find(t => t.label === p)
        assert.ok(tag && tag.x>=0 && tag.x<co.w && tag.y>0 && tag.y<co.h)
      }
      if (drawings.length) assert.ok(strokes.some(s=>s.startsWith('#ffc45e')))
      if (drawings.length>1) assert.ok(labels.some(t=>t.label.endsWith('4봉')))
    }
  } finally { delete globalThis.window }
})
