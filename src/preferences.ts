import { useState } from 'react'
import { getMember, isActive } from './room.ts'

// Layer preferences never participate in a room revision.
export function useLocalList<T extends string = string>(name: string) {
  const room = isActive() ? getMember()?.room : 'personal'
  const key = 'fractal.layers.v1.' + room + '.' + name
  const [values, set] = useState<T[]>(() => {
    try {
      const v = JSON.parse(localStorage.getItem(key) ?? '[]')
      return Array.isArray(v) && v.every(i => typeof i === 'string') ? v as T[] : []
    } catch { return [] }
  })
  function change(ids: T[], on: boolean) {
    const next = on ? [...new Set([...values, ...ids])] : values.filter(v => !ids.includes(v))
    set(next)
    try { localStorage.setItem(key, JSON.stringify(next)) } catch { /* Session only. */ }
  }
  return { values, change, has: (id: T) => values.includes(id) }
}
