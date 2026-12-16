import { useState } from 'react'
import { Users, Copy, Crosshair, ArrowLeft, Link2, Plus, Unlink2, Upload } from 'lucide-react'
import { connect, getMember, randomId, requestRoom, switchChart } from './room.ts'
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
  const [busy, wait] = useState(false)
  const [message, note] = useState('')
  const [joining, join] = useState(incoming !== undefined)
  const [confirm, ask] = useState<'unlink' | 'import'>()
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
    const ticket = randomId()
    await requestRoom(member!, 'invite', { ticket })
    show(location.origin + '/#join=' + member!.room + '.' + ticket)
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(generated)
      note('복사했어요. 상대 기기에서 열어 주세요.')
    } catch {
      note('링크를 길게 눌러 복사해 주세요.')
    }
  }
  return (
    <div className="sharing">
      {joining ? (
        <>
          <p>공유 차트에서는 두 브라우저가 작도와 시나리오를 함께 수정해요. 기존 개인 차트는 그대로 보관돼요.</p>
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
                {shared ? status + ' · ' + count + '/2 연결' : '개인 작도는 자동으로 공유되지 않아요.'}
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
              {count === 1 && (
                <>
                  <p>
                    연결 링크는 24시간 동안 한 번만 쓸 수 있어요. 새로 발급하면 이전 링크는 만료돼요.
                  </p>
                  <button className="primary" disabled={busy} onClick={() => run(invite)}>
                    <Link2 />
                    {generated ? '연결 링크 다시 만들기' : '연결 링크 만들기'}
                  </button>
                  {generated && (
                    <>
                      <input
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
                </>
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
                    상대 기기의 접속과 초대 링크를 해제할까요? 이미 받아 간 작도는 상대 기기에 남을 수
                    있어요.
                  </p>
                  <button
                    className="option red"
                    disabled={busy}
                    onClick={() =>
                      run(async () => {
                        await requestRoom(member!, 'unlink')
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
                <button className="option" onClick={() => ask('unlink')}>
                  <Unlink2 />
                  {count === 2 ? '상대 기기 연결 해제' : '연결 링크 만료시키기'}
                </button>
              )}
              {confirm && (
                <button className="option" onClick={() => ask(undefined)}>
                  취소
                </button>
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
      {(busy || message) && (
        <p className="caution" role="status">
          {busy ? '연결 중…' : message}
        </p>
      )}
    </div>
  )
}
