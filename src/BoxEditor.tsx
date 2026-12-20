import { useEffect, useRef, useState } from 'react'
import { Check, MoveRight, Trash2, Undo2, X } from 'lucide-react'
import {
  drawingColor, extended, toggleExtension, boxLabelLimit, boxStart, boxTones, price, validBoxLabel, withBoxStart,
  type BoxTone, type Candle, type Drawing,
} from './model.ts'
import './boxes.css'

type Props = {
  locked: string[]
  initial: 'all' | Drawing
  name: string
  drawings: Drawing[]
  bars: Candle[]
  close: () => void
  save: (drawings: Drawing[]) => void
}

const stamp = (t: number) => new Date(t).toISOString().slice(0, 16).replace('T', ' ')
const high = (d: Drawing) => Math.max(d.points[0].p, d.points[1].p)
const tones = Object.keys(boxTones) as BoxTone[]
const colors = { support: '연두', resistance: '주홍', watch: '노랑', reference: '회색', blue: '파랑', violet: '보라' }
function row(original: Drawing) {
  return { original, box: original, start: original.tool === 'box' ? stamp(boxStart(original)) : '', remove: false }
}

export function DrawingEditor({initial, name: toolName, locked, drawings, bars, close, save}: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [rows, setRows] = useState(() => (initial === 'all'
    ? drawings.filter(d => d.tool === 'box' && !locked.includes(d.id)).sort((a,b) => b.side - a.side || high(b) - high(a))
    : [initial]).map(row))
  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [])
  const changes = new Map<string, Drawing | null>()
  const errors = new Map<string, string>()
  const removed = rows.filter(r => r.remove).length
  for (const {original, box, start, remove} of rows) {
    const {id} = box
    if (remove) changes.set(id, null)
    else {
      let next = box
      if (original.tool === 'box' && start !== stamp(boxStart(original))) {
        const t = Date.parse(start.replace(' ', 'T') + ':00Z')
        if (!Number.isFinite(t) || stamp(t) !== start || !bars.some(b => b.t === t))
          errors.set(id, '불러온 봉의 시작 시각을 UTC로 입력해 주세요.')
        else next = withBoxStart(box, t)
      }
      if (next.boxLabel !== undefined) {
        if (!validBoxLabel(next.boxLabel)) errors.set(id, '한 줄로 32자까지 입력할 수 있어요.')
        next = {...next, boxLabel: next.boxLabel.trim()}
        if (!next.boxLabel) delete next.boxLabel
      }
      if (JSON.stringify(next) !== JSON.stringify(original)) changes.set(id, next)
    }
    if (changes.has(id) && JSON.stringify(drawings.find(d => d.id === id)) !== JSON.stringify(original))
      errors.set(id, '다른 기기에서 바뀐 작도예요. 닫고 다시 열어 주세요.')
    if (changes.has(id) && locked.includes(id)) errors.set(id, '잠긴 작도예요. 잠금을 해제해 주세요.')
  }
  const disabled = errors.size > 0 || !changes.size
  return <dialog ref={dialog} className="box-editor" aria-labelledby="box-title" onCancel={close}>
    <form onSubmit={event => {
      event.preventDefault()
      if (!disabled) save(drawings.flatMap(d => changes.has(d.id) ? changes.get(d.id) ?? [] : d))
    }}>
      <div className="box-head">
        <h2 id="box-title">{initial === 'all' ? '박스 관리' : toolName + ' 편집'}</h2>
        <small>{rows.length}개</small>
        <button type="button" aria-label={toolName + ' 편집 닫기'} onClick={close}><X /></button>
      </div>
      <div className="box-rows">
        {rows.map(({box, start, remove}, i) => {
          const isBox = box.tool === 'box'
          const range = isBox ? price(Math.min(box.points[0].p,box.points[1].p)) + ' – ' + price(high(box))
            : box.points.map(p => price(p.p)).join(' → ')
          const selected = isBox ? box.boxTone ?? (box.projected ? 'violet' : 'blue') : box.tone
          const name = (box.side ? '현재' : '과거') + ' ' + range
          const update = (patch: Partial<typeof rows[number]>) =>
            setRows(old => old.with(i, {...old[i], ...patch}))
          const change = (patch: Partial<Drawing>) => update({box: {...box, ...patch}})
          return <section key={box.id} aria-label={name} className="box-row">
            <div className="box-strip">
              <span>{box.side ? '현재' : '과거'}</span>
              <strong style={{color:drawingColor(box)}}>{range}</strong>
              {isBox && <button type="button" className={remove ? '' : 'red'} aria-label={remove ? '삭제 취소' : '박스 삭제'}
                onClick={() => update({remove: !remove})}>
                {remove ? <><Undo2/>삭제 취소</> : <Trash2 />}
              </button>}
            </div>
            {!remove && <>
              <div className="box-palette" role="group" aria-label={toolName + ' 색상'}>
                {tones.map(t => <button type="button" key={t}
                  aria-pressed={selected === t}
                  style={{color:boxTones[t].color}} onClick={() => change(isBox ? {boxTone:t} : {tone:t})}>
                  <i />{isBox ? boxTones[t].name : colors[t]}
                </button>)}
              </div>
              {isBox && <input aria-label="박스 글씨" className="box-caption" placeholder="근거 또는 메모 입력" maxLength={boxLabelLimit}
                value={box.boxLabel ?? ''} onChange={e => change({boxLabel:e.target.value})}/>}
              <div className="box-options">
                {isBox ? <label>시작 봉 <small>UTC</small>
                  <input aria-label="시작 봉 UTC" placeholder="YYYY-MM-DD HH:00" value={start}
                    spellCheck={false} autoComplete="off" onChange={e => update({start:e.target.value})}/>
                </label> : <button type="button" disabled={!box.tone} onClick={() => {
                  const next = {...box}
                  delete next.tone
                  update({box:next})
                }}>기본 색상</button>}
                <button type="button" aria-pressed={extended(box)}
                  aria-label={box.tool === 'horizontal' ? '양쪽 연장' : '오른쪽 연장'}
                  onClick={() => update({box:toggleExtension(box)})}>
                  <MoveRight />{box.tool === 'horizontal' ? '양쪽 연장' : '연장'}
                </button>
              </div>
              {box.tool === 'horizontal' && <small>양쪽 연장을 끄면 기준점부터 오른쪽으로만 표시해요.</small>}
              {box.tool === 'measure' && <small>두 가격선만 연장하고 측정값은 원래 두 점을 기준으로 계산해요.</small>}
            </>}
            {errors.has(box.id) && <p role="alert">{errors.get(box.id)}</p>}
          </section>
        })}
      </div>
      <div className="box-save">
        <button type="button" onClick={close}>취소</button>
        <button type="submit" disabled={disabled}><Check/>{removed ? removed+'개 삭제 포함 · ' : ''}저장</button>
      </div>
    </form>
  </dialog>
}
