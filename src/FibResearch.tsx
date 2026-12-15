import { useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { date, HOUR, price, START, type Drawing } from './model.ts'
import { findWave, summary, manualOverlap, levels, ordered, threshold, type Archive, type Band } from './fibHistory.ts'
let archive: Archive | undefined
type Props = { d: Drawing; drawings: Drawing[]; close: () => void; show: (band?:Band) => void; current?:Band }
const pct = (v:number) => (v*100).toFixed(1)+'%'
export function FibResearch({d,drawings,close,show,current}: Props) {
  const ref=useRef<HTMLDialogElement>(null)
  const [loaded,set]=useState(archive)
  const [failed,setFailed]=useState(false)
  const [a,b]=ordered(d)
  const reversed=(d.points[0]!==a) !== Boolean(d.flip)
  const [index,pick]=useState(current?.index ?? (reversed ? 1 : a.p>b.p ? 0 : 3))
  useEffect(()=>{
    const el=ref.current!
    el.showModal()
    const c=new AbortController()
    if (!archive) fetch('/fib-v2.json',{signal:c.signal}).then(async r=>{
      if (!r.ok) throw Error('No data')
      const data=await r.json()
      findWave(data,d)
      if (!c.signal.aborted) {archive=data;set(data)}
    }).catch(()=>{if(!c.signal.aborted)setFailed(true)})
    return ()=>{ c.abort();el.close() }
  },[d])
  let wave
  try { if (loaded) wave=findWave(loaded,d) } catch { wave=undefined }
  const z=wave && summary(d,wave,index)
  const h=z?.level?.hit, t=z?.level?.turn
  const nested=manualOverlap(d,drawings)
  const falling=ordered(d)[0].p>ordered(d)[1].p
  const early=wave && z && wave.early>=z.r-.06
  return <dialog ref={ref} className="sheet research" aria-label="피보나치 과거 통계"
    onCancel={close} onClick={e=>{if(e.target===ref.current)close()}}>
    <div>
      <div className="sheetHead"><h2>되돌림 연구</h2><button aria-label="연구 닫기" onClick={close}><X/></button></div>
      <p>BTCUSDT.P · 4시간봉 기준 · {loaded ? date(loaded.until-HOUR)+' UTC' : '과거 표본'}</p>
      {nested.length>0 && <p className="note">직접 작도한 큰 파동 0.236이 작은 파동 {nested.map(v=>v.toFixed(3)).join(' · ')}에 위치합니다. 중첩의 추가 효과는 확인되지 않았습니다.</p>}
      {failed ? <p>연구 자료를 읽지 못했습니다. 창을 닫았다가 다시 열어주세요.</p>
       : !loaded ? <p role="status">연구 자료를 읽는 중입니다.</p>
       : !wave || !z ? <p>일치하는 자동 파동이 없습니다. 두 끝점이 같은 4시간봉의 실제 고가·저가와 맞아야 합니다. 복사한 점선과 표본 밖 작도에는 수치를 표시하지 않습니다.</p>
       : <>
        <div className="ratios">{levels.map((r,i)=><button key={r} aria-pressed={index===i} onClick={()=>pick(i)}>{r}</button>)}</div>
        <div className="big">{price(z.value(z.r))} <span>USDT · {falling?'저항':'지지'} {z.r.toFixed(3)}</span></div>
        {!z.level || !h || !t ? <p>반전된 이 비율은 연구에서 측정하지 않았습니다.</p> : <>
          <p>{date(START+wave.at*HOUR)} 이전에 끝난 비슷한 규모의 파동 {wave.pool}건</p>
          {early && <p className="note">확인 두 봉에서 비교 범위에 이미 진입했습니다. 아래는 과거 분포입니다.</p>}
          <div className="dataRow"><strong>선 접촉 후 반응</strong><span>{h.n}건</span></div>
          {h.n>=threshold ? <>
            <div className="stack"><i style={{width:pct(h.wins!/h.n)}}/><i style={{width:pct(h.broken!/h.n)}}/></div>
            <p>반전 {pct(h.wins!/h.n)}　돌파 {pct(h.broken!/h.n)}　만료 {pct((h.n-h.wins!-h.broken!)/h.n)}</p>
          </> : <p>접촉 표본이 {threshold}건 미만이라 비율을 숨겼습니다.</p>}
          <div className="dataRow"><strong>첫 반전 위치</strong><span>{t.n}건</span></div>
          {z.band ? <>
            <p>과거 중앙 80%를 이 파동 가격으로 환산</p>
            <div className="bandPrice">{price(z.band.bottom)} ~ {price(z.band.top)}</div>
            <p>중앙값 {t.q50!.toFixed(3)} · {price(z.value(t.q50!))} USDT</p>
            <p>반전 확인 후 24시간 평균 {falling?'하락':'상승'}률 {(100*t.post!).toFixed(2)}%</p>
            <button className="applyBand" onClick={()=>{show(z.band);close()}}>이 작도에 과거 분포 보기</button>
          </> : <p>반전 표본이 {threshold}건 미만이라 구간을 숨겼습니다.</p>}
          {current && <button onClick={()=>{show();close()}}>분포 숨기기</button>}
          <details><summary>계산 기준</summary><p>같은 방향에서 길이 ¼~4배, 변동률·상대 ATR ⅓~3배인 사례를 종점별로 한 번씩 셉니다. 선에 닿은 뒤 4시간봉 ATR과 원 파동 5% 중 큰 폭만큼 먼저 밀리면 반전, 더 진행하면 돌파입니다. 첫 반전 위치는 선보다 0.10 앞에서부터 별도로 측정합니다. 유사도 결합은 평균보다 부정확해 적용하지 않았습니다.</p></details>
        </>}
      </>}
      <p className="footnote">과거 관찰값입니다. 가격 예측이나 매매 신호로 검증되지 않았습니다.</p>
    </div>
  </dialog>
}
