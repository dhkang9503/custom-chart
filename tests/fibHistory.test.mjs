import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { START,HOUR } from '../src/model.ts'
import { findWave,summary,manualOverlap } from '../src/fibHistory.ts'
const doc=JSON.parse(readFileSync(new URL('../public/fib-v2.json',import.meta.url),'utf8'))
function drawn(row) {
  return {id:String(row.id),side:1,tool:'fib',points:[{t:START+row.at*HOUR,p:row.A},{t:START+row.bt*HOUR,p:row.B}]}
}
const sample=doc.rows.find(w=>w.A===87385.1 && w.B===40797.1)
const d=drawn(sample)
test('Manually drawn Dec 2026 overlap is geometric and cannot bypass the minimum count',()=>{
  const w=findWave(doc,d)
  const v=summary(d,w,0)
  assert.equal(v.level.hit.n,12)
  assert.equal(v.level.turn.n,11)
  assert.equal(v.band,undefined)
  assert.equal(v.level.hit.wins,undefined)
  const second=drawn({...sample,at:sample.bt-290,A:64572.8})
  assert.ok(Math.abs(manualOverlap(d,[d,second])[0]-.4624371943)<1e-7)
  assert.deepEqual(manualOverlap(d,[{...second,projected:true}]),[])
})
test('Projected, moved and mismatched points fail closed',()=>{
  assert.equal(findWave(doc,{...d,projected:true}),undefined)
  assert.equal(findWave(doc,{...d,points:[d.points[0],{...d.points[1],p:50000}]}),undefined)
  assert.throws(()=>findWave({...doc,gate:0},d))
})
test('Reversal uses true ratios and never interpolates missing values',()=>{
  const reverse={...d,flip:true}
  assert.equal(summary(reverse,sample,0).level,undefined)
  assert.equal(summary(reverse,sample,1).level,sample.levels[3])
  assert.equal(summary({...reverse,points:d.points.toReversed()},sample,1).level,sample.levels[1])
})
test('Every wave is validated and unsupported statistics are absent',()=>{
  for(const w of doc.rows){
    const d=drawn(w)
    assert.equal(findWave(doc,d),w)
    w.levels.forEach((z,j)=>{
      const s=summary(d,w,j)
      assert.equal(Boolean(s.band),z.turn.n>=40)
      if(s.band)assert.ok(s.band.bottom<=s.band.top && s.band.from>d.points[1].t)
      if(z.hit.n<40)assert.equal(z.hit.wins,undefined)
      if(z.turn.n<40)assert.equal(z.turn.q50,undefined)
    })
  }
})

test('A flipped drawing reopens the same displayed ratio for a historical band',()=>{
  const row=doc.rows.find(w=>w.levels[3].turn.n>=40)
  const d={...drawn(row),flip:true}
  const band=summary(d,row,1).band
  assert.equal(band.index,1)
  assert.equal(summary(d,row,band.index).level,row.levels[3])
  assert.deepEqual(manualOverlap({...d,projected:true},[d]),[])
})
