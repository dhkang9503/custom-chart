# Gate USDT 무기한 조회와 포지션 주문

이 서비스는 Gate 단방향 계좌의 BTC_USDT 포지션과 주문을 읽습니다. 차트에서 쓰는 수량은 BTC, 손익은 USDT, 시간은 UTC 밀리초입니다. 계좌 잔고와 순자산은 USDT 선물 계좌 전체 기준입니다. 기본값은 조회 전용입니다.

## 연결 경로

1. EC2에서 Gate의 계약 승수를 읽고 계좌·포지션·주문·체결·종료 기록을 동기화합니다. WebSocket 이벤트는 재조회를 앞당깁니다. 평소 약 5초마다, 이벤트가 몰리면 최소 2초 간격으로 다시 확인합니다.
2. EC2는 발생한 변경을 SQLite에 저장하고 Cloudflare의 `POST /api/exchange/events`로 전송합니다. 본문에는 이벤트 ID, 종류, 시각만 포함합니다. 전송 실패 시 같은 ID로 재시도합니다. 서버에는 최근 150건을 보관합니다.
3. 공유 차트가 보일 때 브라우저는 약 10초마다(주문 진행 중 약 3초마다) `POST /api/exchange/snapshot`에 기존 공유 차트의 room과 key를 JSON으로 보냅니다. Worker는 요청한 차트가 지정된 공유 차트이고 브라우저가 현재 연결된 멤버인지 확인한 뒤 고정된 EC2 경로만 요청합니다. 계좌 응답은 공유 작도나 브라우저 저장소에 저장하지 않습니다.

## 배포 전 설정

### EC2

- 전용 일반 계정에서 Python 3.12, venv, pip, curl, flock, systemd 사용자 서비스와 로그인 없이 실행되는 사용자 매니저(linger)를 준비합니다. 배포 계정의 홈 경로는 `$HOME`입니다. SSH는 기본 22번 포트를 사용합니다.
- 조회만 할 때는 Gate에 선물 읽기 권한만 허용하고 EC2의 실제 고정 출구 IP를 등록합니다. 키는 대화, 프런트 빌드, Git, 워크플로 로그에 넣지 않습니다.
- 사용자 소유의 `~/.config/chart-api.env`를 권한 0600으로 구성합니다. `CHART_ORIGIN`은 실제 Worker의 HTTPS origin입니다. AWS CLI v2를 쓰는 경우 다음처럼 시크릿 이름과 리전만 설정합니다.

```dotenv
CHART_ORIGIN=https://custom-chart.dhkang9503.workers.dev
AWS_REGION=ap-northeast-2
GATE_SECRET_ID=custom-chart/gate-readonly
```

- AWS Secrets Manager의 해당 JSON에 `GATE_API_KEY`, `GATE_API_SECRET`, `PROXY_SECRET`을 둡니다. 인스턴스 역할에는 이 시크릿에 한정된 읽기 권한을 부여합니다. 직접 파일로 주입하는 환경에서는 `GATE_SECRET_ID`를 생략하고 위 세 변수를 같은 환경 파일에 넣습니다. 배포에 사용하는 SSH 계정은 실행 파일을 바꿀 수 있으므로 운영 권한으로 보호합니다.
- EC2는 `127.0.0.1:8789`에서만 수신합니다. 같은 EC2 호스트에 Cloudflare Tunnel 커넥터를 설치합니다. 8789 포트를 외부에 열거나 공개 도메인을 만들 필요가 없습니다. `/readyz`는 로컬 배포 확인 전용입니다. 서버와 Worker의 시각 차이는 60초 이내여야 합니다.

### Cloudflare Tunnel과 Workers VPC

1. [Workers VPC](https://dash.cloudflare.com/?to=/:account/workers/vpc)의 Tunnels에서 EC2의 `cloudflared` 연결 상태를 확인합니다. 커넥터는 호스트의 루프백 주소에 접근할 수 있어야 합니다. QUIC 연결을 위해 UDP 7844 아웃바운드를 허용합니다.
2. VPC Services에서 해당 터널을 선택하고 HTTP 서비스의 대상 주소를 `127.0.0.1`, HTTP 포트를 `8789`로 설정합니다.
3. `wrangler.jsonc`의 `vpc_services`에 `CHART_API` 바인딩과 VPC Service ID를 지정합니다. 터널 토큰과 Gate 키는 저장소에 넣지 않습니다. 다른 계정에서 배포할 때는 그 계정의 서비스 ID로 교체하세요.
4. Worker의 조회와 상태 확인 요청은 이 바인딩으로만 전송합니다. 공개 주소로 재시도하지 않습니다. EC2에서 Worker로 보내는 이벤트는 기존 HTTPS `CHART_ORIGIN`을 사용합니다.

### Worker

Cloudflare Workers 런타임 시크릿으로 아래 값을 설정합니다. 빌드 변수나 VITE_ 변수는 사용하지 않습니다.

| 이름 | 값 |
| --- | --- |
| PROXY_SECRET | EC2와 동일한 랜덤 비밀값. 예를 들어 32바이트 난수를 64자리 hex로 인코딩 |
| EXCHANGE_ROOM_ID | 연결할 기존 공유 차트의 ID 한 개 |

**설정 → 비공개 작도 공유 → 공유 차트 ID**에서 확인한 값을 `EXCHANGE_ROOM_ID`에 한 번 설정합니다. 해당 차트에 연결된 최대 4개 브라우저가 계좌를 조회할 수 있습니다. 기기별 추가 등록은 필요 없습니다. 원본 키나 일회용 링크를 설정에 넣지 마세요. 거래소를 연결하기 전에도 작도와 시나리오는 계속 동작합니다.

설정 후 공유 차트를 새로고침하고 **상단 Gate**에서 최신 계좌 정보와 읽기 전용 상태를 확인합니다. EC2의 `/readyz`는 Gate 동기화 상태와 실행 중인 API의 경로가 아래 허용 범위에 있는지 함께 확인합니다. 차트에서 조회가 되지 않으면 터널 상태, 바인딩, 차트 ID와 양쪽 서명 키가 일치하는지 확인하세요.

### 포지션 주문 설정

차트에서 **Gate → 포지션 주문 설정**을 펼치면 EC2와 Worker의 서명 일치 여부, 주문 스위치와 비밀번호 설정 상태를 조회할 수 있습니다. 이 확인은 Gate에 주문을 보내지 않습니다. Gate 키의 거래 권한은 Gate API 관리 화면에서 별도로 확인하세요.

1. 기존 `GATE_API_KEY`와 `GATE_API_SECRET`에 선물 조회·거래 권한이 있으면 그대로 사용할 수 있습니다. 조회 전용 키를 유지할 경우 같은 계좌의 별도 선물 키를 EC2에 `GATE_TRADE_KEY`, `GATE_TRADE_SECRET` 두 값으로 지정합니다. EC2의 고정 출구 IP만 허용하고 출금과 이체 권한은 끕니다. 거래소 키는 Worker나 프런트에 넣지 않습니다.
2. EC2와 운영 Worker의 `TRADE_SECRET`이 일치하면 재사용합니다. 없거나 다르면 양쪽에 조회용 `PROXY_SECRET`과 다른 32바이트 난수의 hex 값을 같은 값으로 설정합니다. 미리보기 환경에는 주입하지 않습니다.
3. 실주문을 열 때만 EC2의 환경 파일 또는 위 AWS 시크릿에 `TRADING_ENABLED=1`과 새 `GATE_ORDER_PASSWORD`를 설정합니다. AWS JSON은 문자열 "1"을 사용합니다. 주문 확인용으로만 쓰는 16~128자의 무작위 비밀번호를 선택하세요. 환경 파일과 시크릿에 같은 이름이 있으면 시크릿이 우선합니다. 변경 후 `systemctl --user restart chart-api.service`를 실행합니다.
4. 조회 전용으로 되돌릴 때는 `TRADING_ENABLED`를 "0"으로 변경하고 서비스를 재시작합니다. 기존 Gate 주문은 유지됩니다. 주문 경로가 비활성화되면 앱에서 취소할 수 없으므로 필요할 때 Gate에서 관리합니다.

#### 사용과 제한

- 현재 차트에서 포지션을 작도하고 공유 저장 후 **Gate 주문**을 선택합니다. 진입 지정가, SL·TP 발동가, Binance와 Gate 가격 차이, 소수점 버림 후 주문 수량과 예상 비용을 확인합니다. 주문 진행 후 별도 비밀번호를 입력하고 최종 확인을 눌러야 전송됩니다. 작도 저장·이동·삭제만으로 거래소 주문이 바뀌지 않습니다.
- 손실 한도와 설정 수수료율을 기준으로 계산한 수량에서 기본 증거금의 소수점을 버립니다. 이 한도를 넘지 않도록 0.0001 BTC 단위로 내린 수량을 계약 수로 변환합니다. 실제 기본 증거금은 한도보다 작을 수 있고 수수료 예비분은 별도입니다. 수수료율, 슬리피지와 펀딩에 따라 실제 손익은 달라집니다.
- EC2는 Gate 단방향 BTC_USDT, 동일 계좌, 레버리지 일치, 잔고, 계약 단위, 기존 포지션·주문 유무를 확인합니다. 지정가(Post Only)와 두 발동가를 한 요청으로 보냅니다. 자동 시장가 전환이나 레버리지 변경은 하지 않습니다. 외부 앱이나 봇으로 같은 종목에 동시에 주문하면 사전 확인과 실제 계좌가 달라질 수 있습니다.
- **Gate 관리**에서 미체결 주문을 수정하면 기존 주문 취소 후 조건을 다시 확인하고 재주문합니다. 두 단계 사이에 체결되거나 새 주문이 거절될 수 있습니다. 부분체결 시 남은 진입 수량만 취소할 수 있습니다. 작도를 지워도 Gate 패널에서 이 기능으로 낸 주문의 잔량을 관리할 수 있습니다. 다시 진입할 때는 새 작도를 사용합니다.
- TP·SL 응답이 불완전하면 미체결 잔량 취소를 시도합니다. 체결 후에는 조회된 보호 주문과 보유 수량을 대조합니다. 미확인 표시가 나오면 즉시 Gate에서 직접 확인하세요. 보호 주문을 임의로 추가하거나 포지션을 시장가 종료하지 않습니다. 응답 유실 시 자동 재전송하지 않습니다. 주문 태그로 상태를 복구할 때까지 신규 주문이 제한됩니다.
- 주문 요청은 연결된 브라우저의 `POST /api/exchange/ticket`에서 시작합니다. Worker가 공유 작도와 수량을 확인하고 별도 서명으로 `POST /v1/ticket`에 전달합니다. 주문 비밀번호는 작도·일지·저장소에 기록하지 않습니다. 체결된 주문 ID와 첫 체결 시각이 일치하면 주문 당시 계획이 일지에 연결됩니다. 기존 수동 연결은 유지합니다.

### GitHub Actions

- 레포 시크릿은 `EC2_HOST`, `EC2_USER`, `EC2_SSH_KEY`, `EC2_KNOWN_HOSTS`입니다. 마지막 값은 별도로 지문을 확인한 서버 호스트 키의 OpenSSH known_hosts 한 줄입니다.
- PR은 키 없이 테스트합니다. `api/**`가 변경된 main push에서만 테스트를 통과한 뒤 해당 커밋의 api 디렉터리를 전송합니다. 기존 Cloudflare 배포 흐름은 유지합니다.
- 새 버전과 가상환경을 `~/.local/share/chart-api/releases`에 만들고, 테스트가 통과하면 current 링크를 교체합니다. 첫 동기화가 실패하면 검증된 이전 릴리스로 복구합니다. 검증된 릴리스가 없으면 서비스를 중단합니다. 과거 릴리스는 수동 정리 대상입니다.
- 배포 후 `systemctl --user status chart-api`, `curl -fsS http://127.0.0.1:8789/readyz`로 확인할 수 있습니다. 키 변경 후에는 서비스를 재시작합니다. SQLite 파일은 `~/.local/state/chart-api/`에 키별로 구분합니다. 키 교체 시 이전 DB를 자동으로 연결하지 않습니다.

## API 계약

조회 시 브라우저에서 Worker로 호출하는 경로는 `POST /api/exchange/{이름}`입니다. 동일 출처와 지정된 공유 차트의 멤버 인증이 필요합니다. Worker가 EC2에 보내는 경로는 `GET /v1/{이름}?symbol=BTCUSDT`입니다. 외부에서 임의 거래소 URL을 입력할 수 없습니다.

| 이름 | 반환 내용 |
| --- | --- |
| account | balance, equity, available, positionMargin, orderMargin |
| positions | 단방향 포지션 0~1개. 수량, 진입가, 배율, 교차/격리, 미실현 손익 |
| orders | 활성 주문과 조건부 주문. ID, 지정가, 트리거, 방향, 수량, 체결과 잔량, 전량 종료 여부 |
| fills | 최근 체결 최대 500건. 식별자는 문자열, 수수료는 거래소 원본 부호 |
| history | 종료 내역 최대 500건. 손익, 수수료, 펀딩, 진입·종료 가격 |
| health | 마지막 동기화 시각, fresh, streaming, eventsPending |
| desk | 포지션 주문용 snapshot과 Gate 시세, 배율, 주문 설정, 주문 상태. 이전 버전은 조회 전용으로 표시 |
| snapshot | account, position 또는 null, orders, fills 100건, history 20건. Worker에서 events 30건 추가 |

서명은 `X-Chart-Time`(Unix 초), `X-Chart-Nonce`(32자리 hex), `X-Chart-Signature`(HMAC-SHA256 hex)를 사용합니다. 서명 입력은 시각, nonce, HTTP 메서드, 쿼리를 포함한 경로, 원문 본문을 개행 문자로 연결한 UTF-8 바이트입니다. GET의 본문은 빈 문자열입니다. POST 이벤트는 최대 32건이고 응답의 accepted가 일치해야 전송 완료로 기록합니다. 이벤트 종류는 ORDER_CREATED, ORDER_CANCELLED, PARTIALLY_FILLED, FILLED, POSITION_UPDATED, POSITION_CLOSED입니다.

## 표시와 한계

- 상단 **Gate** 패널에서 조회합니다. 차트 표시 설정은 기기에만 저장됩니다.
- 익절·손절 분류는 활성 가격 조건부 감축 주문의 방향과 트리거 규칙을 사용합니다. 아직 활성화되지 않은 조건부 주문, 일반 감축 지정가, 특수 주문은 미확인 상태일 수 있습니다.
- 동기화 실패 또는 45초 이상 지연 시 계좌 수치 응답을 중단합니다. WebSocket을 사용할 수 없을 때도 REST 동기화는 계속합니다. 최초·장애 복구 시 최대 최근 7일을 조회하고 이후 120초를 겹쳐 읽습니다. 체결·종료 내역은 90일, 발송 대기와 중복 방지 기록은 8일 보관합니다. 조회 사이에 지나간 중간 상태는 이벤트에 없을 수 있습니다.
- 로컬 테스트는 `python -m unittest discover -s api -v`와 `npm test`로 실행합니다. 모의 REST와 WebSocket을 사용하며 실제 키는 필요 없습니다.
