# Black Ledger

개인용 암호화폐 통합 대시보드. Binance(현물·Funding·USDⓈ-M 선물), Bybit, Bitget, Upbit, Bithumb,
OKX Wallet(멀티체인), Ondo Perps(현물·선물), Entropy(io 선물)를 읽기 전용 API로 모아 원화 기준으로 보여줍니다.

Entropy 연결은 거래에 사용한 EVM 지갑 공개 주소만 필요합니다. Hyperliquid Info API에서 `dex: "io"`의 선물 포지션과 계정 상태를 조회합니다. 표준 계정은 io DEX의 계정 평가액을 합산합니다. 통합 계정과 포트폴리오 마진은 공유 USDC 잔고를 한 번 합산하고 Entropy 포지션의 미실현 손익을 반영합니다. 공유 담보가 다른 Hyperliquid DEX의 거래에도 쓰일 수 있으므로 계정 평가액에는 Hyperliquid 전체 USDC가 포함됩니다.

Ondo Perps 연결은 해당 EVM 지갑으로 발급한 `View` 전용 API Key ID와 API Secret, 지갑 공개 주소를 사용합니다. Ondo의 Spot `total` 잔고(예약 수량 포함)와 Perps 계정 평가액·열린 포지션을 조회합니다. API 키의 계정 주소가 입력 주소와 다르면 연결을 저장하지 않습니다. OAI 등 현물 자산의 `usdValue`가 없을 때는 Ondo 현물 티커를 사용하며, 가격도 없으면 잔고 수량을 남기고 평가액 경고를 표시합니다.

- Next.js 16 (App Router) · Vercel 서울 리전(icn1)
- DB: Turso(libSQL) — 스키마는 `db/schema.ts`, 테이블은 첫 요청 때 자동 생성(`db/bootstrap.ts`)
- 로그인: `DASHBOARD_PASSWORD` 하나로 잠금 (개인용). 7일 절대 만료/24시간 유휴 만료, 서버 측 세션 폐기, 15분당 로그인 요청 5회 제한(IP/IPv6 /64 기준).

## 환경변수 (Vercel → Settings → Environment Variables)

| 이름 | 설명 |
| --- | --- |
| `TURSO_DATABASE_URL` | Turso DB URL (`libsql://…`). Vercel Storage에서 Turso 연결 시 자동 주입 |
| `TURSO_AUTH_TOKEN` | Turso 토큰 (위와 같이 자동 주입) |
| `CREDENTIAL_ENCRYPTION_KEY` | 거래소 API 키 암호화용 32바이트 base64url. 한 번 정하면 바꾸지 말 것 (바꾸면 저장된 연결이 모두 풀림) |
| `DASHBOARD_PASSWORD` | 대시보드 로그인 비밀번호 |

`.env.example` 참고. 로컬 실행은 `.env.local`에 같은 값을 넣고 `npm run dev`.

## 인증 유지보수 (P1)

- 기존 장기 HMAC 쿠키는 더 이상 허용하지 않아 최초 1회 재로그인이 필요합니다.
- 256비트 난수 세션 토큰의 SHA-256 해시만 인증 전용 `auth_sessions`에 저장합니다. 비밀번호 변경 시 유효성 검사에서 기존 세션을 거절하고 삭제합니다. 거래소 암호화 키와는 독립적입니다.
- `auth_login_limits`에 인증 시도 횟수를 기록하며 성공/실패를 포함해 15분당 5회로 제한합니다. Vercel이 공급하는 IP를 사용하고, 신뢰 가능한 헤더가 없는 환경에서는 공통 버킷을 사용합니다. 여러 IP를 이용한 분산 공격을 완전히 막지는 못합니다.
- 인증 테이블(및 인덱스)은 최초 인증 요청에서 자동 생성되며 기존 자산 및 연결 테이블에는 변경이 없습니다. 장애 발생 시 인증은 실패하도록 처리되며 새 환경변수는 필요하지 않습니다.
- 화면 상단 로그아웃은 서버 세션을 삭제합니다. 24시간 동안 활동이 없으면 세션이 만료되며, 활동 갱신은 최대 5분 간격으로 기록합니다.

## 왜 Vercel인가

원래 OpenAI Sites(Cloudflare Workers)에 있었는데, Binance 선물 API(`fapi`, `ws-fapi`)와 Bitget이
Cloudflare 대역의 요청을 WAF에서 거절해 선물 잔고·포지션이 비어 있었습니다. 서울 리전의 Vercel
함수에서는 이 차단이 없어 별도 중계 서버 없이 그대로 조회됩니다. 코드에는 그래도 REST → WebSocket API →
지갑 총액 순의 폴백과, 필요 시 쓸 수 있는 `BINANCE_FUTURES_RELAY_URL` 중계 옵션이 남아 있습니다.

## 테스트

Bitget은 `/api/v3/account/assets`로 통합 계정 자산을 조회하고,
`/api/v3/position/current-position`의 USDT·USDC 선물을 읽습니다.
UTA 관리·거래 **읽기 권한**이 필요하며, 쓰기/출금 권한은 필요 없습니다.
공유 담보는 한 번만 합산하고 순자산은 `accountEquity`를 사용합니다.
자산별 평가액 합과 계정 평가액의 차이는 `Unified equity adjustment`로 표시합니다.
Classic 계정임을 명시하는 `25245` 응답에만 기존 v2 현물·USDT 선물 조회로 전환합니다.
포지션 조회 실패 시 동기화를 실패 처리하여 이전 스냅샷을 유지합니다.
Coin-M 선물 및 별도 펀딩 계정은 현재 Bitget 조회 범위에서 제외됩니다.
조사 근거와 배포 확인 절차는 [Bitget UTA 조사 노트](docs/bitget-unified-account.md)를 참고하세요.

```
npm test
```
Bitget 통합/Classic 계정·포지션·오류 처리, Binance 선물 폴백, 서명, 로그인 세션을 네트워크 없이 검증합니다.

## 거래소 연동 유지보수 (P2)

- Bybit UNIFIED 지갑과 USDT·USDC linear 포지션의 커서 페이지를 조회합니다. 각 카테고리 최대 10페이지이며 반복 커서, 중복 포지션, 오류 응답은 실패로 처리합니다. 실제 마진 모드는 Account Info에서 확인합니다. Inverse·옵션·별도 Funding은 제외됩니다.
- 잘못된 JSON, 누락된 잔고·포지션 목록 또는 기존 조회 범위의 축소는 정상 잔고 0과 구분합니다. Binance의 기존 REST/WebSocket/지갑 총액 폴백은 유지하되, 지갑 총액만 조회된 상태는 포지션 조회 완료로 보지 않습니다.
- 시세가 확인되지 않은 잔고의 수량을 유지하고 경고를 표시합니다. 기존에 평가된 동일 자산의 가격 누락이나 기존 조회 범위가 축소되면 마지막 정상 스냅샷을 유지합니다. 처음 발견한 미평가 자산의 USD 평가액은 0이며 총액은 불완전할 수 있습니다.
- OKX EVM 지갑은 대소문자 중복을 제거합니다. 조회 대상 지갑 중 하나의 요청이 실패하거나 응답이 누락되면 새 스냅샷을 저장하지 않습니다. 기존 미지원 체인은 경고와 함께 제외합니다.
- 연결 상태 및 스냅샷의 성공 기록은 libSQL 배치로 함께 커밋합니다. 실패한 동기화는 이전 정상 스냅샷과 마지막 성공 시각을 보존하며 대시보드에 경고를 표시합니다. 저장된 이력·암호화 키·DB 스키마는 변경하지 않습니다.
- 테스트는 모의 거래소 응답과 격리된 SQLite 데이터베이스를 사용합니다. 실제 연동 및 운영 계정의 자산 값은 소유자가 로그인 후 읽기 전용 동기화를 실행해야 확인할 수 있습니다.

참고: [Bybit 포지션](https://bybit-exchange.github.io/docs/v5/position), [Bybit 계정 정보](https://bybit-exchange.github.io/docs/v5/account/account-info), [Drizzle LibSQL batch API](https://orm.drizzle.team/docs/latest-releases/drizzle-orm-v0286).

## 운영 검증 (P3 / P4)

- P3: 계정별 최신 스냅샷과 장기 이력을 분리합니다. 1만 건까지 필요한 수치 열만 조회하고 그래프는 최대 600점으로 축약합니다. 이력 한도에 도달하면 전체 수익률은 표시하지 않습니다. 기간 수익률은 기록된 외부 흐름만 조정하는 USD 기준 추정치이고, 원화 이력은 현재 환율 기준입니다. 충분히 가까운 기준점이 없거나 기간 말 데이터가 오래되면 표시하지 않습니다.
- P4: 공개 `/api/health`는 서버의 응답 가능 여부(liveness)만 확인합니다. DB, 거래소, 계정 잔고의 정상 여부를 보장하지 않습니다.
- 읽기 전용 스모크 체크: `node scripts/healthcheck.mjs https://<deployment-domain>/`. 로그에는 경로, HTTP 상태, 소요 시간, 성공 여부만 기록합니다. 로그인·동기화·운영 데이터 변경은 수행하지 않습니다.
- GitHub Actions의 Black Ledger verification은 PR 및 main push에 설치·테스트·타입 검사·빌드를 수행합니다. 운영 비밀값을 넣지 않습니다. 배포 전에 로컬 검증과 PR/Vercel Preview 결과를 확인하세요.
- Vercel 런타임 로그에서 `component=blackledger` 이벤트를 확인합니다. 기록하는 것은 고정된 이벤트 이름, 상태 코드, 소요 시간뿐이며 API 키·계정 ID·잔고·요청 본문·DB 오류 원문은 기록하지 않습니다. `portfolio_read_failed`, `provider_sync_failed`, `auth_validation_unavailable`, `fx_fallback` 등 실패 이벤트를 우선 점검합니다. 경고/오류가 없다고 실제 거래소 조회를 성공한 것은 아닙니다.
- 환율 조회 실패 시 원화 금액이 임시 환율임을 경고하며 평균단가 새 저장을 중단합니다. 이전 기록은 변경하지 않습니다.
- 인증된 실제 계정의 읽기 전용 동기화, DB 접근 및 거래소 API 권한은 소유자가 로그인해 별도로 확인합니다. 문제가 있으면 직전 READY 배포로 롤백하는 것을 검토하고, 운영 DB 데이터와 비밀값은 별도 권한 없이 수정하거나 삭제하지 않습니다.
