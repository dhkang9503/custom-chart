import { HOUR, START, ratios, type Drawing } from './model.ts'
type Freq = { n: number; wins?: number; broken?: number }
type Distribution = { n: number; q10?: number; q50?: number; q90?: number; post?: number }
type Level = { layers: number; nested: boolean; hit: Freq; turn: Distribution }
type Wave = { a: number; b: number; at: number; bt: number; A: number; B: number; pool: number; levels: Level[]; early: number }
export type Archive = { v: number; start: number; until: number; gate: number; source: string; rows: Wave[] }
export type Band = { owner: Drawing; from: number; top: number; bottom: number; r: number; index: number }
export const levels = ratios.slice(1, -1)
export const threshold = 40
const same = (p: number, q: number) => Math.abs(p - q) < 0.101
const epoch = (t: number) => Math.floor((t - START) / (4 * HOUR)) * 4
export function ordered(d: Drawing) {
  const [p,q] = d.points
  return p.t < q.t ? [p,q] : [q,p]
}
export function findWave(file: Archive, d: Drawing) {
  if (file.v !== 2 || file.start !== START || file.gate !== threshold || file.source !== 'BTCUSDT.P'
    || !Array.isArray(file.rows) || !Number.isFinite(file.until)) throw Error('Invalid snapshot')
  if (d.projected || d.tool !== 'fib') return
  const [a,b] = ordered(d)
  const wave = file.rows.find(x => x.a === epoch(a.t) && x.b === epoch(b.t) && same(x.A,a.p) && same(x.B,b.p))
  if (!wave) return
  if (wave.levels.length !== 5 || (wave.b + 12)*HOUR + START > file.until) throw Error('Invalid levels')
  for (const v of wave.levels) {
    const {n,wins,broken} = v.hit
    const {q10,q50,q90,post} = v.turn
    if (![n,v.turn.n].every(a => Number.isInteger(a) && a >= 0 && a <= wave.pool)) throw Error('Invalid count')
    if (n>=threshold && (wins==null || broken==null || !Number.isInteger(wins) || !Number.isInteger(broken)
      || wins<0 || broken<0 || wins+broken>n)) throw Error('Invalid hit')
    if (v.turn.n>=threshold && (q10==null || q50==null || q90==null || !Number.isFinite(post)
      || !(q10>=0 && q10<=q50 && q50<=q90 && q90<=1))) throw Error('Invalid distribution')
  }
  return wave
}
export function summary(d: Drawing, w: Wave, index: number) {
  // In flipped mode 0.786 becomes 0.214. Never relabel the nearest studied level.
  const [a,b] = ordered(d)
  const r = (d.points[0]===a) !== Boolean(d.flip) ? levels[index] : 1-levels[index]
  const value = (x: number) => b.p+(a.p-b.p)*x
  const j = levels.findIndex(k => Math.abs(k-r)<1e-8)
  const level = w.levels[j]
  const t = level?.turn
  let band: Band | undefined
  if (t && t.n>=threshold) {
    const u=value(t.q10!),v=value(t.q90!)
    band={owner:d,from:START+(w.b+12)*HOUR,top:Math.max(u,v),bottom:Math.min(u,v),r,index}
  }
  return {r,level,band,value}
}
export function manualOverlap(d: Drawing, drawings: Drawing[]) {
  if (d.projected) return []
  const [a,b]=ordered(d)
  return drawings.flatMap(other=>{
    if (other===d || other.tool!=='fib' || other.projected || other.side!==d.side) return []
    const [p,q]=ordered(other)
    if (epoch(b.t)!==epoch(q.t) || !same(b.p,q.p) || p.t<=a.t || p.t>=b.t || p.p===q.p) return []
    const r=(b.p+.236*(a.p-b.p)-q.p)/(p.p-q.p)
    return r>=.382 && r<=.500 ? [r] : []
  })
}
