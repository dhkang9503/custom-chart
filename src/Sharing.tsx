import { ROOM_CAPACITY } from './roomLimits.ts'
import { useEffect, useRef, useState } from 'react'
import { Users, Copy, Crosshair, ArrowLeft, Link2, Plus, Unlink2, Upload } from 'lucide-react'
import { connect, getMember, issueInvite, requestRoom, switchChart } from './room.ts'
import { personalDrawings, shared } from './workspace.ts'

export default function Sharing({
  incoming,
  count,
  status,
  focus,
  add,
  hasItems,
}: {
  incoming?: string
  count: number
  status: string
  focus: () => void
  add: () => void
  hasItems: boolean
}) {
  const member = getMember()
  const [link, setLink] = useState(incoming ?? '')
  const [generated, show] = useState('')
  const linkInput = useRef<HTMLInputElement>(null)
  const [inviteMessage, setInviteMessage] = useState('')
  const [busy, wait] = useState(false)
  const [message, note] = useState('')
  const [joining, join] = useState(incoming !== undefined)
  const [confirm, ask] = useState<'unlink' | 'import'>()
  useEffect(() => {
    show('')
    note('')
    setInviteMessage('')
    ask(undefined)
  }, [count])
  const pending = status === '공유 저장 대기'
  async function run(task: () => Promise<void>) {
    if (busy) return
    wait(true)
    note('')
    try {
      await task()
    } catch (e) {
      note(
        e instanceof Error && e.name === 'Error'
          ? e.message
          : '연결하지 못했어요. 네트워크와 기기 저장 권한을 확인해 주세요.',
      )
    } finally {
      wait(false)
    }
  }
  async function invite() {
    if (!member) return setInviteMessage('연결된 브라우저에서 다시 열어 주세요.')
    show('')
    setInviteMessage('연결 링크를 만들고 있어요.')
    try {
      show(await issueInvite(member))
      setInviteMessage('')
    } catch (e) {
      setInviteMessage(e instanceof Error ? e.message : '연결 링크를 만들지 못했어요.')
    }
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(generated)
      setInviteMessage('링크를 복사했어요. 연결할 기기에서 열어 주세요.')
    } catch {
      const input = linkInput.current
      input?.focus()
      input?.select()
      if (input) input.setSelectionRange(0, input.value.length)
      setInviteMessage('자동 복사가 차단됐어요. 선택된 링크를 길게 눌러 복사해 주세요.')
    }
  }
  return (
    <div className="sharing">
      {joining ? (
        <>
          <p>공유 차트에서는 최대 {ROOM_CAPACITY}개 브라우저가 작도와 시나리오를 함께 수정해요. 기존 개인 차트는 그대로 보관돼요.</p>
          <p>Gate를 연동한 차트에서는 연결된 모든 브라우저가 같은 조회·주문 권한을 가져요.</p>
          {member && <p className="caution">다른 공유 차트에 연결하면 현재 공유 차트에서 나가요.</p>}
          {!incoming && (
            <input
              aria-label="연결 링크 입력"
              type="text"
              autoComplete="off"
              placeholder="받은 연결 링크 붙여넣기"
              value={link}
              onChange={(e) => setLink(e.target.value)}
            />
          )}
          <button
            className="primary"
            disabled={busy || !link || pending}
            onClick={() => run(() => connect(link))}
          >
            <Link2 />
            연결해서 열기
          </button>
          <button className="option" onClick={() => join(false)}>
            <ArrowLeft />
            돌아가기
          </button>
        </>
      ) : (
        <>
          <div className="sharing-summary">
            <Users />
            <span>
              {shared ? '공유 차트' : '개인 차트'}
              <small>
                {shared ? status + ' · ' + count + '/' + ROOM_CAPACITY + ' 연결' : '개인 작도는 자동으로 공유되지 않아요.'}
              </small>
            </span>
          </div>
          {shared ? (
            <>
              <button className="option" disabled={!hasItems} onClick={focus}>
                <Crosshair />
                최근 작도 위치로 이동
              </button>
              <button className="option" disabled={pending} onClick={() => switchChart(false)}>
                <ArrowLeft />
                개인 차트로 돌아가기
              </button>
              {count < ROOM_CAPACITY ? (
                <>
                  <p>연결 링크는 24시간 동안 한 번 쓸 수 있어요. 새로 만들면 이전 링크는 만료돼요.</p>
                  <p className="caution">
                    Gate를 연동하면 연결된 모든 브라우저에서 계좌를 볼 수 있고, 실주문을 켜면 주문도 가능해요. 본인 기기에서만 링크를 여세요.
                  </p>
                  <button className="primary" disabled={busy} onClick={() => run(invite)}>
                    <Link2 />
                    {generated ? '연결 링크 다시 만들기' : '연결 링크 만들기'}
                  </button>
                  {generated && (
                    <>
                      <input
                        ref={linkInput}
                        aria-label="일회용 연결 링크"
                        value={generated}
                        readOnly
                        onFocus={(e) => e.currentTarget.select()}
                      />
                      <button className="option" onClick={copy}>
                        <Copy />
                        연결 링크 복사
                      </button>
                    </>
                  )}
                  {inviteMessage && <p className="caution" role="status">{inviteMessage}</p>}
                  <button
                    className="option"
                    disabled={busy}
                    onClick={() => run(async () => {
                      await requestRoom(member!, 'expireInvite')
                      show('')
                      setInviteMessage('')
                      note('기존 연결은 유지하고 초대 링크만 만료시켰어요.')
                    })}
                  >
                    <Unlink2 />
                    연결 링크 만료시키기
                  </button>
                </>
              ) : (
                <p>최대 {ROOM_CAPACITY}개 브라우저가 모두 연결됐어요.</p>
              )}
              {confirm === 'import' ? (
                <>
                  <p>
                    개인 작도 {personalDrawings().length}개를 공유 차트에 복사할까요? 상대방도 수정하고
                    지울 수 있어요. 원본은 개인 차트에 남아요.
                  </p>
                  <button className="primary" onClick={add}>
                    작도 복사하기
                  </button>
                </>
              ) : (
                <button
                  className="option"
                  disabled={!personalDrawings().length}
                  onClick={() => ask('import')}
                >
                  <Upload />
                  개인 작도 가져오기
                </button>
              )}
              {confirm === 'unlink' ? (
                <>
                  <p>
                    이 브라우저를 제외한 {count - 1}대의 연결과 초대 링크를 모두 해제할까요?
                    이미 받아 간 작도와 시나리오는 다른 기기에 남을 수 있어요.
                  </p>
                  <button
                    className="option red"
                    disabled={busy}
                    onClick={() =>
                      run(async () => {
                        const { conflict } = await requestRoom(member!, 'unlink', { expectedCount: count })
                        if (conflict) throw Error('연결 대수가 바뀌었어요. 다시 확인해 주세요.')
                        show('')
                        ask(undefined)
                        note('접속과 연결 링크를 해제했어요.')
                      })
                    }
                  >
                    연결 해제 확인
                  </button>
                </>
              ) : (
                count > 1 && <button className="option" onClick={() => ask('unlink')}>
                  <Unlink2 />
                  다른 기기 {count - 1}대 연결 해제
                </button>
              )}
              {confirm && (
                <button className="option" onClick={() => ask(undefined)}>
                  취소
                </button>
              )}
              {member && (
                <details>
                  <summary>공유 차트 ID</summary>
                  <p>Gate 연동 시 Cloudflare의 EXCHANGE_ROOM_ID에 이 값을 한 번만 설정하세요.</p>
                  <input
                    aria-label="공유 차트 ID"
                    readOnly
                    value={member.room}
                    onFocus={(e) => e.currentTarget.select()}
                  />
                </details>
              )}
              {status === '연결 권한 없음' && (
                <button className="option" onClick={() => join(true)}>
                  새 연결 링크로 참여
                </button>
              )}
            </>
          ) : (
            <>
              {member ? (
                <button className="primary" onClick={() => switchChart(true)}>
                  <Users />
                  공유 차트로 이동
                </button>
              ) : (
                <button className="primary" disabled={busy} onClick={() => run(() => connect())}>
                  <Plus />새 공유 차트 만들기
                </button>
              )}
              <button className="option" onClick={() => join(true)}>
                <Link2 />
                연결 링크로 참여
              </button>
            </>
          )}
          <p>
            작도와 시나리오를 공유해요. 시나리오에 담은 기준점도 함께 저장돼요. 화면 배율과 시간봉은 각자
            유지돼요.
          </p>
        </>
      )}
      {((busy && !inviteMessage) || message) && (
        <p className="caution" role="status">
          {busy ? '연결 중…' : message}
        </p>
      )}
    </div>
  )
}
