import { Eye, EyeOff } from 'lucide-react'
import { clamp, price, type Coords, type Point } from './model.ts'
import { useLocalList } from './preferences.ts'
import { profiles, type Profile, type VolumeZone } from './volumeProfile.ts'

const notes = {
  screen: '화면에 보이는 봉의 추정 거래량 상위 5개 · 점선은 최대 거래량 가격(POC)',
  fourHour: `최근 14일 마감 4시간봉 · 현재가 위아래 각각 최대 3개 · 현재가 포함 구간 별도 · 최대 추정 거래량의 ${profiles.fourHour.minStrength * 100}% 이상 · 점선은 전체 POC`,
}

function volumeLabel(zone: VolumeZone) {
  if (!zone.fourHour) return zone.rank + '위'
  const { side, sideRank } = zone.fourHour
  if (side === 'inside') return '현재가 포함'
  return (side === 'above' ? '위 ' : '아래 ') + sideRank + '위'
}

export function useVolumeLayers(journal: boolean) {
  // Keep the two desks independent. Start with both layers visible in the journal.
  const hidden = useLocalList<Profile>('journal-volume-hidden')
  const shown = useLocalList<Profile>('cycle-volume-shown')
  const prefs = journal ? hidden : shown
  return {
    screen: journal !== prefs.has('screen'),
    fourHour: journal !== prefs.has('fourHour'),
    toggle: (key: Profile) => prefs.change([key], !prefs.has(key)),
  }
}

export function VolumeControls({ layers, settings = false }: {
  layers: ReturnType<typeof useVolumeLayers>
  settings?: boolean
}) {
  return (Object.keys(profiles) as Profile[]).map(key => {
    const { name, color } = profiles[key]
    const active = layers[key]
    const Icon = active ? Eye : EyeOff
    return (
      <button key={key} className={settings ? 'option' : 'volume-switch'} aria-pressed={active}
        aria-label={name} title={notes[key]} onClick={() => layers.toggle(key)}
        style={active ? { color, backgroundColor: color + '19' } : undefined}>
        <Icon />
        {settings ? <span>{name}<small>{notes[key]}</small></span> :
          key === 'screen' ? <span><span>화면 </span>매물대</span> : <span>4H<span> 매물대</span></span>}
      </button>
    )
  })
}

export function VolumeTooltip({ zones, point, co }: { zones: VolumeZone[]; point: Point; co: Coords }) {
  const { x, y } = co.xy(point)
  if (x < 0 || x > co.w || y < 0 || y > co.h) return null
  const hit = zones.filter(z => y >= co.y(z.high) && y <= Math.max(co.y(z.low), co.y(z.high) + 1))
  if (!hit.length) return null
  const width = Math.min(hit.some(z => z.fourHour) ? 236 : 208, co.w - 8)
  const left = clamp(x + width + 20 < co.w ? x + 16 : x - width - 16, 4, co.w - width - 4)
  const above = y > co.h / 2
  const offset = Math.min((above ? co.h - y : y) + 14, Math.max(0, co.h - hit.length * 70 - 8))
  return (
    <div className="volume-tip" role="tooltip"
      style={{ width, left, top: above ? co.h - offset : offset, transform: above ? 'translateY(-100%)' : undefined }}>
      {hit.map(z => (
        <div key={z.source}>
          <strong style={{ color: profiles[z.source].color }}>
            {profiles[z.source].name} · {volumeLabel(z)}
            {z.poc !== undefined && <span>POC {price(z.poc)}</span>}
          </strong>
          <div>{price(z.low)} – {price(z.high)}</div>
          <small>{z.fourHour && `전체 ${z.rank}위 · `}추정 거래량 {price(z.volume, 2)} BTC</small>
        </div>
      ))}
    </div>
  )
}
