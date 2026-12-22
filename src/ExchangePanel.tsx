import { ticketVersion, type ChartTicket } from './ticket.ts'
import { useEffect, useState, useRef, useLayoutEffect } from 'react'
import { Eye, EyeOff, RefreshCw, PanelRightClose, Wallet, X } from 'lucide-react'
import { layerNames, orderName, orderPrice, orderTint, protective, type Layer } from './gateLayers.ts'
import { useLocalList } from './preferences.ts'
import { getMember } from './room.ts'
import { kst } from './scenario.ts'
import {
  actions,
  hasAccountSummary,
  syncProblem,
  type ExchangeSnapshot,
} from './exchange.ts'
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

// Account data lives in memory only, separate from both personal and shared
// drawings. Clear it when the tab is hidden or the pairing changes.
export function useExchange(enabled: boolean) {
  const [state, setState] = useState<State>({ status: 'off' })
  const layers = useLocalList<Layer>('gate')
  const [hidden, hide] = useState(() => {
    try { return localStorage.getItem('fractal.hideGateAmounts.v1') === '1' } catch { return false }
  })
  function toggleAmounts() {
    hide(!hidden)
    try { localStorage.setItem('fractal.hideGateAmounts.v1', hidden ? '0' : '1') } catch { /* Session only. */ }
  }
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
    async function poll() {
      if (!active || document.hidden) return
      const controller = new AbortController()
      request = controller
      const timeout = window.setTimeout(() => controller.abort(), 8000)
      let delay = 10000
      try {
        // Rollouts can update static assets, the room and the Gate API at
        // different times. A legacy response is usable for reads only.
        const read = (path: 'desk' | 'snapshot') => fetch('/api/exchange/' + path, {
          method: 'POST',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(member),
          signal: controller.signal,
          redirect: 'error',
        })
        let res = await read('desk')
        let data = await res.json()
        if (res.status === 404 || res.status === 403 ||
            data?.reason === 'api_http_404' || data?.reason === 'missing_order_setup') {
          const issue = data?.reason ? 'Gate API' : 'Worker'
          res = await read('snapshot')
          data = { ...(await res.json()), orderEnabled: false, setupPending: issue }
        }
        if (!active || controller !== request) return
        if (res.status === 403 || data?.error === 'disabled') {
          setState({ status: 'off', issue: res.status === 403 ? 'denied' : 'disabled' })
          delay = 120000
        } else if (res.ok && data?.fresh === true && hasAccountSummary(data)) {
          if (data.orderSetup?.version !== ticketVersion && !data.setupPending) {
            data = { ...data, orderEnabled: false, setupPending: data.orderSetup?.version === 0 ? 'Gate API' : 'Worker' }
          }
          setState({ status: 'ready', data })
          if (data.position || data.orders.length) delay = 3000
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
  const overlay = enabled && state.data ? { ...state.data, hidden: layers.values } : undefined
  return { ...state, overlay, layers, reload, refreshing, hidden, toggleAmounts }
}
export type ExchangeView = ReturnType<typeof useExchange>

type Manage = (ticket: ChartTicket) => void
function ExchangePanel({ view, ranged, manage }: { view: ExchangeView; ranged: boolean; manage: Manage }) {
  const data = view.data
  if (!data)
    return (
      <div className="ex-panel">
        <p className="sc-warn">{view.issue === 'denied' ? '이 차트에는 Gate 조회 권한이 없어요.' :
          view.issue === 'disabled' ? 'Gate 연결 설정을 확인해 주세요.' :
          view.status === 'off' ? '계좌를 조회하고 있어요.' : view.problem || 'Gate 갱신 지연 · 이전 계좌 수치는 숨겼어요.'}</p>
        <button onClick={view.reload}>
          <RefreshCw /> 다시 조회
        </button>
      </div>
    )
  const { account, position, orders, fills, history, events } = data
  const lastTicket = data.chartTickets?.[0]
  const guards = orders.filter(protective)
  const pending = orders.filter(o => !protective(o)).sort((a,b) => orderPrice(b) - orderPrice(a))
  const stop =
    position &&
    orders.filter((o) => o.kind === 'SL' && o.side === (position.side === 'LONG' ? 'SELL' : 'BUY'))
  return (
    <div className="ex-panel">
      <div className="ex-header">
        <div>
          <strong>Gate · BTCUSDT</strong>
          <small>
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
      {data.setupPending && <small>포지션 주문 설정 · {data.setupPending} 갱신 대기 중</small>}
      {data.orderSetup && <details className="ex-list">
        <summary>포지션 주문 설정 · {data.orderEnabled ? '실주문 사용' : '조회 전용'}</summary>
        <small>EC2 서명 {data.orderSetup.server ? '설정됨' : '미설정'} · Worker 서명 {data.orderSetup.worker ? '설정됨' : '미설정'}
          {data.orderSetup.server && data.orderSetup.worker && (data.orderSetup.paired ? ' · 일치' : ' · 불일치')}</small>
        <small>주문 스위치 {data.orderSetup.enabled ? '켜짐' : '꺼짐'}{data.orderEnabled && ' · 연결된 모든 기기에서 주문 가능'}</small>
        <small>Gate API 키의 선물 주문 권한은 Gate에서 별도로 확인하세요.</small>
      </details>}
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
      </div>
      <div className="ex-card">
        <div className="ex-row">
          <b>차트 표시 · 이 기기</b>
          <button className="ex-mask" onClick={view.toggleAmounts}>
            {view.hidden ? <EyeOff /> : <Eye />} 상단 금액 {view.hidden ? '표시' : '숨기기'}
          </button>
        </div>
        <div className="ex-layers">
          {(Object.keys(layerNames) as Layer[]).map(k =>
            <button className={'ex-display layer-' + k} key={k}
              aria-pressed={!view.layers.has(k)} onClick={() => view.layers.change([k], !view.layers.has(k))}>
              {view.layers.has(k) ? <EyeOff /> : <Eye />}{layerNames[k]}
            </button>)}
        </div>
        <small>겹친 미체결 주문의 가격표를 누르면 개별 잔량을 볼 수 있어요.</small>
      </div>
      {([['익절 · 손절', guards], ['미체결 주문', pending]] as const).map(([title, items]) =>
      <details className="ex-list" open key={title}>
        <summary>{title} · {items.length}</summary>
        {!items.length && <small>활성 주문 없음</small>}
        {items.map((o) => (
          <div className="ex-row" key={o.id}>
            <span>
              <b style={{ color: orderTint(o) }}>{orderName(o, position)}</b>{' '}
              <b>{usd(o.triggerPrice ?? o.price)}</b>
              {o.triggerPrice !== null && (
                <small>발동 후 {o.price === 0 ? '시장가' : '지정가 ' + usd(o.price)}</small>
              )}
              {o.triggerPrice !== null && <small>
                {['체결가', '표시가', '지수가'][o.triggerBasis ?? -1] ?? '기준가 미확인'}
                {o.triggerRule === 1 ? ' 이상' : o.triggerRule === 2 ? ' 이하' : ''}
              </small>}
              {o.filledQuantity > 0 && <small>체결 {qty(o.filledQuantity)} BTC</small>}
            </span>
            <span>{o.closeAll ? '전량 · Entire' : (protective(o) ? 'Partial · ' : '') + qty(o.remainingQuantity) + ' BTC'}</span>
          </div>
        ))}
      </details>)}
      {!position && !orders.length && (lastTicket?.status === 'inactive' || lastTicket?.status === 'cancelled') &&
        <div className="ex-row">
          <span>최근 주문 · {usd(lastTicket.plan.entry)}
            <small>{lastTicket.status === 'cancelled' ? '취소 완료' : '미체결 종료 · 종료 사유 미확인'}</small>
          </span>
          <button className="gt-open" onClick={() => manage(lastTicket)}>상세 보기</button>
        </div>}
      {data.chartTickets?.filter(t => ['open','partial','unknown','pending'].includes(t.status) || t.protected !== undefined)
        .map(t => <div className="ex-row" key={t.created}>
          <span>포지션 작도 · {usd(t.plan.entry)}
            <small>체결 {qty(t.filled)} / {qty(t.quantity)} BTC</small>
            {t.status === 'unknown' && t.lookupStatus && <small>{t.lookupStatus}</small>}
            {t.protected !== undefined && <small className={t.protected ? '' : 'sc-warn'}>{t.protected ? 'TP·SL 확인' : 'TP·SL 보호 미확인'}</small>}
          </span>
          <button className="gt-open" onClick={() => manage(t)}>주문 관리</button>
        </div>)}
      {ranged && <small>아래 내역은 매매일지의 집계 시작 기준을 적용해요.</small>}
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
      <small>캔들은 Binance, 계좌와 주문 가격은 Gate 기준이에요.</small>
    </div>
  )
}

export function GatePanel({ view, ranged, docked, ratio, close, manage }: {
  manage: Manage
  ranged: boolean
  view: ExchangeView; docked: boolean; ratio?: number; close: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const el = dialog.current!
    if (docked) el.show()
    else el.showModal()
    return () => el.close()
  }, [docked])
  return <dialog ref={dialog} className={'sc-panel gate-panel' + (docked ? ' sc-docked' : '')}
    style={docked && ratio ? { width: ratio * 100 + '%' } : undefined}
    aria-label="Gate" aria-modal={!docked} onCancel={close}
    onClick={e => { if (!docked && e.target === dialog.current) close() }}>
    <div className="sc-wrap">
      <div className="sc-head">
        <Wallet /><h2>Gate</h2>
        <span className="sc-sync">{view.data?.orderEnabled ? '실주문 사용' : '조회 전용'}</span>
        <button onClick={close} aria-label="Gate 닫기">{docked ? <PanelRightClose /> : <X />}</button>
      </div>
      <div className="sc-scroll"><ExchangePanel view={view} ranged={ranged} manage={manage} /></div>
    </div>
  </dialog>
}
