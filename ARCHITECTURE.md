# BDDevCrew 아키텍처

last_read_kst: 2026-12-03T22:56:16+09:00
last_updated_kst: 2026-12-03T22:56:16+09:00

BDDevCrew는 로컬·원격 에이전트 작업용 Windows 앱이다. 원본 프로젝트는 `org/`에 보존한다. React/Vite 화면은 Electron에서 실행한다. `electron/main.ts`는 호스트 전환, `Daemon/`은 RPC·원격 데몬·포터블 빌드를 담당한다.

## Git 저장소

- `C:\Magi-System\BDDevCrew` 자체가 독립 Git 루트다. 상위 `C:\Magi-System` 저장소와 `org/`의 원본 저장소는 별도로 보존한다.
- `origin`은 `https://github.com/badung2/BDDevCrew.git`이며 기존 `main` 이력을 유지한다. 이 원격은 공개 릴리스 저장소이므로 소스 공개를 릴리스 업로드 승인과 동일하게 취급하지 않는다.
- 로컬 프로필, 인증자료, `node_modules/`, 루트 빌드·릴리스·미리보기 산출물, `org/`는 추적하지 않는다. Graphify는 제거했으며 자동 색인·조회에 의존하지 않는다.

## 실행과 인증

- 루트 `start_serv.bat`는 `release\portable-current\BDDevCrew.exe --serv`를 실행한다. 소스 빌드는 하지 않고 포터블 런처가 GitHub 서명 패치를 확인한다. 사용자가 직접 실행한다. 기존 `release\win-x64`는 보존한다. 같은 Windows 사용자 프로필에 기존 독립 데몬이 있으면 `Daemon/stop-serv.ps1`이 프로세스 소유자·실행 인자를 검증한 뒤 종료를 기다린다. 포터블은 기존 종료 제어 파일을 사용한다. UI 소유 자식이나 다른 프로세스는 종료하지 않으며, 종료 실패 시 중복 기동하지 않는다.
- 로컬 UI는 같은 Windows 계정으로 실행 중인 독립 데몬에 루프백으로 접속한다. 없으면 전용 IPC 자식 데몬을 띄우며, UI 종료 시 자신이 띄운 자식만 종료한다. 운영 터널 원본은 홈서버 `127.0.0.1:17263`이다. 원본 포트를 인터넷에 직접 열지 않는다.
- `electron/connectionSettings.ts`와 `Daemon/client.ts`는 외부 연결의 실제 WebSocket 페어링과 상태 확인에 성공할 때만 목록을 저장한다. 실패하면 기존 목록과 현재 작업 연결을 유지한다. 등록만으로 활성 호스트가 바뀌지는 않는다.
- 공개 주소 `wss://bddc.badung.net/bddevcrew`는 Cloudflare Tunnel을 유지하되 해당 호스트의 Cloudflare Access는 사용하지 않는다. TLS와 데몬 페어링 코드가 연결을 보호한다. 코드는 Windows 보호 저장소에 보관하며 로그나 릴리스에는 넣지 않는다.

## 호스트별 작업공간

- 원격 프로젝트의 목록, 순서, 등록, 이름 변경, 삭제는 활성 데몬에 저장한다. 프로젝트에 채팅이 없어도 표시한다. 프로젝트 등록을 삭제해도 실제 디렉터리는 삭제하지 않는다. 폴더 선택과 신규 채팅 작업 폴더는 서버에서 탐색한다. 폴더 경로와 프로젝트 ID는 데몬에서 다시 검증한다.
- UI는 저장한 호스트 ID와 데몬의 프로젝트 ID로 작업 항목을 구분한다. 호스트를 바꾸면 RPC와 응답의 대상도 검사한다. 테마, 창 크기, 단축키, 알림 등 화면 취향은 클라이언트에 남긴다.
- 원격 첨부는 서버의 프로젝트 검색·미리보기와 클라이언트에서 업로드하는 파일을 구분한다. 업로드는 파일당 최대 20 MiB, 채팅당 12개, 청크당 192 KiB다. 연결을 잃은 미완료 업로드는 폐기하고 완료 파일에는 보관 기한과 총 용량 상한을 적용한다.
- Git 비교, 텍스트 아티팩트 미리보기와 변경 감시는 데몬에서 수행한다. 등록 프로젝트 밖으로 나가는 경로는 거부한다. 감시 이벤트는 구독한 연결에만 전달하고 끊기면 정리한다. 원격 파일을 클라이언트 로컬 파일 경로로 열지 않는다.
- 원격 하네스 활성화와 설정은 데몬 소유다. Claude/Codex는 서버에 등록된 프로필만 선택할 수 있다. Antigravity의 계정은 조회만 지원한다. Claude가 9Router를 사용하면 서버가 기존 대시보드의 쿼터 표를 Windows 통합 인증으로 읽거나, 운영자가 지정한 서버 로컬 스냅샷을 읽는다. 홈서버 BAT는 기존 대시보드의 로컬 연결 파일을 지정한다. 쿼터 조회는 해당 표의 정해진 행만 읽으며 연결 정보는 프로세스 밖으로 내보내지 않는다. 모델 출처와 캐시·조회 실패는 구분해 표시한다. 인증정보는 클라이언트에 동기화하지 않는다.
- 독립 데몬은 채팅·패널 작업공간과 열린 PTY 상태를 관리한다. UI는 버전을 확인해 변경을 보내고, 재접속 시 기존 PTY에 다시 붙는다. 재전송 범위를 벗어난 채팅은 서버 기록을 다시 조회한다. 연결이 끊긴 동안의 터미널 키 입력은 재전송하지 않는다. 데몬 종료 후 이전 PTY 프로세스까지 살아나는 것은 아니다.
- 셸 목록, 실행 중인 PTY, 리스닝 포트를 서버에서 조회한다. 원격 localhost 미리보기는 지정한 포트의 정적 HTML·텍스트만 허용한다. 개발 서버의 네트워크 전체를 포워딩하지 않으며 인증 페이지, 리다이렉트, 외부 리소스, JavaScript 실행은 지원하지 않는다.
- 서버 관리에서 데몬 버전·업데이트 상태와 서버 자산 목록을 조회한다. 서버 자산과 로컬 플러그인 스튜디오는 별개다. 변경은 서버에 이미 설치된 Antigravity 전역 플러그인의 활성화·비활성화만 지원한다.
- Windows 원격 검수는 운영 인스턴스와 분리한 임시 프로필·포트에서 실시한다. `Daemon/remote-workspace-windows-smoke.cjs`는 실제 Windows 셸, 재접속, 포트와 미리보기를 검사한다. 프로젝트·첨부·Git·관리·하네스 스모크도 운영 프로필을 사용하지 않는다.

## 프로젝트 탐색과 세션 목록

- 프로젝트·하네스 프로필을 처음 색인할 때 선택한 데몬의 등록 경로와 일치하는 Claude Code·Codex·Antigravity CLI 세션을 읽기 전용으로 찾는다. 전체 최근 목록을 먼저 자르지 않고 경로로 묶은 뒤 프로젝트별 한도를 적용한다. Windows 경로 별칭은 데몬에서 정규화한다. 이후 데몬의 projects.json.sessions.sqlite에서 목록을 조회한다. 첫 턴에 원본 세션 ID가 발급되면 목록 정보와 확인된 원본 로그 경로를 저장한다. 대화 본문은 열 때 원본에서 읽는다. 불완전한 최초 스캔은 재시도한다.
- 기존 숨김과 목록 제외는 다시 검색해도 유지한다. 숨김은 되돌릴 수 있고, 목록 삭제는 확인한 뒤 크루 목록에서만 제외한다. 하네스 원본은 수정하지 않는다. 읽는 중 일시적인 하네스 오류가 나면 같은 하네스 프로필의 직전 목록만 사용한다. 구버전 데몬은 새 목록 기능 미지원이 확인된 경우에만 이전 방식으로 조회한다.
- Antigravity CLI 요약 DB도 직접 읽으며 기본 CLI 프로젝트라도 원본 작업 경로로 분류한다. 대화에는 같은 UUID의 JSONL 기록을 우선 사용하고, 기록이 없거나 뒤처진 구간은 원본 SQLite를 읽기 전용으로 참조한다. 원래 ID로 이어쓰기에 실패하거나 다른 ID가 돌아오면 새 세션을 만들지 않는다.
- Claude Code는 JSONL 첫 32 KiB를 넘어 첨부 기록 뒤에 있는 첫 사용자 메시지까지 찾아 제목을 읽는다. Codex는 네이티브 스레드 목록과 작업 경로를 사용한다.
- 실제 사용자 요청 시각으로 정렬하고, 원본에 없으면 변경 시각을 사용한다. 행에는 CLI 아이콘을 항상 표시하고, 읽지 않은 응답이 있을 때만 왼쪽에 빨간 점을 표시한다. 포커스된 창에서 해당 세션 탭이 화면에 표시(분할 창 포함)되거나 사이드바에서 세션을 클릭하면(실행 중이 아닐 때) 카탈로그·라이브 최신 응답 시각을 기준으로 즉시 읽음으로 기록한다. 읽은 시각은 UI 프로필에 데몬별로 저장한다.
- 프로젝트 파일 탐색기는 등록한 프로젝트 ID와 루트 기준 경로로만 요청한다. 링크·정션·하드링크와 루트 밖 경로는 열지 않는다. 편집기는 기존 UTF-8 파일(192 KiB 이하)을 저장하며, 기존 BOM과 일관된 CRLF를 유지한다. 파일이 바뀌면 덮어쓰지 않는다. 이미지는 2 MiB 이하의 래스터 파일을 읽기만 한다.
- HTML 소스와 정적 미리보기를 전환한다. 스크립트, 외부 리소스와 페이지 이동은 차단한다. 미저장 파일을 닫거나 호스트를 바꿀 때 확인한다.
- Claude 모델의 추론 메뉴는 SDK가 확인한 단계만 노출한다. 사용자 설정에 강도가 저장됐지만 제공자가 지원 여부를 알려주지 않으면 적용 미확인으로 표시한다.

## 파일 탐색기 열기

- 분할 창의 새 창 선택과 탭 바의 `+` 메뉴에 파일 탐색기를 표시한다. 채팅 우클릭에서는 옆 분할 창에 연다. 호스트가 일치하는 등록 프로젝트 문맥이 있으면 해당 프로젝트를 열고, 없거나 불분명하면 현재 데몬에서 조회한 등록 프로젝트만 선택하게 한다. 프로젝트 외부 경로 또는 로컬 홈을 탐색 루트로 대체하지 않는다.

## 앱 아이콘

- 청회색 15C를 기본으로 사용한다. 검정 15B와 청회색 15C의 PNG·ICO는 assets/brand에 보관한다. 앱 창 아이콘 PNG는 Electron main 번들에 포함되어 서명 앱 패치로도 전달된다. 포터블 EXE와 네이티브 시작·업데이트 창은 Daemon/portable/appicon_windows_amd64.syso에 포함된 같은 ICO 자원을 사용한다. start_ui.bat는 실제 포터블 런처를 실행한다. 바탕화면 바로 가기는 배치 파일이 아니라 BDDevCrew.exe를 대상으로 할 때 내장 아이콘을 자동으로 읽는다.

## 빌드와 검수

- 홈서버의 기존 Node/npm과 Go를 사용한다. `npm.cmd run build`가 `dist`와 `dist-electron`을 만든다. `node.exe Daemon\host-switch-smoke.cjs`로 정상·실패 페어링, 호스트 전환과 세션 유지 여부를 검수한다. 런처 변경은 `Daemon\portable`에서 Go 테스트도 실행한다.
- Go 런처는 Electron 실행 전 Windows 진행창을 띄운다. 직접 실행한 `--serv`는 현재 터미널에서 데몬이 종료될 때까지 기다린다. 연결 주소, 페어링 코드와 송수신 로그를 같은 터미널로 전달하며, 기동을 확인하면 업데이트 잠금을 해제한다. 공식 Electron은 SHA-256을 검증해 사용한다. 앱 패치는 서명 검증 후 `app/current.txt`를 전환한다. 호환 패치에 서명된 런처가 있으면 다음 실행 때 선택한다.
- v0.1.4부터 포터블 레이아웃 2를 쓴다. v0.1.3에서 넘어올 때는 새 ZIP이 한 번 필요하다. `Daemon/pack-patch.mjs`로 서명된 앱 패치를 만든다. 런타임·공통 의존성의 변경엔 새 포터블 기준 ZIP이 필요하다. 배포 절차는 `Daemon/PORTABLE.md`를 따른다. 서명 키는 프로젝트와 GitHub에 넣지 않는다.

## 화면 제목

- 설치된 클라이언트 버전과 렌더러 빌드의 한국 시각(분 단위)은 세션 사이드바 하단에 표시한다. 제목줄에는 작업 제목을 표시하지 않는다. 등록 프로젝트에서 연 채팅은 탭에 프로젝트명을 붙인다. 이미 같은 프로젝트명이 붙어 있으면 반복하지 않는다.
- 새 대화의 첫 사용자 질문 바로 위에 제목 요청을 삽입한다. A2UI를 켠 경우 A2UI 안내는 계속 맨 앞에 둔다. 첫 응답의 유효한 선두 제목 태그만 읽어 크루 제목으로 저장하고 채팅 본문에서 제외한다. 유효한 태그가 없으면 `새 채팅`을 유지하며 질문을 제목으로 복사하지 않는다. 원본 대화 기록과 가져온 기존 대화의 제목은 바꾸지 않는다.
- 새 채팅은 하네스가 실제 세션 ID를 발급하면 응답 중에도 해당 프로젝트 목록에 표시한다. 데몬과 하네스가 일치하는 세션만 합치고, 저장 기록이 조회되면 중복 없이 이어서 표시한다. 숨김·목록 제외와 요청 시각 기준 정렬을 그대로 적용한다.

## Codex 토큰 밴드

- Codex 실행 파일은 데몬이 구동되는 호스트에서 찾는다. 설정의 경로가 우선이며, Windows는 현재 사용자 표준 설치 경로와 Windows PATH를 자동 탐색한다. 인증 정보와 CODEX_HOME 선택은 변경하지 않는다.
- 리드 및 워크플로우에서 쓰기가 허용된 서브에이전트(`!readOnlyGuard && !editBlocked`)의 터보는 허용된 크루 MCP에만 서버별 자동 승인을 적용한다. 리드의 `plan`·`strict`는 서브에이전트 권한 상한으로 유지하며, 비-터보 모드의 MCP 도구 승인(`mcpServer/elicitation/request`)은 식별된 `(server, tool)` 단위로만 세션 승인·자동 승인을 허용해 승인 카드로 라우팅하고, 읽기 전용 보호·편집 차단·`plan` 모드·비허용 MCP·내장 서브에이전트·직접 셸 제한은 유지한다.

## 모델과 추론 선택

- 데스크톱 모델 선택창은 상단 검색, 가운데 모델 목록, 하단 고정 추론 선택으로 구성한다. 체크는 적용된 모델을 표시한다. 검색·탐색은 설정을 바꾸지 않는다. 모델과 추론은 사용자가 명시적으로 선택할 때 적용한다. 보이는 추론 단계는 선택된 하네스와 모델이 실제로 지원하는 것만 사용한다.

## 모바일 웹

- 기존 Windows 데몬(`Daemon/main.ts`)과 공개 HTTPS의 `/mobile/` 정적 PWA 및 `/mobile/ws` WebSocket 엔드포인트를 사용한다. Cloudflare 경로별 비밀 표식(`x-bddevcrew-mobile-proxy`), 루프백, `Host`, `x-forwarded-proto: https`, 동일 출처(`Origin`/`Sec-Fetch-Site`) 검사를 유지한다. 데스크톱 WebSocket(`/bddevcrew`)·페어링과 호스트 명령은 그대로 유지한다.
- 인증(`Daemon/mobileHttp.ts`)은 `POST /mobile/api/pair`에서 Windows DPAPI 저장소(`mobile-secrets.dpapi`)의 모바일 페어링 코드(`pairing` 또는 `interactivePairing`)나 데몬 서버 페어링 코드를 검증하고, HMAC-SHA256 서명된 `__Secure-bdcrew-mobile` 쿠키(`Path=/mobile/; HttpOnly; Secure; SameSite=Strict; Max-Age=30일`)를 발급한다. 서명 키는 활성 모바일 페어링 시크릿에서 파생하므로 데몬을 재시작해도 휴대폰 로그인이 유지되며, `node Daemon/mobile-secrets.cjs rotate-pairing`·`rotate-interactive`로 코드를 교체하거나 `POST /mobile/api/logout`을 호출하면 기존 쿠키가 즉시 무효화되고 열린 `/mobile/ws` 연결도 코드 `4001`로 종료된다. 코드는 URL·로그·웹 저장소에 기록하지 않는다.
- 모바일 웹(`Daemon/mobile-web/`)은 별도의 축소 백엔드나 HTTP 폴링 채팅 구현을 두지 않는다. `webDeskKernel.ts`가 `/mobile/ws` 위에서 PC의 5-프리미티브 `DeskKernelBridge` 인터페이스를 구현하고, `MobileShell.tsx`가 실제 PC `bootstrapClientKernel`과 내장 클라이언트 플러그인(`ALL_MOBILE_PLUGINS`)을 부팅한다. 모바일에는 플러그인 스튜디오를 등록하지 않는다. 설정은 전체 화면의 목록에서 상세로 이동하며, 설치형 PWA는 첫 사용자 입력 후 뒤로가기를 앱 내부에 유지한다.
- 인증된 모바일 세션은 PC 원격 클라이언트와 동일한 전체 권한 경로(`Daemon/runtime.ts` WebSocket RPC + `since` 시퀀스 이벤트 리플레이)를 사용한다. Antigravity(`agy`)·Claude Code·Codex CLI 3개 하네스 모두 새 대화·기존 대화 이어쓰기·도구·MCP·A2UI·모델/추론 선택·파일 첨부(최대 20 MiB 청크 업로드)·이미지 미리보기·승인/질문 카드를 지원하며, 실행 권한은 채팅 입력창 하단의 권한 모드 선택기(`터보 / 자동 / 편집 허용 / 계획 / 엄격`)를 그대로 따른다. 데몬 원격 안전 규칙(`:auth.` 및 하네스 `.toggle` 차단 — 단, 중앙 SQLite 관리용 `workflow:agent.toggle` 예외 허용, 등록 프로젝트 경로 검증)은 PC 원격 모드와 동일하게 적용된다.
- 화면 디자인은 Mixdog 모바일 크롬(`01-tokens.css`·`07-mobile-chrome.css` 다크/라이트 토큰, 상단 44px 터치 행·탭 알약, `min(320px, 78vw)` 좌측 서랍, 16px 상단 라운딩·180~200ms 닫힘 전환 하단 시트, 88px 입력창/16px iOS 줌 방지 textarea)을 기준으로 `html[data-crew-mobile="true"]` 스코프에 이식한다. `Daemon/mobile-web/mobileRuntime.ts`가 ref-count 싱글톤으로 `visualViewport` CSS 변수(`--bdcrew-vvh` 등)와 Android `CloseWatcher`/history sentinel 기반 뒤로가기 우선순위(`modal > sheet > drawer > surface`)를 관리하며, `MobileShell.tsx`가 단일 소유한다. 분할 화면은 제공하지 않고 단일 모바일 탭 그룹으로 자동 병합한다.
- 모바일 탭 배치는 브라우저 `localStorage`(`bddevcrew:mobile:workspace:v1`)에만 저장하고 `daemon:workspace.get`/`put`을 가로채 데스크톱의 분할 레이아웃을 덮어쓰지 않는다. 모바일 UI 설정은 `localStorage`(`bddevcrew:mobile:configs:v1`)에, 3개 하네스 설정·계정은 `daemon:agent-settings.update`·`daemon:agent-accounts.select`로 서버에 동기화한다. 브라우저에서 지원하지 않는 Electron `<webview>` 외부 브라우징은 새 탭 열기로 대체하고, 원격 `localhost` 정적 미리보기는 유지한다.
- `scripts/build-electron.mjs`가 `Daemon/mobile-web/app.tsx`를 단일 IIFE 번들로 빌드해 `dist-electron/mobile-assets.cjs`에 내장하며, `Daemon/mobileHttp.ts`는 텍스트 자산을 시작 시 pre-gzip하여 전송한다. 서비스 워커(`sw.js`, `bddevcrew-mobile-static-v7`)는 정적 화면 자산만 캐시하고 `/mobile/api/*`와 `/mobile/ws`는 캐시하지 않는다. 모바일 회귀 검수는 `node.exe Daemon\mobile-orca-smoke.cjs`로 실행한다.

## 서브에이전트 현황

- 채팅 입력 카드 안의 `SubagentPanel`은 공통 `subagent_update` 이벤트를 메시지별로 보관해 표시한다. Claude의 실제 작업 시작·진행·종료 및 부모 도구 ID, Codex 협업 에이전트 상태를 사용한다. Antigravity와 일반 위임 도구는 관찰한 호출만 표시하며 실제 실행·완료를 추측하지 않는다.
- 기존 도구 목록과 메시지 이력을 재사용한다. 상세 활동은 부모 도구 ID가 일치하는 도구만 표시하고 내부 사고 과정은 포함하지 않는다. 도구 호출 반환이나 부모 응답 종료를 서브에이전트 완료로 취급하지 않는다.
- PC·모바일이 같은 패널을 사용한다. 연결 종료 시 실행 상태를 확인 불가로 표시하며, 하네스에서 세부 상태를 제공하지 않으면 이를 명시한다. 원본 이력이 별도 수명 이벤트를 보존하지 않는 하네스에서는 앱 재시작 후 상세 상태 복원이 제한된다.

## 워크플로우 및 통합 서브에이전트 오케스트레이션

- 워크플로우 규칙(`default`, 숨김 `headless`, 사용자 정의), 기본·사용자 정의 에이전트, 프로젝트별 마지막 선택(`workflowId`·`orchestrationMode`), 서브에이전트 실행 메타데이터는 모두 데몬의 `<crewProfile>/workflows.sqlite`(`Daemon/workflows.ts`, `node:sqlite`)에 중앙 영속화한다. 기동 시 미완료 실행은 `failed`(`process-restart`)로 정리한다.
- `Daemon/crewMcpServer.ts`가 `127.0.0.1:0` 루프백 HTTP MCP 서버(`crew_orchestrator`)와 세션별 256비트 Bearer 토큰, 자동 생성 stdio 브리지(`<crewProfile>/crew-mcp-bridge.cjs`)를 제공한다. 단일 8액션 `agent` 도구(`spawn`·`send`·`list`·`status`·`read`·`close`·`cancel`·`cleanup`)와 선택적 `explore` 도구를 노출한다.
- `Daemon/subagentOrchestrator.ts`가 기존 3개 하네스 브리지(`agent-agy`, `agent-claude`, `agent-codex`)를 그대로 재사용해 크로스-하네스 위임을 수행한다. 각 하네스 내장 서브에이전트는 차단하고, 리드 프롬프트에 한국어 워크플로우·위임 모드·활성 에이전트 목록을 주입한다. Depth 1 제한(서브에이전트에는 `crew_orchestrator` MCP 미주입), 읽기 전용 역할(`reviewer`·`explore`·`advisor`·`security`) 쓰기 강제 차단(`readOnlyGuard` + `plan`/`read-only`), 순수 비동기 `<task-notification>` 자동 깨우기를 적용한다.
- 리드의 하네스·외부 대화 ID와 정규 부모 키의 연결은 `crew_lead_conversations`에 저장한다. 외부 ID가 발급되기 전 워커 키도 유지하고, 탭 변경 시 모니터에는 현재 탭 키로 투영한다. 리드의 완료 알림은 마지막 적용 프로젝트·워크플로우·위임 모드를 전달한다. 탭 소유권 변경·해제 및 ACP 재바인딩 시 이전 크루 토큰을 폐기한다. 소유 탭이 닫히면 생존 감시 탭으로 워커 이벤트를 넘기고, 닫힌 탭에서 진행 중인 하네스 턴이 끝난 뒤 완료 알림을 보낸다. 알림은 하네스가 수락한 뒤에만 대기열에서 제거하고 응답 이벤트에 앞서 게시한다. 알림 전송 도중 탭을 이관하면 수락 시점의 탭에 알림과 응답 스트림을 함께 게시하되, 내부 턴 정산은 원래 하네스 탭에서 완료한다.
- 서브에이전트 원본 세션 ID(`external_session_id`)는 좌측 메인 프로젝트 세션 목록(`Daemon/projectSessionCatalog.ts`)에서 제외하고, 메타데이터와 원본 로그 링크만 `subagent_runs`에 보관한다(추후 Worktree 격리용 `worktree_path`·`worktree_branch` 컬럼 예약). 메인 세션 목록 삭제 시 하위 서브에이전트 기록을 연쇄 삭제한다.
- 데스크톱은 서브에이전트 활성화 시 우측 30%(`ratio: 0.7`)에 `subagent-activity` 창(`src/plugins/pane-subagent-activity/`)을 자동 분할해 상단 목록 + 하단 원본 대화/실시간 스트림 + 승인/질문 카드 + 직접 추가 지시(`steer`/대기열/`resume` 및 `<task-notification origin="user-direct">` 리드 통지)를 제공하며, 승인·질문은 리드 채팅 입력창 상단에도 버블링한다. 모바일 웹(`Daemon/mobile-web/MobileSubagentBar.tsx`)은 분할 창 대신 채팅 상단에 현재 활성·승인대기 서브에이전트만 간략히 표시(종료 항목 즉시 숨김, 대화 내용 미표시)하고 `승인대기중` 탭 시 승인 모달 팝업을 띄운다.
- 전송·I/O 최적화로 `Daemon/eventBatcher.ts`(35ms 이벤트 병합), `Daemon/transcriptWindow.ts`(mtime·크기 검증 48항목 LRU 및 끝단 윈도잉), 원격 `wss:` 선택적 `perMessageDeflate`(threshold 1 KiB), `electron/preload.ts` 단일 `kernel:bus:event` 멀티플렉서를 적용한다. 로컬 Ollama 사고 번역(`electron/services/translateThinking.ts`)은 CPU 스레드 수(논리 코어의 75%, 최대 12)와 750자 문장 경계 분할·청크별 폴백을 사용한다.

## A2UI 채팅 응답

- 일반 Markdown과 A2UI를 같은 답변에 표시한다. Google Direct JSON 및 사용자가 지정한 `a2ui` 코드 블록의 `{components,data}` 형식을 지원한다. 잘못된 값이나 미지원 컴포넌트는 원문을 유지한다.
- 설정의 A2UI 응답 안내 토글은 기본값이 꺼짐이다. 켜면 사용자가 제공한 안내 원문을 Antigravity·Claude Code·Codex의 일반 사용자 메시지 맨 앞에 붙인다. 첨부가 있어도 이 순서를 유지한다. 토글은 카드 렌더링이나 기존 채팅 기록에 영향을 주지 않는다.
- Google A2UI 공식 저장소 커밋 36725eee042da90c526f469f94246f96e16fdc35의 Direct JSON 지침은 원본대로 유지한다. 예전 Genkit 규칙은 주석에만 남겨 모델로 전송하지 않는다.
- 탭, 모달, 입력, 체크박스, 선택, 슬라이더와 날짜·시간은 카드 내부에서만 바뀐다. 최신 답변의 이벤트 버튼을 사용자가 실제로 눌러야 선택 값과 이벤트를 원래 대화와 하네스에 보낸다. 기존 하네스의 권한을 유지한다.
- 카드에서 모델이 지정한 실행 함수, 외부 이미지·URL, 호스트 파일 경로, 셸·RPC 실행은 직접 허용하지 않는다. 화면의 모델 입력은 해당 카드에만 존재한다.

## 커맨드 가드

- 설정의 `에이전트 · 모델 → 커맨드 가드`(`src/plugins/workflow/CommandGuardSettingsPanel.tsx`)에서 권한 정책(`read` · `readWrite`)별로 8개 내장 툴(`Bash`, `Edit`, `Write`, `Read`, `Glob`, `Grep`, `WebFetch`, `WebSearch`)의 허용 여부와 차단(deny) 시 추가 출력 문구를 관리하고 Daemon SQLite(`command_guard_settings`, `workflow:commandGuard.*`)에 저장한다.
- 커맨드 가드는 내장 툴에만 적용되며 에이전트에 연결된 MCP 서버나 커넥터 도구는 차단하지 않는다. 에이전트별 `disallowedTools` 항목은 제거했다.
