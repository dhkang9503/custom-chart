import { useState } from 'react'
import { SlidersHorizontal } from 'lucide-react'
import { defaultRisk, validRisk } from './exchange.ts'
import { parsePrice } from './scenario.ts'
import './risk.css'

type Props = {
  value?: number
  equity: number
  isDefault?: boolean
  busy: boolean
  apply: (percent: number) => void
  onEditing?: (open: boolean) => void
}

export function RiskControl({ value, equity, isDefault, busy, apply, onEditing }: Props) {
  const [draft, setDraft] = useState<string>()
  const editing = draft !== undefined
  const percent = editing ? parsePrice(draft) : value
  const valid = validRisk(percent)
  const label = isDefault ? '단기 기본 리스크' : '이번 진입 리스크'
  const amount =
    valid && equity > 0
      ? ((equity * percent) / 100).toLocaleString('en-US', {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }) + ' USDT'
      : '—'
  function edit(open: boolean) {
    setDraft(open ? String(value ?? '') : undefined)
    onEditing?.(open)
  }
  return (
    <div className="gate-risk">
      <div className="risk-head">
        <div>
          <b>{label}</b>
          <span>
            {!editing && value === undefined ? '공유 기본값 확인 중' : '계획 손실 한도 ' + amount}
          </span>
        </div>
        {editing ? (
          <label>
            <input
              aria-label={label + ' (%)'}
              inputMode="decimal"
              maxLength={8}
              value={draft}
              aria-invalid={!valid}
              disabled={busy}
              onChange={(e) => setDraft(e.target.value)}
            />{' '}
            %
          </label>
        ) : (
          <button
            type="button"
            aria-label={label + ' 변경'}
            disabled={busy}
            onClick={() => edit(true)}
          >
            <SlidersHorizontal size={14} /> {value === undefined ? '설정' : value + '%'}
          </button>
        )}
      </div>
      {editing && (
        <>
          <input
            aria-label={label + ' 조절'}
            aria-valuetext={valid ? percent + '%' : '직접 입력'}
            type="range"
            min="0.1"
            max="5"
            step="0.1"
            value={valid ? percent : (value ?? defaultRisk)}
            disabled={busy}
            onChange={(e) => setDraft(e.target.value)}
          />
          <div className="risk-options">
            {[0.1, 0.5, 1, 2, 3, 5].map((p) => (
              <button
                type="button"
                key={p}
                aria-pressed={percent === p}
                disabled={busy}
                onClick={() => setDraft(String(p))}
              >
                {p}%
              </button>
            ))}
          </div>
          {!valid && <span role="alert">0.1~5% 범위에서 입력해 주세요.</span>}
          <div className="risk-actions">
            <button type="button" disabled={busy} onClick={() => edit(false)}>
              취소
            </button>
            <button
              type="button"
              disabled={!valid || busy || value === percent}
              onClick={() => valid && apply(percent)}
            >
              {busy ? '저장 중…' : isDefault ? '기본값 저장' : '이번 시나리오에 적용'}
            </button>
          </div>
        </>
      )}
      {isDefault && <span>공유 차트에서 새로 만드는 단기에만 적용돼요.</span>}
    </div>
  )
}
