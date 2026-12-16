import { useEffect, useState } from 'react'
import { Eye, EyeOff, RefreshCw } from 'lucide-react'
import { getMember } from './room.ts'
import { kst, type Trade } from './scenario.ts'
import {
  actions,
  comparePlan,
  hasAccountSummary,
  isRiskDefault,
  syncProblem,
  validRisk,
  type ExchangeDisplay,
  type RiskDefault,
  type ExchangeSnapshot,
} from './exchange.ts'
import { OrderPanel, JournalRow } from './OrderPanel.tsx'
import './exchange.css'

const usd = (x: number | null) =>
  x == null ? '—' : x.toLocaleString('en-US', { maximumFractionDigits: 2 })
const qty = (x: number) => x.toLocaleString('en-US', { maximumFractionDigits: 8 })
const time = (x: number) => kst(x).slice(5).replace('T', ' ')
const side = (value: string) => (value === 'LONG' ? '롱' : '숏')
type State = {
  status: 'off' | 'error' | 'ready'
  issue?: 'disabled' | 'denied'
  problem?: string
  data?: ExchangeSnapshot
}

// A poll started before a settings change can finish after the write.
function latest<T extends { revision: number }>(a?: T, b?: T) {
  return (a?.revision ?? -1) > (b?.revision ?? -1) ? a : b
}

// Account data lives in memory only, separate from both personal and shared
// drawings. Clear it when the tab is hidden or the pairing changes.
export function useExchange(enabled: boolean) {
  const [state, setState] = useState<State>({ status: 'off' })
  const overlay = !!state.data && (state.data.display?.visible ?? true)
  const [savingDisplay, setSavingDisplay] = useState(false)
  const [displayError, setDisplayError] = useState('')
  const [savingRisk, setSavingRisk] = useState(false)
  const [riskError, setRiskError] = useState('')
  const [refresh, tick] = useState(0)
  const [refreshing, setRefreshing] = useState(false)
  useEffect(() => {
    const member = getMember()
    if (!enabled || !member) {
      setState({ status: 'off' })
      setRefreshing(false)
      return
    }
    let active = true,
      timer: number | undefined,
      request: AbortController | undefined
    async function readRisk(controller: AbortController) {
      try {
        const result = await fetch('/api/exchange/risk', {
          method: 'POST',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...member, command: { action: 'read' } }),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]),
          redirect: 'error',
        })
        const risk = result.ok && (await result.json())?.risk
        if (!active || controller !== request || !isRiskDefault(risk)) return
        setState((prev) =>
          prev.data ? { ...prev, data: { ...prev.data, risk: latest(prev.data.risk, risk) } } : prev,
        )
      } catch {
        // Retry on the next poll. Never assume a percentage.
      }
    }
    async function poll() {
      if (!active || document.hidden) return
      const controller = new AbortController()
      request = controller
      const timeout = window.setTimeout(() => controller.abort(), 8000)
      let delay = 10000
      try {
        const res = await fetch('/api/exchange/snapshot', {
          method: 'POST',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(member),
          signal: controller.signal,
          redirect: 'error',
        })
        const data = await res.json()
        if (!active || controller !== request) return
        if (res.status === 403 || data?.error === 'disabled') {
          setState({ status: 'off', issue: res.status === 403 ? 'denied' : 'disabled' })
          delay = 120000
        } else if (res.ok && data?.fresh === true && hasAccountSummary(data)) {
          setState((prev) => ({
            status: 'ready',
            data: {
              ...data,
              display: latest<ExchangeDisplay>(prev.data?.display, data.display),
              risk: latest(prev.data?.risk, isRiskDefault(data.risk) ? data.risk : undefined),
            },
          }))
          // During rollout a snapshot may lack the room preference. Read it
          // separately without delaying the account, order or position display.
          if (!isRiskDefault(data.risk)) void readRisk(controller)
          if (data.trading?.active || data.position || data.orders.length) delay = 3000
        } else {
          setState({ status: 'error', problem: syncProblem(res.ok ? 'invalid_data' : data?.reason) })
          delay = 20000
        }
      } catch {
        if (active && request === controller) {
          setState({ status: 'error', problem: controller.signal.aborted ? syncProblem('client_timeout') : '' })
          delay = 20000
        }
      } finally {
        clearTimeout(timeout)
        if (active && request === controller) {
          setRefreshing(false)
          timer = window.setTimeout(poll, delay)
        }
      }
    }
    function clear() {
      clearTimeout(timer)
      request?.abort()
      request = undefined
    }
    function visibility() {
      clear()
      if (document.hidden) setState({ status: 'off' })
      else void poll()
    }
    function pairing() {
      const next = getMember()
      if (next?.key !== member?.key || next?.room !== member?.room) {
        active = false
        clear()
        setRefreshing(false)
        setState({ status: 'off', issue: 'denied' })
      }
    }
    void poll()
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('online', visibility)
    window.addEventListener('storage', pairing)
    return () => {
      active = false
      clear()
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('online', visibility)
      window.removeEventListener('storage', pairing)
    }
  }, [enabled, refresh])
  function reload() {
    setRefreshing(true)
    tick((v) => v + 1)
  }
  async function savePreference(command: ExchangeDisplay | RiskDefault) {
    const member = getMember()
    const risk = 'percent' in command
    const resource = risk ? 'risk' : 'display'
    const saving = risk ? setSavingRisk : setSavingDisplay
    const report = risk ? setRiskError : setDisplayError
    if (!enabled || !member || !state.data || (risk ? savingRisk : savingDisplay)) return
    saving(true)
    report('')
    try {
      const res = await fetch('/api/exchange/' + resource, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
        body: JSON.stringify({ ...member, command }),
      })
      const result = await res.json()
      const next = getMember()
      if (next?.room !== member.room || next.key !== member.key) return
      if (res.status === 403 || result?.error === 'disabled') {
        setState({ status: 'off', issue: res.status === 403 ? 'denied' : 'disabled' })
        reload()
        return
      }
      const value = result?.[resource]
      if (
        (!res.ok && res.status !== 409) ||
        !Number.isSafeInteger(value?.revision) ||
        (risk ? !validRisk(value.percent) : typeof value.visible !== 'boolean')
      )
        throw new Error()
      setState((prev) => {
        if (!prev.data) return prev
        const next = latest<ExchangeDisplay | RiskDefault>(prev.data[resource], value)
        return { ...prev, data: { ...prev.data, [resource]: next } }
      })
      if (res.status === 409) report('다른 기기에서 바꾼 최신 설정을 적용했어요.')
    } catch {
      report('설정 저장을 확인하지 못했어요. 다시 조회해 주세요.')
      reload()
    } finally {
      saving(false)
    }
  }
  const show = (visible: boolean) => savePreference({ visible, revision: state.data?.display?.revision ?? 0 })
  const saveRisk = (percent: number) => savePreference({ percent, revision: state.data?.risk?.revision ?? 0 })
  return {
    ...state, overlay, show, savingDisplay, displayError, reload, refreshing,
    saveRisk, savingRisk, riskError,
  }
}
export type ExchangeView = ReturnType<typeof useExchange>

export function ExchangePanel({ view, trade: saved, synced, onRisk }: {
  view: ExchangeView
  trade?: Trade
  synced: boolean
  onRisk?: (risk: number) => string
}) {
  const data = view.data
  if (!data)
    return (
      <div className="ex-panel">
        <p className="sc-warn">Gate 갱신 지연 · {view.problem || '이전 계좌 수치는 숨겼어요.'}</p>
        <button onClick={view.reload}>
          <RefreshCw /> 다시 조회
        </button>
      </div>
    )
  const { account, position, orders, fills, history, events } = data
  const run = data.trading?.active
  const trade = run && saved && run.plan.id === saved.id ? { ...saved, ...run.plan } : saved
  const c = trade && comparePlan(data, trade)
  const stop =
    position &&
    orders.filter((o) => o.kind === 'SL' && o.side === (position.side === 'LONG' ? 'SELL' : 'BUY'))
  return (
    <div className="ex-panel">
      <div className="ex-header">
        <div>
          <strong>Gate · BTCUSDT</strong>
          <small>
            {data.canTrade ? '실주문 가능' : '읽기 전용'} ·{' '}
            {data.streaming ? '실시간 + 주기 조회' : '주기 조회'} · {time(data.syncedAt)} KST
          </small>
        </div>
        <button onClick={view.reload} aria-label="Gate 새로고침">
          <RefreshCw />
        </button>
      </div>
      <div className="ex-card">
        <div className="ex-pair">
          <span>
            순자산 · USDT<b>{usd(account.equity)}</b>
          </span>
          <span>
            주문 가능<b>{usd(account.available)}</b>
          </span>
        </div>
        <small>
          잔고 {usd(account.balance)} · 포지션 증거금 {usd(account.positionMargin)} · 주문 증거금{' '}
          {usd(account.orderMargin)}
        </small>
      </div>
      <OrderPanel
        data={data}
        trade={trade}
        reload={view.reload}
        key={run?.ticket ?? trade?.id}
        onRisk={onRisk}
        synced={synced}
      />
      <div className="ex-card">
        {position ? (
          <>
            <div className="ex-row">
              <strong className={position.side === 'LONG' ? 'green' : 'red'}>
                {side(position.side)} {qty(position.quantity)} BTC
              </strong>
              <span>
                {position.marginMode === 'CROSS' ? '교차' : '격리'}{' '}
                {position.leverage ? position.leverage + '×' : ''}
              </span>
            </div>
            <div className="ex-row">
              <span>실제 평단 {usd(position.entryPrice)}</span>
              <b className={position.unrealizedPnl >= 0 ? 'green' : 'red'}>
                미실현 {usd(position.unrealizedPnl)}
              </b>
            </div>
            {stop && !stop.length && <p className="sc-warn">활성 손절 주문을 확인하지 못했어요.</p>}
            {stop &&
              !!stop.length &&
              !stop.some((o) => o.closeAll) &&
              stop.reduce((v, o) => v + o.remainingQuantity, 0) + 1e-10 < position.quantity && (
                <p className="sc-warn">손절 주문 수량이 보유 수량보다 적어요.</p>
              )}
          </>
        ) : (
          <strong>보유 포지션 없음</strong>
        )}
        <button
          className="ex-display"
          aria-pressed={view.overlay}
          disabled={view.savingDisplay}
          onClick={() => view.show(!view.overlay)}
        >
          {view.overlay ? <Eye /> : <EyeOff />} 차트에 평단·체결 표시
        </button>
        <small role="status">
          {view.displayError || (view.savingDisplay ? '저장 중…' : '연결된 모든 기기에 함께 적용돼요.')}
        </small>
      </div>
      {trade && c && (
        <div className="ex-card">
          <strong>단기 비교 · {side(trade.side)}</strong>
          {c.opposite ? (
            <p className="sc-warn">실제 포지션 방향이 달라 비교를 보류해요.</p>
          ) : (
            <>
              <div className="ex-row">
                <span>구간 내 미체결</span>
                <b>{qty(c.left)} BTC</b>
              </div>
              {c.total > 0 && (
                <>
                  <div className="ex-row">
                    <span>전량 체결 시 평단</span>
                    <b>{usd(c.average)}</b>
                  </div>
                  <div className="ex-row">
                    <span>손절 {usd(trade.sl)} 기준 손실</span>
                    <b>{usd(c.currentLoss)} USDT</b>
                  </div>
                  <div className="ex-row">
                    <span>전량 체결 시 손실</span>
                    <b className={c.limit !== null && c.allLoss > c.limit ? 'red' : ''}>
                      {usd(c.allLoss)} USDT
                    </b>
                  </div>
                </>
              )}
              <div className="ex-row">
                <span>순자산의 {trade.risk}%</span>
                <b>{usd(c.limit)} USDT</b>
              </div>
              <small>
                같은 방향의 보유분 전체와 매집 구간 내 지정가 잔량을 합산한 추정치예요.
                수수료·펀딩비·슬리피지는 제외해요.
              </small>
            </>
          )}
        </div>
      )}
      {!!data.trading?.journal.length && (
        <details className="ex-list">
          <summary>시나리오 매매일지 · {data.trading.journal.length}</summary>
          {data.trading.journal.map((item) => (
            <JournalRow key={item.ticket} item={item} />
          ))}
        </details>
      )}
      <details className="ex-list" open>
        <summary>활성 주문 · {orders.length}</summary>
        {orders.map((o) => (
          <div className="ex-row" key={o.id}>
            <span>
              {{ TP: '익절', SL: '손절', REDUCE: '감축', TRIGGER: '조건부', LIMIT: '지정가' }[o.kind]}{' '}
              {o.side === 'BUY' ? '매수' : o.side === 'SELL' ? '매도' : ''}{' '}
              <b>{usd(o.triggerPrice ?? o.price)}</b>
              {o.triggerPrice !== null && (
                <small>발동 후 {o.price === 0 ? '시장가' : '지정가 ' + usd(o.price)}</small>
              )}
              {o.triggerPrice !== null && o.orderType && (
                <small>
                  {o.orderType} · {o.timeInForce?.toUpperCase()} ·{' '}
                  {['체결가', '표시가', '지수가'][o.triggerBasis ?? -1] ?? '기준가 미확인'}
                </small>
              )}
              {o.filledQuantity > 0 && <small>체결 {qty(o.filledQuantity)} BTC</small>}
            </span>
            <span>{o.closeAll ? '전량' : qty(o.remainingQuantity) + ' BTC'}</span>
          </div>
        ))}
      </details>
      <details className="ex-list">
        <summary>최근 체결 · {fills.length}</summary>
        {fills.map((f) => (
          <div key={f.id} className="ex-row">
            <span>
              {time(f.at)} · {f.side === 'BUY' ? '매수' : '매도'}
              <small>
                {qty(f.quantity)} BTC · 수수료 {f.fee === null ? '—' : qty(f.fee)}
              </small>
            </span>
            <b>{usd(f.price)}</b>
          </div>
        ))}
      </details>
      <details className="ex-list">
        <summary>종료 내역 · {history.length}</summary>
        {history.map((t) => (
          <div className="ex-record" key={t.id}>
            <div className="ex-row">
              <span>
                {time(t.at)} · {side(t.side)}
              </span>
              <b className={t.pnl >= 0 ? 'green' : 'red'}>{usd(t.pnl)} USDT</b>
            </div>
            <small>
              평단 {usd(t.entryPrice)} → {usd(t.exitPrice)} · 수수료 {usd(t.fee)} · 펀딩{' '}
              {usd(t.funding)}
            </small>
          </div>
        ))}
      </details>
      <details className="ex-list">
        <summary>
          최근 이벤트 · {events.length}
          {data.eventsPending ? ' · 전송 대기' : ''}
        </summary>
        {events.map((e) => (
          <div key={e.id} className="ex-row">
            <span>{actions[e.type]}</span>
            <small>{time(e.at)}</small>
          </div>
        ))}
      </details>
      <small>차트와 미체결 폐기선은 Binance, 실주문과 익절·손절은 Gate 기준이에요.</small>
    </div>
  )
}
