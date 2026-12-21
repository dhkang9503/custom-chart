import { validPosition } from '../src/position.ts'
import { isBoxTone, pointCount, validBoxLabel } from '../src/model.ts'

// Only data needed for rendering belongs in the shared document.
export function validDrawings(list) {
  if (!Array.isArray(list) || list.length > 500) return false
  const ids = new Set()
  for (const d of list) {
    if (
      !d ||
      typeof d.id !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,80}$/.test(d.id) ||
      ids.has(d.id) ||
      (d.side !== 0 && d.side !== 1) ||
      typeof d.tool !== 'string' ||
      !Object.hasOwn(pointCount, d.tool) ||
      !Array.isArray(d.points) ||
      d.points.length !== pointCount[d.tool] ||
      !d.points.every(
        (p) =>
          p &&
          Number.isFinite(p.p) &&
          Math.abs(p.p) < 1e9 &&
          Number.isFinite(p.t) &&
          Math.abs(p.t) < 1e14 &&
          Object.keys(p).every(
            (k) => ['p', 't'].includes(k) || (k === 'snapped' && typeof p[k] === 'boolean'),
          ),
      ) ||
      !validPosition(d) ||
      !Object.keys(d).every(
        (k) =>
          ['id', 'side', 'tool', 'points'].includes(k) ||
          (d.tool === 'position' && k === 'risk') ||
          (d.tool !== 'box' && k === 'tone' && isBoxTone(d.tone)) ||
          (d.tool === 'box' && k === 'boxTone' && isBoxTone(d.boxTone)) ||
          (d.tool === 'box' && k === 'boxLabel' && validBoxLabel(d.boxLabel)) ||
          (['flip', 'projected', 'ray', 'extendRight'].includes(k) && typeof d[k] === 'boolean'),
      )
    )
      return false
    ids.add(d.id)
  }
  return true
}
