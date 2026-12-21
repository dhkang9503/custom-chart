import { useEffect, useRef, useState } from 'react'
import { BookOpen, Check, X } from 'lucide-react'
import { localStamp, sideName, type JournalItem } from './journal.ts'
import { DAY, periods, price, type Candle, type Period } from './model.ts'
import {
  analyseMissed,
  fibPrices,
  fromKst,
  kstInput,
  minute,
  reviewWindow,
  threeR,
  validMissed,
  type Missed,
} from './missed.ts'
import { reviewMinutes } from './market.ts'
import { sizePlan } from './risk.ts'
import { netRatio } from './PositionTags.tsx'

export function MissedEditor({
  item,
  close,
  save,
  stale,
}: {
  item: JournalItem
  close: () => void
  save: (next: JournalItem) => void
  stale: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const p = item.plan!
  const r = sizePlan(p)
  const prev = item.missed
  const [kind, setKind] = useState<Missed['kind']>(prev?.kind ?? '미체결')
  const [at, end] = useState(() => kstInput(prev?.at ?? Date.now()))
  const [start, begin] = useState(() =>
    prev?.since
      ? kstInput(prev.since)
      : !prev && item.created < Date.now() - minute
        ? kstInput(item.created)
        : '',
  )
  const [title, name] = useState(item.title ?? '')
  const [reason, explain] = useState(prev?.reason ?? '')
  const [thesis, idea] = useState(item.thesis ?? '')
  const [period, change] = useState(item.period)
  const fibs = item.snapshot?.filter((d) => d.tool === 'fib' && !d.projected) ?? []
  const [fibId, setFib] = useState(prev?.fibId ?? '')
  useEffect(() => {
    const el = ref.current!
    el.showModal()
    return () => el.close()
  }, [])
  const missed: Missed = {
    kind,
    at: fromKst(at),
    since: start ? fromKst(start) : undefined,
    reason: reason.trim(),
    fibId: fibId || undefined,
  }
  const next = { ...item, title: title.trim(), thesis: thesis.trim(), period, missed }
  const error = stale
    ? '공유 상태나 원본이 바뀌었어요. 닫고 다시 선택해 주세요.'
    : 'error' in r
      ? r.error
      : !validMissed(missed, item.snapshot) || missed.at > Date.now()
        ? '종료 시각은 현재까지, 시작 시각은 종료보다 앞선 분으로 입력해 주세요.'
        : new TextEncoder().encode(JSON.stringify(next)).length > 100 * 1024
          ? '저장 용량을 초과했어요. 작도나 메모를 줄여 주세요.'
          : ''
  return (
    <dialog
      ref={ref}
      className="box-editor pos-editor missed-editor"
      aria-label="미체결·폐기 복기"
      onCancel={close}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <div className="j-side">
        <div className="j-head">
          <BookOpen />
          <h2>미체결·폐기 복기</h2>
          <span className="spacer" />
          <button aria-label="복기 닫기" onClick={close}>
            <X />
          </button>
        </div>
        <div className="j-scroll">
          <div className="missed-preview">
            <div className="j-row">
              <b>
                {sideName(item.side)} · {p.leverage}×
              </b>
              <b>{'netR' in r && '수수료 후 ' + netRatio(r.netR)}</b>
            </div>
            <div className="missed-levels">
              <span>
                진입<b>{price(p.entry)}</b>
              </span>
              <span>
                손절<b>{price(p.stop)}</b>
              </span>
              <span>
                익절<b>{price(p.target)}</b>
              </span>
            </div>
          </div>
          <div className="j-chips">
            {(['미체결', '폐기'] as const).map((k) => (
              <button key={k} aria-pressed={kind === k} onClick={() => setKind(k)}>
                {k === '미체결' ? '미체결 · 주문 취소' : '폐기 · 주문 전'}
              </button>
            ))}
          </div>
          <label>
            복기 제목
            <input
              maxLength={70}
              value={title}
              placeholder="예) 상승채널 하단 0.618 눌림"
              onChange={(e) => name(e.target.value)}
            />
          </label>
          <label>
            진입 근거
            <textarea
              rows={2}
              value={thesis}
              maxLength={4000}
              onChange={(e) => idea(e.target.value)}
              placeholder="기다린 구간과 손절 기준"
            />
          </label>
          <label>
            {kind === '미체결' ? '미체결·취소 사유' : '폐기 사유'}
            <textarea
              aria-label="취소 또는 폐기 사유"
              rows={2}
              maxLength={4000}
              value={reason}
              onChange={(e) => explain(e.target.value)}
              placeholder="예) 눌림 없이 상승해 주문 취소"
            />
          </label>
          <div className="j-row">
            <b>관찰 구간 · KST</b>
            <select
              aria-label="복기 시간봉"
              value={period}
              onChange={(e) => change(e.target.value as Period)}
            >
              {Object.keys(periods).map((k) => (
                <option key={k}>{k}</option>
              ))}
            </select>
          </div>
          <label>
            시작 · 선택
            <input
              type="datetime-local"
              aria-label="관찰 시작"
              value={start}
              onChange={(e) => begin(e.target.value)}
            />
          </label>
          <label>
            종료 · 취소 또는 폐기 시점
            <input
              type="datetime-local"
              aria-label="관찰 종료"
              value={at}
              onChange={(e) => end(e.target.value)}
            />
          </label>
          <small>시작을 입력하면 대기 중 가격을 비교해요. 시각이 불확실하면 비워 두세요.</small>
          {fibs.length > 0 && (
            <label>
              비교할 피보나치 · 0 → 1
              <select
                aria-label="비교할 피보나치"
                value={fibId}
                onChange={(e) => setFib(e.target.value)}
              >
                <option value="">선택 안 함</option>
                {fibs.map((d) => {
                  const f = fibPrices(d)
                  return (
                    <option value={d.id} key={d.id}>
                      {price(f.zero)} → {price(f.one)} · 0.618은 {price(f.retrace)}
                    </option>
                  )
                })}
              </select>
            </label>
          )}
          <small>
            작도와 계산값을 일지에 보관해요. 거래소 주문과 실거래·모의매매 통계에는 영향이 없어요.
          </small>
        </div>
        {error && (
          <div className="missed-error" role="alert">
            {error}
          </div>
        )}
        <div className="box-save">
          <button onClick={close}>취소</button>
          <button type="submit" disabled={!!error} onClick={() => save(next)}>
            <Check />
            {prev ? '복기 수정' : '복기 저장'}
          </button>
        </div>
      </div>
    </dialog>
  )
}

function useReviewBars(m: Missed) {
  const [now, refresh] = useState(Date.now)
  const { from, to } = reviewWindow(m, now)
  const [state, set] = useState<{ from: number; to: number; bars?: Candle[] }>()
  useEffect(() => {
    if (to >= m.at + DAY) return
    const id = window.setInterval(() => {
      if (!document.hidden) refresh(Date.now())
    }, 60000)
    return () => clearInterval(id)
  }, [m.at, to])
  const cache = useRef<{ from: number; to: number; bars: Candle[] } | undefined>(undefined)
  const [retry, again] = useState(0)
  useEffect(() => {
    const ctrl = new AbortController()
    const finish = (bars?: Candle[]) => {
      if (!ctrl.signal.aborted) set({ from, to, bars })
    }
    const old = cache.current
    const prior = old && old.from === from && old.to <= to ? old : undefined
    reviewMinutes(prior?.to ?? from, to, ctrl.signal).then(
      (rows) => {
        if (ctrl.signal.aborted) return
        const bars = prior ? prior.bars.concat(rows) : rows
        if (bars.length === (to - from) / minute && bars.every((bar, k) => bar.t === from + k * minute))
          cache.current = { from, to, bars }
        finish(bars)
      },
      () => finish(),
    )
    return () => ctrl.abort()
  }, [from, to, retry])
  const loaded = state?.from === from && state.to === to
  return {
    now,
    loaded,
    bars: loaded ? state.bars : undefined,
    retry: () => {
      set(undefined)
      refresh(Date.now())
      again((n) => n + 1)
    },
  }
}

export function MissedAnalysis({ item }: { item: JournalItem }) {
  const m = item.missed!
  const plan = item.plan!
  const { now, loaded, bars, retry } = useReviewBars(m)
  const a = bars && analyseMissed(plan, m, bars, now)
  const limit = threeR(plan)
  const d = item.snapshot?.find((d) => d.id === m.fibId && d.tool === 'fib')
  const fib = d && fibPrices(d)
  const reach = (p: number) =>
    a?.reached(p) === undefined ? '' : a.reached(p) ? ' · 도달' : ' · 미도달'
  const comparison = (name: string, p: number) => {
    const r = sizePlan({ ...plan, entry: p })
    return (
      <p>
        {name}
        <b>
          {price(p)}
          {'netR' in r ? ' · ' + netRatio(r.netR) : ''}
          {reach(p)}
        </b>
      </p>
    )
  }
  return (
    <>
      <div className="j-info">
        {a?.extreme != null && (
          <p>
            대기 중 {item.side === 'LONG' ? '최저' : '최고'}가
            <b>
              {price(a.extreme)} · {localStamp(a.closestAt!).slice(-5)}
            </b>
          </p>
        )}
        {comparison('계획 진입', plan.entry)}
        {limit !== undefined && comparison('손익비 3 기준', limit)}
        {fib && (
          <>
            {comparison('0.5 되돌림', fib.mid)}
            {comparison('0.618 되돌림', fib.retrace)}
          </>
        )}
      </div>
      {(!m.since || m.at - m.since > 7 * DAY) && (
        <small>대기 구간 비교는 관찰 시작부터 종료까지 7일 이내로 설정해 주세요.</small>
      )}
      {a ? (
        <div className="j-hint">
          종료 후 24시간 ·{' '}
          {a.first
            ? (a.first.level === '같은 봉'
                ? '같은 1분봉에서 양쪽 도달 · 순서 미상'
                : a.first.level + ' 먼저 도달') +
              ' (' +
              localStamp(a.first.at) +
              ')'
            : a.complete
              ? '양쪽 미도달'
              : '관찰 중 · ' + localStamp(a.to) + '까지 미도달'}
        </div>
      ) : loaded ? (
        <div className="j-row">
          <small>분봉을 모두 확인할 수 없어요.</small>
          <button className="j-link" onClick={retry}>
            다시 조회
          </button>
        </div>
      ) : (
        <small>분봉을 확인하고 있어요…</small>
      )}
      <small>
        Binance 마감 1분봉 · KST · 수수료 반영
        <br />
        대기 중 가격 도달과 종료 후 흐름을 비교해요. Gate 체결 여부나 실현 손익을 뜻하지 않아요.
      </small>
    </>
  )
}

export function MissedSummary({ items }: { items: JournalItem[] }) {
  const count = items.filter((i) => i.missed?.kind === '미체결').length
  const passed = items.filter((i) => {
    const r = sizePlan(i.plan!)
    return 'netR' in r && r.netR >= 3
  }).length
  return (
    <div className="j-info">
      <p>
        미체결 / 주문 전 폐기
        <b>
          {count}건 / {items.length - count}건
        </b>
      </p>
      <p>
        계획 손익비 3 이상<b>{passed}건</b>
      </p>
      <p>
        계획 준수
        <b>
          {items.filter((i) => i.adherence === '지켰다').length} /{' '}
          {items.filter((i) => i.adherence).length}건 평가
        </b>
      </p>
    </div>
  )
}
