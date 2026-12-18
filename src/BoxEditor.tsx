import { useEffect, useRef, useState } from 'react'
import { Check, MoveRight, Trash2, Undo2, X } from 'lucide-react'
import {
  boxColor, boxLabelLimit, boxStart, boxTones, HOUR, price, validBoxLabel, withBoxStart,
  type BoxTone, type Candle, type Drawing,
} from './model.ts'
import './boxes.css'

type Props = {
  locked: string[]
  initial: 'all' | Drawing
  drawings: Drawing[]
  bars: Candle[]
  close: () => void
  save: (drawings: Drawing[]) => void
}

const stamp = (t: number) => new Date(t).toISOString().slice(0, 16).replace('T', ' ')
const high = (d: Drawing) => Math.max(d.points[0].p, d.points[1].p)
const tones = Object.keys(boxTones) as BoxTone[]
function row(original: Drawing) {
  return { original, box: original, start: stamp(boxStart(original)), remove: false }
}

export function BoxEditor({initial, locked, drawings, bars, close, save}: Props) {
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
      if (start !== stamp(boxStart(original))) {
        const t = Date.parse(start.replace(' ', 'T') + ':00Z')
        if (!Number.isFinite(t) || t % HOUR || stamp(t) !== start || !bars.some(b => b.t === t))
          errors.set(id, '차트에 있는 1시간봉의 시작 시각을 UTC로 입력해 주세요.')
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
      errors.set(id, '다른 기기에서 바뀐 박스예요. 닫고 다시 열어 주세요.')
  }
  const disabled = errors.size > 0 || !changes.size
  return <dialog ref={dialog} className="box-editor" aria-labelledby="box-title" onCancel={close}>
    <form onSubmit={event => {
      event.preventDefault()
      if (!disabled) save(drawings.flatMap(d => changes.has(d.id) ? changes.get(d.id) ?? [] : d))
    }}>
      <div className="box-head">
        <h2 id="box-title">{initial === 'all' ? '박스 관리' : '박스 편집'}</h2>
        <small>{rows.length}개</small>
        <button type="button" aria-label="박스 편집 닫기" onClick={close}><X /></button>
      </div>
      <div className="box-rows">
        {rows.map(({box, start, remove}, i) => {
          const range = price(Math.min(box.points[0].p,box.points[1].p)) + ' – ' + price(high(box))
          const name = (box.side ? '현재' : '과거') + ' ' + range
          const update = (patch: Partial<typeof rows[number]>) =>
            setRows(old => old.with(i, {...old[i], ...patch}))
          const change = (patch: Partial<Drawing>) => update({box: {...box, ...patch}})
          return <section key={box.id} aria-label={name} className="box-row">
            <div className="box-strip">
              <span>{box.side ? '현재' : '과거'}</span>
              <strong style={{color:boxColor(box)}}>{range}</strong>
              <button type="button" className={remove ? '' : 'red'} aria-label={remove ? '삭제 취소' : '박스 삭제'}
                onClick={() => update({remove: !remove})}>
                {remove ? <><Undo2/>삭제 취소</> : <Trash2 />}
              </button>
            </div>
            {!remove && <>
              <div className="box-palette" role="group" aria-label="박스 색상">
                {tones.map(t => <button type="button" key={t} aria-label={boxTones[t].name}
                  aria-pressed={(box.boxTone ?? (box.projected ? 'violet' : 'blue')) === t}
                  style={{color:boxTones[t].color}} onClick={() => change({boxTone:t})}>
                  <i />{boxTones[t].name}
                </button>)}
              </div>
              <input aria-label="박스 글씨" className="box-caption" placeholder="근거 또는 메모 입력" maxLength={boxLabelLimit}
                value={box.boxLabel ?? ''} onChange={e => change({boxLabel:e.target.value})}/>
              <div className="box-options">
                <label>시작 봉 <small>UTC</small>
                  <input aria-label="시작 봉 UTC" placeholder="YYYY-MM-DD HH:00" value={start}
                    spellCheck={false} autoComplete="off" onChange={e => update({start:e.target.value})}/>
                </label>
                <button type="button" aria-pressed={!!box.extendRight} aria-label="오른쪽 연장"
                  onClick={() => change({extendRight: !box.extendRight})}>
                  <MoveRight />연장
                </button>
              </div>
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
