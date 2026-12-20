import test from 'node:test'
import assert from 'node:assert/strict'
import { HOUR, START, coordinates, drawingColor, extended, toggleExtension } from '../src/model.ts'
import { hit, render } from '../src/draw.ts'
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
