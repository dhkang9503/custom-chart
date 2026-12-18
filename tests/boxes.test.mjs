import test from 'node:test'
import assert from 'node:assert/strict'
import {
  HOUR, START, boxCaption, boxColor, boxStart, coordinates, withBoxStart,
} from '../src/model.ts'
import { boxBounds, hit, render, up, down } from '../src/draw.ts'

const old = {
  id: 'box', side: 1, tool: 'box',
  points: [{ t: START + 4*HOUR, p: 120 }, { t: START + 8*HOUR, p: 100 }],
}
const zone = { ...old, extendRight: true, boxTone: 'support', boxLabel: '반등 0.236' }
const coords = (w=400, h=200, step=HOUR) =>
  coordinates(w, h, { center: START + 10*HOUR, span: 20*HOUR }, {mid:100,range:100}, step)

test('box tones and labels leave plain, projected and previously unlabelled boxes intact', () => {
  assert.equal(boxCaption(old), '')
  assert.equal(boxColor(old), '#6fa7ff')
  assert.equal(boxColor({...old,projected:true}), '#c49bff')
  assert.equal(boxCaption(zone), '지지 · 반등 0.236')
  assert.equal(boxCaption({...zone,boxLabel:'1차 지지'}), '1차 지지')
  assert.equal(boxCaption({...zone,boxTone:'resistance',boxLabel:''}), '저항')
  assert.notEqual(boxColor(zone), up)
  assert.notEqual(boxColor({...zone,boxTone:'resistance'}), down)
})

test('leftmost candle anchors both directions, moves price-neutral and buckets on higher intervals', () => {
  for (const points of [old.points,old.points.toReversed()]) {
    const box = {...zone,points}
    const next = withBoxStart(box,START+HOUR)
    assert.equal(boxStart(next),START+HOUR)
    assert.deepEqual(next.points.map(p=>p.p),points.map(p=>p.p))
    assert.equal(Math.max(...next.points.map(p=>p.t)),START+8*HOUR)
    assert.equal(boxStart(box),START+4*HOUR)
    assert.equal(boxBounds(next,coords(400,200,4*HOUR)).left,0)
    assert.equal(boxStart(withBoxStart(box, START+12*HOUR)),START+12*HOUR)
    assert.equal(boxBounds(next,coords(720)).right,720)
    assert.equal(boxBounds({...next,extendRight:false},coords()).right,160)
  }
})

test('extension is hit-tested at both prices, never to the left or vertically at the price scale', () => {
  for (const points of [zone.points, zone.points.toReversed()]) {
    const box = { ...zone, points }
    for (const y of [60,100]) {
      assert.equal(hit([box],coords(),{x:320,y}).d,box)
      assert.equal(hit([box],coords(),{x:45,y}),undefined)
      assert.equal(hit([old],coords(),{x:320,y}),undefined)
    }
    assert.equal(hit([box],coords(),{x:399,y:80}),undefined)
    assert.equal(hit([box],coords(),{x:160,y:100}).index,points.indexOf(zone.points[1]))
  }
})

test('labels fit phones and desktops, avoid candles, order tags and other labels, and can be tapped', () => {
  const ctx = new Proxy({
    measureText: value => ({width: Array.from(value).length*7}),
  },{get:(target,key) => target[key] ?? (() => {})})
  const canvas={getContext:()=>ctx}
  const drawings=[zone,{...zone,id:'b',boxTone:'resistance',boxLabel:'전고점'}]
  globalThis.window={devicePixelRatio:1}
  try {
    for (const width of [248, 320, 940]) {
      const co=coords(width,240)
      const bars=[{t:START+10*HOUR,h:125,l:90,o:115,c:109,v:1}]
      const tags=render(canvas,{co,step:HOUR,bars,drawings,anchors:[],volume:false,
        exchange:{position:{side:'SHORT',entryPrice:110},fills:[],orders:[],hidden:[]}})
      assert.equal(tags.length,2)
      for (const r of tags) {
        assert.ok(r.left>=0 && r.right<=width && r.top>=0 && r.bottom<=240)
        assert.ok(r.right<width/2 || r.left>width/2)
        assert.ok(r.bottom<co.y(110)-9 || r.top>co.y(110)+9 || r.right < width-98)
        assert.equal(hit(drawings,co,{x:r.left+5,y:r.top+5},undefined,tags).d.id,r.id)
      }
      const [a,b]=tags
      assert.ok(a.right<b.left || b.right<a.left || a.top>b.bottom || b.top>a.bottom)
      assert.deepEqual(render(canvas,{co,step:HOUR,bars,drawings:[{...zone,points:[]}],anchors:[]}),[])
    }
  } finally { delete globalThis.window }
})

test('Gate hit areas group remaining orders, reserve protection labels and honor hidden layers', () => {
  const labels = []
  const ctx = new Proxy({
    measureText: value => ({width: Array.from(value).length * 6}),
    fillText: (text, x, y) => labels.push({text, x, y}),
  }, {get:(target,key) => target[key] ?? (() => {})})
  const orders = Array.from({length:30}, (_, i) => ({
    id: String(i), side:'SELL', kind:'LIMIT', price:110+i*0.1, remainingQuantity:0.0002,
  }))
  orders.push({id:'tp',side:'BUY',kind:'TP',triggerPrice:95,price:0,remainingQuantity:0.01})
  orders.push({id:'sl',side:'BUY',kind:'SL',triggerPrice:110,price:0,remainingQuantity:0,closeAll:true})
  globalThis.window = { devicePixelRatio: 1 }
  try {
    for (const width of [248, 960]) {
      function paint(hidden) {
        const orderTags = []
        labels.length = 0
        render({getContext:()=>ctx}, {
          co:coords(width,240),step:HOUR,bars:[],anchors:[],drawings:[],volume:false,orderTags,
          exchange:{position:{side:'SHORT',entryPrice:110,quantity:0.04},orders,fills:[],hidden},
        })
        return orderTags
      }
      const areas = paint([])
      assert.equal(areas.length, 3)
      assert.equal(areas.find(t=>t.group.orders.length===30).group.quantity,0.006)
      for (const a of areas) {
        assert.ok(a.top >= 0 && a.bottom <= 240)
        assert.ok(areas.every(b=>b===a || b.bottom<=a.top || b.top>=a.bottom))
      }
      for (const s of ['TP 부분 25%', 'SL 전체', '매도 ×30','Gate 숏']) {
        assert.ok(labels.some(l=>l.text.startsWith(s)),s)
      }
      assert.equal(paint(['tp','open']).length,1)
      assert.equal(paint(['tp','sl','position','open','fills']).length,0)
      assert.ok(labels.every(l=>!l.text.startsWith('Gate 숏')))
    }
  } finally { delete globalThis.window }
})
