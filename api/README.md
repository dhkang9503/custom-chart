# Gate USDT 무기한 조회 서비스

이 서비스는 Gate 단방향 계좌의 BTC_USDT 포지션과 주문을 읽습니다. 차트에서 쓰는 수량은 BTC, 손익은 USDT, 시간은 UTC 밀리초입니다. 계좌 잔고와 순자산은 USDT 선물 계좌 전체 기준입니다. Gate에는 GET 요청과 WebSocket 구독만 보냅니다. 사용자가 등록한 계획이나 거래소 주문을 수정하지 않습니다.

## 연결 경로

1. EC2에서 Gate의 계약 승수를 읽고 계좌·포지션·주문·체결·종료 기록을 동기화합니다. WebSocket 이벤트는 재조회를 앞당깁니다. 평소 약 15초마다, 이벤트가 몰리면 최소 2초 간격으로 다시 확인합니다.
2. EC2는 발생한 변경을 SQLite에 저장하고 Cloudflare의 `POST /api/exchange/events`로 전송합니다. 본문에는 이벤트 ID, 종류, 시각만 포함합니다. 전송 실패 시 같은 ID로 재시도합니다. 서버에는 최근 150건을 보관합니다.
3. 공유 차트가 보일 때 브라우저는 약 10초마다 `POST /api/exchange/snapshot`에 기존 공유 차트의 room과 key를 JSON으로 보냅니다. Worker는 지정된 방과 기기, 유효한 방 멤버인지 확인하고 고정된 EC2 경로만 요청합니다. 계좌 응답은 공유 작도나 브라우저 저장소에 저장하지 않습니다.

## 배포 전 설정

### EC2

- 전용 일반 계정에서 Python 3.12, venv, pip, curl, flock, systemd 사용자 서비스와 로그인 없이 실행되는 사용자 매니저(linger)를 준비합니다. 배포 계정의 홈 경로는 `$HOME`입니다. SSH는 기본 22번 포트를 사용합니다.
- Gate에는 선물 읽기 권한만 허용하고 EC2의 실제 고정 출구 IP를 등록합니다. 키는 대화, 프런트 빌드, Git, 워크플로 로그에 넣지 않습니다.
- 사용자 소유의 `~/.config/chart-api.env`를 권한 0600으로 구성합니다. `CHART_ORIGIN`은 실제 Worker의 HTTPS origin입니다. AWS CLI v2를 쓰는 경우 다음처럼 시크릿 이름과 리전만 설정합니다.

```dotenv
CHART_ORIGIN=https://custom-chart.dhkang9503.workers.dev
AWS_REGION=ap-northeast-2
GATE_SECRET_ID=custom-chart/gate-readonly
```

- AWS Secrets Manager의 해당 JSON에 `GATE_API_KEY`, `GATE_API_SECRET`, `PROXY_SECRET`을 둡니다. 인스턴스 역할에는 이 시크릿에 한정된 읽기 권한을 부여합니다. 직접 파일로 주입하는 환경에서는 `GATE_SECRET_ID`를 생략하고 위 세 변수를 같은 환경 파일에 넣습니다. 배포에 사용하는 SSH 계정은 실행 파일을 바꿀 수 있으므로 운영 권한으로 보호합니다.
- EC2는 `127.0.0.1:8789`에서만 수신합니다. HTTPS 리버스 프록시 또는 Cloudflare Tunnel로 `/v1/*`만 전달합니다. 요청 경로, 쿼리, 서명 헤더를 보존하고 캐싱을 끕니다. `/readyz`는 로컬 배포 확인 전용입니다. 서버와 Worker의 시각 차이는 60초 이내여야 합니다.

### Worker

Cloudflare Workers 런타임 시크릿으로 아래 값을 설정합니다. 빌드 변수나 VITE_ 변수는 사용하지 않습니다.

| 이름 | 값 |
| --- | --- |
| EXCHANGE_API_ORIGIN | EC2로 연결하는 HTTPS origin. 경로와 쿼리 제외 |
| PROXY_SECRET | EC2와 동일한 랜덤 비밀값. 예를 들어 32바이트 난수를 64자리 hex로 인코딩 |
| EXCHANGE_ROOM_ID | 연결할 기존 공유 차트의 ID 한 개 |
| EXCHANGE_DEVICE_IDS | 허용할 기기 ID들을 쉼표로 구분. 각 ID는 기기 키의 SHA-256 해시 |

차트의 **설정 → 비공개 작도 공유 → 거래소 조회 기기 등록 정보**에서 방 ID와 현재 기기 ID를 얻습니다. 원본 키나 일회용 링크를 등록하지 않습니다. 멤버라도 목록에 없으면 계좌 조회가 거부됩니다. 연결 해제 시 기기 허용 목록에서도 제거하세요. 설정이 빠져도 작도와 시나리오 기능은 계속 동작합니다.

### GitHub Actions

- 레포 시크릿은 `EC2_HOST`, `EC2_USER`, `EC2_SSH_KEY`, `EC2_KNOWN_HOSTS`입니다. 마지막 값은 별도로 지문을 확인한 서버 호스트 키의 OpenSSH known_hosts 한 줄입니다.
- PR은 키 없이 테스트합니다. `api/**`가 변경된 main push에서만 테스트를 통과한 뒤 해당 커밋의 api 디렉터리를 전송합니다. 기존 Cloudflare 배포 흐름은 유지합니다.
- 새 버전과 가상환경을 `~/.local/share/chart-api/releases`에 만들고, 테스트가 통과하면 current 링크를 교체합니다. 첫 동기화가 실패하면 이전 링크와 서비스 파일을 복구합니다. 첫 설치 실패 시 서비스를 중단합니다. 과거 릴리스는 수동 정리 대상입니다.
- 배포 후 `systemctl --user status chart-api`, `curl -fsS http://127.0.0.1:8789/readyz`로 확인할 수 있습니다. 키 변경 후에는 서비스를 재시작합니다. SQLite 파일은 `~/.local/state/chart-api/`에 키별로 구분합니다. 키 교체 시 이전 DB를 자동으로 연결하지 않습니다.

## API 계약

브라우저에서 Worker로 호출하는 경로는 `POST /api/exchange/{이름}`입니다. 동일 출처와 등록된 멤버 인증이 필요합니다. Worker가 EC2에 보내는 경로는 `GET /v1/{이름}?symbol=BTCUSDT`입니다. 임의의 거래소 URL이나 주문 생성·수정·취소 기능은 제공하지 않습니다.

| 이름 | 반환 내용 |
| --- | --- |
| account | balance, equity, available, positionMargin, orderMargin |
| positions | 단방향 포지션 0~1개. 수량, 진입가, 배율, 교차/격리, 미실현 손익 |
| orders | 활성 주문과 조건부 주문. ID, 지정가, 트리거, 방향, 수량, 체결과 잔량, 전량 종료 여부 |
| fills | 최근 체결 최대 500건. 식별자는 문자열, 수수료는 거래소 원본 부호 |
| history | 종료 내역 최대 500건. 손익, 수수료, 펀딩, 진입·종료 가격 |
| health | 마지막 동기화 시각, fresh, streaming, eventsPending |
| snapshot | account, position 또는 null, orders, fills 100건, history 20건. Worker에서 events 30건 추가 |

서명은 `X-Chart-Time`(Unix 초), `X-Chart-Nonce`(32자리 hex), `X-Chart-Signature`(HMAC-SHA256 hex)를 사용합니다. 서명 입력은 시각, nonce, HTTP 메서드, 쿼리를 포함한 경로, 원문 본문을 개행 문자로 연결한 UTF-8 바이트입니다. GET의 본문은 빈 문자열입니다. POST 이벤트는 최대 32건이고 응답의 accepted가 일치해야 전송 완료로 기록합니다. 이벤트 종류는 ORDER_CREATED, ORDER_CANCELLED, PARTIALLY_FILLED, FILLED, POSITION_UPDATED, POSITION_CLOSED입니다.

## 표시와 한계

- **시나리오 → Gate**에서 순자산, 실제 평단, 활성 주문, 종료 기록을 확인합니다. **차트에 평단·체결 표시**는 현재 차트에만 적용됩니다. 캔들은 Binance, 거래 정보는 Gate 기준입니다.
- 단기 비교는 같은 방향의 보유분 전체와 해당 구간에 남은 동일 방향 지정가 수량만 합산합니다. 다른 전략의 주문이 섞일 수 있어 시나리오 귀속이나 종료 사유를 자동 확정하지 않습니다. 계획상 손절가 기준 가격 차이로 계산하며 수수료, 펀딩비, 슬리피지는 제외합니다.
- 익절·손절 분류는 활성 가격 조건부 감축 주문의 방향과 트리거 규칙을 사용합니다. 아직 활성화되지 않은 조건부 주문, 일반 감축 지정가, 특수 주문은 미확인 상태일 수 있습니다.
- 동기화 실패 또는 45초 이상 지연 시 계좌 수치 응답을 중단합니다. WebSocket을 사용할 수 없을 때도 REST 동기화는 계속합니다. 최초·장애 복구 시 최대 최근 7일을 조회하고 이후 120초를 겹쳐 읽습니다. 체결·종료 내역은 90일, 발송 대기와 중복 방지 기록은 8일 보관합니다. 조회 사이에 지나간 중간 상태는 이벤트에 없을 수 있습니다.
- 로컬 테스트는 `python -m unittest discover -s api -v`와 `npm test`로 실행합니다. 모의 REST와 WebSocket을 사용하며 실제 키는 필요 없습니다.
