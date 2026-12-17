import { probeMarket, type Observation, type Backfill } from './watch.ts'
import { validPlans, type Plan } from './scenario.ts'
import { type Drawing, type View, DAY, SPLIT, START, PAST_END } from './model.ts'

export type Member = { room: string; key: string }
export type Snapshot = {
  revision: number
  monitor?: number
  watchTime?: number
  count: number
  records?: Observation[]
  drawings: Drawing[]
  plans?: Plan[]
}
// A drawing-only save must leave server-owned trade state and monitoring alone.
// Include an explicit [] when deleting the last plan.
export function sharedEdits(current: Pick<Snapshot, 'drawings' | 'plans'>, base: Snapshot) {
  const plans = current.plans ?? []
  return {
    revision: base.revision,
    drawings: current.drawings,
    ...(JSON.stringify(plans) === JSON.stringify(base.plans ?? []) ? {} : { plans }),
  }
}
const memberKey = 'fractal.member.v1'
const activeKey = 'fractal.sharing.v1'
export function cacheKey(member: Member) {
  return 'fractal.room.' + member.room
}
const valid = /^[a-f0-9]{32}$/
export const randomId = () => crypto.randomUUID().replaceAll('-', '')
export function getMember(): Member | undefined {
  try {
    const m = JSON.parse(localStorage.getItem(memberKey) ?? 'null')
    if (m && valid.test(m.room) && valid.test(m.key)) return m
  } catch {
    /* Local storage may be disabled by the browser. */
  }
}
export function isActive() {
  try {
    return !!getMember() && localStorage.getItem(activeKey) === '1'
  } catch {
    return false
  }
}
export function switchChart(shared: boolean) {
  localStorage.setItem(activeKey, shared ? '1' : '0')
  location.reload()
}
export function invitation() {
  if (!location.hash.startsWith('#join=')) return
  const value = location.hash.slice(6)
  history.replaceState(null, '', location.pathname + location.search)
  return value
}
export function splitInvite(input: string) {
  const value = input.trim().split('#join=').pop()!
  const [room, ticket, ...etc] = value.split('.')
  if (!valid.test(room) || !valid.test(ticket) || etc.length)
    throw Error('연결 링크가 올바르지 않아요.')
  return { room, ticket }
}
function postRoom(member: Member, action: string, fields: object = {}) {
  return fetch('/api/drawing-room', {
    method: 'POST',
    cache: 'no-store',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ room: member.room, key: member.key, action, monitor: 1, ...fields }),
    signal: AbortSignal.timeout(10000),
  })
}

export async function issueInvite(member: Member) {
  const result = await postRoom(member, 'invite').catch(() => {
    throw Error('연결 링크 발급 응답이 없어요. 네트워크를 확인하고 다시 시도해 주세요.')
  })
  const body = result.headers.get('Content-Type')?.includes('application/json')
    ? await result.json().catch(() => null)
    : null
  if (result.status === 409 && body?.error === 'room_full')
    throw Error('모든 자리가 찼어요. 연결된 브라우저 수를 확인해 주세요.')
  if (result.status === 403 && body?.error === 'not_member')
    throw Error('이 브라우저의 연결이 해제됐어요. 연결된 다른 기기에서 새 링크를 만들어 주세요.')
  if (result.status === 403)
    throw Error('링크 발급 요청이 거부됐어요(403). 새로고침 후에도 계속되면 다른 연결 기기에서 만들어 주세요.')
  if (!result.ok || typeof body?.ticket !== 'string' || !valid.test(body.ticket))
    throw Error('연결 링크를 받지 못했어요. 다시 만들어 주세요.')
  return location.origin + '/#join=' + member.room + '.' + body.ticket
}

export async function requestRoom(
  member: Member,
  action: 'create' | 'join' | 'expireInvite' | 'unlink' | 'read' | 'save' | 'backfill',
  fields: {
    backfill?: Backfill
    ticket?: string
    expectedCount?: number
    revision?: number
    drawings?: Drawing[]
    plans?: Plan[]
  } = {},
) {
  const result = await postRoom(member, action, fields)
  if (result.status === 403)
    throw Error(
      action === 'join'
        ? '이미 사용했거나 만료된 링크예요. 새 연결 링크가 필요해요.'
        : '연결 권한 없음',
    )
  if (result.status === 413) throw Error('공유 저장 용량을 초과했어요.')
  if (result.status === 400) {
    const issue = await result.json().catch(() => null)
    if (issue?.error === 'drawings') throw Error('공유 저장 실패 · 작도 형식을 확인해 주세요.')
    if (issue?.error === 'plans') throw Error('공유 저장 실패 · 시나리오 형식을 확인해 주세요.')
    if (issue?.error === 'invalid') throw Error('공유 서버가 저장 형식을 거절했어요. 다시 시도합니다.')
    throw Error('공유 요청 오류 (400) · 저장을 재시도합니다.')
  }
  if (
    (!result.ok && result.status !== 409) ||
    !result.headers.get('Content-Type')?.includes('application/json')
  )
    throw Error('공유 서버에 연결할 수 없어요.')
  const snap = (await result.json()) as Snapshot
  if (
    !Number.isSafeInteger(snap.revision) ||
    !snap.count ||
    (snap.plans !== undefined && !validPlans(snap.plans, true)) ||
    (action !== 'read' && !Array.isArray(snap.drawings))
  )
    throw Error('공유 서버 응답 오류')
  return { snap, conflict: result.status === 409 }
}
export async function connect(link?: string) {
  const pair = link === undefined ? undefined : splitInvite(link)
  const room = pair?.room ?? randomId()
  // A repeat of a successful join after a dropped response must use the same key.
  const temp = 'fractal.pairing.' + room
  const saved = getMember()
  const key = (saved?.room === room ? saved.key : localStorage.getItem(temp)) ?? randomId()
  localStorage.setItem(temp, key)
  const member = { room, key }
  const { snap } = await requestRoom(member, pair ? 'join' : 'create', { ticket: pair?.ticket })
  if (saved?.room !== room || !localStorage.getItem(cacheKey(member))) {
    localStorage.setItem(cacheKey(member), JSON.stringify({ base: snap }))
  }
  localStorage.setItem(memberKey, JSON.stringify(member))
  localStorage.removeItem(temp)
  switchChart(true)
}
export function focusView(items: Drawing[], side: 0 | 1): View | undefined {
  const points = items.filter((x) => x.side === side).flatMap((d) => d.points)
  if (!points.length) return
  const prices = points.map((p) => p.p),
    times = points.map((p) => p.t)
  const min = Math.min(...prices),
    max = Math.max(...prices)
  const lo = Math.min(...times),
    hi = Math.max(...times)
  const first = side === 0 ? START : SPLIT,
    last = side === 0 ? PAST_END : Date.now()
  return {
    center: (lo + hi) / 2,
    span: Math.min(Math.max((hi - lo) * 1.6, 10 * DAY), Math.max(last - first, 10 * DAY)),
    scale: { mid: (max + min) / 2, range: Math.max((max - min) * 1.8, Math.abs(max) * 0.12, 100) },
  }
}
const equal = (a?: unknown, b?: unknown) => JSON.stringify(a) === JSON.stringify(b)
// Overlay local edits on the newest snapshot. Deletions are also edits.
// Never silently resolve two conflicting edits to the same drawing.
export function reconcile<T extends { id: string }>(
  base: T[],
  local: T[],
  remote: T[],
  prefer?: 'local' | 'remote',
) {
  const original = new Map(base.map((d) => [d.id, d]))
  const mine = new Map(local.map((d) => [d.id, d]))
  const merged = new Map(remote.map((d) => [d.id, d]))
  for (const id of new Set([...original.keys(), ...mine.keys()])) {
    const prev = original.get(id),
      next = mine.get(id),
      theirs = merged.get(id)
    if (equal(prev, next) || equal(next, theirs)) continue
    if (!equal(prev, theirs)) {
      if (!prefer) return undefined
      if (prefer === 'remote') continue
    }
    if (next) merged.set(id, next)
    else merged.delete(id)
  }
  return Array.from(merged.values())
}

export async function probeMonitor() {
  const member = getMember()
  if (!member) return '공유 차트 연결을 확인해 주세요.'
  try {
    const res = await fetch('/api/drawing-room', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...member, action: 'read', checkMarket: true }),
      signal: AbortSignal.timeout(20000),
    })
    const value = await res.json()
    if (!res.ok) return '공유 서버 점검 실패 · HTTP ' + res.status
    if (value.monitor !== 1 && value.revision) {
      const local = await probeMarket(Date.now())
      return local.ok
        ? '서버 감시 대기 · 이 기기에서 1분봉과 체결 내역 수신 확인'
        : '서버 감시 대기 · 기기 시세 확인 실패 · ' + (local.error ?? '데이터 누락')
    }
    if (value.ok) return '서버에서 바이낸스 1분봉과 체결 내역 수신 확인'
    const reason = '서버 ' + (value.error ?? '데이터 누락')
    const device = await probeMarket(Date.now())
    return device.ok
      ? reason + ' · 기기 수신 정상. 앱을 다시 열면 빠진 구간을 확인해요.'
      : reason + ' · 기기 시세 지연. 확인 전까지 폐기를 보류해요.'
  } catch {
    return '서버 시세 확인 실패 · 네트워크 오류'
  }
}
