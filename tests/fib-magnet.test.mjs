import test from 'node:test'
import assert from 'node:assert/strict'
import { coordinates, snap, ratios, HOUR } from '../src/model.ts'

const co = coordinates(800,600,{center:5*HOUR,span:10*HOUR},{mid:45435.5,range:1600})
const fib = {tool:'fib',points:[{t:2*HOUR,p:46066},{t:7*HOUR,p:44805}]}
const right = co.x(7*HOUR)
test('position weak magnet follows every displayed right endpoint at one price tick',()=>{
  for(const d of [fib,{...fib,flip:true},{...fib,points:fib.points.slice().reverse()}]){
    for (const ratio of ratios) {
      const [a,b] = d.flip ? d.points.slice().reverse() : d.points
      const level = b.p+(a.p-b.p)*ratio
      const s = snap({x:right+6,y:co.y(level)-4},co,[],'weak',[d])
      assert.ok(s.snapped)
      assert.deepEqual(s.point,{t:7*HOUR,p:Math.round(level*10)/10})
    }
  }
})
test('only the right endpoint is magnetic and closest candle still wins',()=>{
  const pos = {x:right-4,y:co.y(45435.5)}
  assert.equal(snap(pos,co,[],'weak').snapped,false)
  assert.equal(snap(pos,co,[],'off',[fib]).snapped,false)
  assert.equal(snap({...pos,x:right+11},co,[],'weak',[fib]).snapped,false)
  assert.equal(snap({...pos,x:co.x(2*HOUR)},co,[],'weak',[fib]).snapped,false)
  assert.equal(snap({...pos,x:799},co,[],'weak',[{...fib,extendRight:true}]).point.p,45435.5)
  const candles = [{t:7*HOUR,h:45452,l:45400,o:45430,c:45435}]
  assert.equal(snap({...pos,y:co.y(45435)},co,candles,'weak',[fib]).point.p,45435)
  assert.equal(snap(pos,co,candles,'weak',[fib]).point.p,45435.5)
  assert.equal(snap(pos,co,candles,'strong',[fib]).point.p,45435)
})
