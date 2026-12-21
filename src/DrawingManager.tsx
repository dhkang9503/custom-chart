import { useEffect, useRef, useState } from 'react'
import { Eye, EyeOff, Lock, Unlock, Settings2, Palette, Trash2, X } from 'lucide-react'
import { boxCaption, drawingColor, price, type Drawing } from './model.ts'
import type { useLocalList } from './preferences.ts'

import { positionPlan, priceKeys } from './position.ts'
import { sizePlan } from './risk.ts'
import { netRatio } from './PositionTags.tsx'

type List = ReturnType<typeof useLocalList<string>>
const tools = ['position','fib', 'box', 'horizontal', 'line', 'channel', 'measure'] as const

export function DrawingManager({ drawings, locked, hidden, globalLock, shared, close, remove, edit, name }: {
  drawings: Drawing[]; locked: List; hidden: List; shared: boolean; globalLock: boolean
  close: () => void; remove: (d: Drawing) => void; edit: (item: Drawing | 'all') => void
  name: (tool: Drawing['tool']) => string
}) {
  const modal = useRef<HTMLDialogElement>(null)
  const [deleting, confirm] = useState<Drawing>()
  useEffect(() => {
    const el = modal.current!
    el.showModal()
    return () => el.close()
  }, [])
  function toggle(items: Drawing[], title: string, group = false) {
    const shown = items.some(d => !hidden.has(d.id))
    const action = shown ? '숨기기' : '표시'
    return <button className="layer-eye" aria-label={title + ' ' + action}
      aria-pressed={shown} onClick={() => hidden.change(items.map(d => d.id), shown)}>
      {shown ? <Eye /> : <EyeOff />}{group && action}
    </button>
  }
  return <dialog ref={modal} className="box-editor layer-dialog" aria-label="작도 관리"
    onCancel={close} onClick={e => { if (e.target === modal.current) close() }}>
    <div className="box-head">
      <h2>작도 관리</h2>
      <small>{drawings.filter(d => !hidden.has(d.id)).length} / {drawings.length} 표시</small>
      <button aria-label="작도 관리 닫기" onClick={close}><X /></button>
    </div>
    <div className="layer-info">
      <span>표시와 개별 잠금은 이 기기에서만 적용돼요.</span>
      {!!drawings.length && toggle(drawings, '모든 작도', true)}
    </div>
    <div className="box-rows">
      {globalLock && <p className="layer-info">전체 잠금 중에는 편집과 삭제가 제한돼요.</p>}
      {!drawings.length && <p className="layer-info">차트에 그린 작도가 여기에 표시돼요.</p>}
      {tools.map(tool => {
        const items = drawings.filter(d => d.tool === tool).reverse().sort((a,b) => b.side - a.side)
        if (!items.length) return null
        const shown = items.filter(d => !hidden.has(d.id)).length
        return <section key={tool}>
          <div className="layer-heading">
            <strong>{name(tool)} <small>{shown}/{items.length}</small></strong>
            {tool === 'box' && <button disabled={globalLock || items.every(d => locked.has(d.id))}
              onClick={() => edit('all')}><Palette />박스 편집</button>}
            {toggle(items, name(tool) + ' 전체', true)}
          </div>
          {items.map(d => {
            const plan = tool === 'position' ? positionPlan(d) : undefined
            const r = plan && sizePlan(plan)
            const title = (d.side ? '현재' : '과거') + ' · ' +
              (tool === 'box' ? boxCaption(d) || name(tool) : r?.side ? (r.side==='LONG'?'롱':'숏') + ' ' + d.risk!.leverage + '×' : name(tool))
            const prices = plan ? priceKeys.map(key => plan[key]) : d.points.map(p => p.p)
            const values = prices.map(p => price(p, 1)).join(' → ')
            const label = title + ' ' + values
            const fixed = locked.has(d.id)
            return <div key={d.id} className="layer-row" data-hidden={hidden.has(d.id)}>
              <div className="layer-name">
                <strong style={{color:r?.side ? (r.side==='LONG'?'#46dfbc':'#ff8295') : drawingColor(d)}}>{title}</strong>
                <small>{r ? '진입 · 손절 · 익절' : ''} {values}</small>
                {r && ('error' in r ? <small>{r.error}</small> :
                  <small className="pos-compare">수수료 전 1 : {price(r.grossR,2)} · 후 {netRatio(r.netR)} · 증거금 {price(r.initial,2)} USDT</small>)}
              </div>
              {deleting === d && !globalLock && !fixed ? <>
                <button onClick={() => confirm(undefined)}>취소</button>
                <button className="red" onClick={() => { remove(d); confirm(undefined) }}>
                  {shared ? '공유 삭제 확인' : '삭제 확인'}
                </button>
              </> : <>
                <button disabled={globalLock || fixed} aria-label={label + ' 편집'}
                  onClick={() => edit(d)}>{r ? <Settings2/> : <Palette />}</button>
                {toggle([d], label)}
                <button aria-label={label + (fixed ? ' 잠금 해제' : ' 잠금')} aria-pressed={fixed}
                  onClick={() => locked.change([d.id], !fixed)}>{fixed ? <Lock /> : <Unlock />}</button>
                <button aria-label={label + ' 삭제'} disabled={fixed || globalLock} onClick={() => confirm(d)}><Trash2 /></button>
              </>}
            </div>
          })}
        </section>
      })}
    </div>
  </dialog>
}
