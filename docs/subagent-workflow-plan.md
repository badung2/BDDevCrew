# BDDevCrew 서브에이전트·워크플로우 시스템 최종 설계서

- **작성일 (KST)**: 2026-12-02
- **대상 저장소**: `C:\Magi-System\BDDevCrew`
- **참조 구현**: 내장 믹스독 소스(`mixdog/`) 및 크루 기존 데몬·플러그인 아키텍처
- **상태**: 설계 확정 완료 (구현 대기)

---

## 1. 확정 설계 원칙 요약

| 영역 | 확정 결정 | 핵심 근거 |
|---|---|---|
| **실행 계층** | **방식 A: 기존 3개 L2 브리지 통합** (`agent-agy` ACP + `agent-claude` SDK + `agent-codex` App-Server) | `AgentAdapterHostService`·`AgentEvent`가 이미 단일 표준화되어 중복 코딩 최소화, 9Router·인증·원본 로그 경로 100% 재사용 |
| **관제 인터페이스** | 데몬 내장 로컬 루프백 MCP **`crew_orchestrator`** (세션별 Bearer 토큰) | 어떤 하네스로 리드를 열든 내장 서브에이전트를 차단하고 워크플로우 정의 기반 교차 하네스 위임 강제 |
| **도구 계약** | **8액션 단일 `agent` 도구** (`spawn/send/list/status/read/close/cancel/cleanup`) + `explore` | 프롬프트 토큰 절감, 안정적 `tag` 수명 관리, 믹스독 검증 계약 1:1 수용 |
| **비동기·회신 정책** | **순수 비동기 `<task-notification>` 자동 깨우기** (동기 `wait` 미사용) | 병렬성 극대화 및 Antigravity(`agy` ACP)의 180초 MCP 도구 호출 타임아웃 회피 |
| **중첩 위임 제한** | **Depth 1 고정** (리드만 `crew_orchestrator` 보유, 서브에이전트 미노출) | 무한 재위임·비용 폭증·권한 추적 복잡도 차단 |
| **권한 상속 & 보호** | 리드의 `ChatMode` 상속 + **`permission: read` 역할(`Reviewer`/`Explore`) 쓰기 차단 강제** | 리뷰어가 임의로 코드를 고쳐 리드의 검수 기준이 붕괴되는 문제 원천 차단 |
| **사용자 직접 지시** | 실행 중 `steer`(Codex)/큐 적재(Claude·Agy), 완료 후 `resume` + **`<task-notification origin="user-direct">` 리드 자동 고지** | 사용자가 직접 수정 지시한 변경을 리드가 인지해 `Reviewer` 검수 기준으로 정당 반영 |
| **지침 & 현지화** | 믹스독 기본 자산 전체 이식 + 공통 규칙 **6종 선별**(하네스 충돌 7종 제외) + **전면 한국어 현지화** | 파싱 안정성을 위해 `Status: done|partial|blocked`·`<task-notification>` 토큰만 영문 고정 |
| **저장소 & 로그** | 데몬 상주 `node:sqlite`(`<crewProfile>/workflows.sqlite`), **채팅 본문은 원본 로그 경로 링크만 저장** | 로컬/원격 클라이언트 상태 단일화, 리드 세션 삭제 전까지 이력 유지, 좌측 메인 목록에서 서브에이전트 자동 숨김 |
| **Git Worktree** | **1·2차 분리안**: 1차 원본 폴더 + 소유권 분리(`worktree_path/branch` 컬럼 예약) → 2차 병렬 쓰기 워커 Worktree 격리 | Windows 파일 잠금·`node_modules`/`.env`·2단계 병합 리스크를 분리해 1차 본체 안정화 우선 |
| **전송·I/O 최적화** | Rust 포팅 보류, **Node/TS 전송·I/O 최적화 우선 채택** (비동기/`worker_threads`·윈도잉·WS 압축·배칭) | 현재 지연의 주원인인 단일 이벤트 루프 동기 I/O 블로킹 및 비압축 대용량 전송을 최소 비용으로 해결 |

---

## 2. 전체 시스템 아키텍처

```mermaid
flowchart LR
  subgraph Client["클라이언트 (Desktop Electron / Mobile Web)"]
    WF["좌측 워크플로우 메뉴"]
    CHAT["리드 채팅창 + 하단 작업규칙/위임모드/?"]
    RIGHT["우측 30% 실시간 활동창 (상단 목록 / 하단 채팅·명령)"]
    MOB["모바일 상단 활동바 + 승인 팝업"]
  end

  subgraph Daemon["BDDevCrew 데몬 (Node.js + node:sqlite)"]
    WS["WebSocket/IPC (UUID 멀티플렉싱 + 압축 + 배칭)"]
    DB[("workflows.sqlite")]
    ORCH["Subagent Orchestrator (태그수명 · 큐 · 워치독 · 승인버블링)"]
    MCP["로컬 루프백 MCP crew_orchestrator (Bearer 토큰)"]
    CAT["projectSessionCatalog (서브에이전트 자동 숨김)"]
  end

  subgraph Harnesses["기존 L2 통합 하네스 브리지"]
    AGY["agent-agy (ACP)"]
    CLD["agent-claude (Agent SDK)"]
    CDX["agent-codex (App-Server)"]
  end

  WF <--> WS
  CHAT <--> WS
  RIGHT <--> WS
  MOB <--> WS
  WS <--> ORCH
  ORCH <--> DB
  ORCH <--> CAT
  ORCH --> AGY & CLD & CDX
  AGY & CLD & CDX -->|"agent / explore 호출"| MCP
  MCP --> ORCH
```

### 비동기 위임 및 사용자 직접 추가 지시 시퀀스

```mermaid
sequenceDiagram
  participant U as 사용자
  participant L as 리드 세션 (Claude/Codex/Agy)
  participant O as 데몬 오케스트레이터
  participant S as 서브에이전트 (지정 하네스·모델·추론)
  participant UI as 우측 30% 활동창 / 모바일

  U->>L: 작업 요청 (작업규칙 + 위임모드 + 리드지침 주입)
  L->>O: MCP agent(type:spawn, agent:front-worker, tag:ui-pane, prompt)
  O-->>L: 즉시 반환 { task_id, tag, status:started } (비블로킹)
  O->>UI: 우측 30% 활동창 자동 오픈 + 실시간 스트림 (30~50ms 배칭)
  O->>S: 지정 하네스·모델·추론 실행 (Depth 1, 권한 상속)
  S-->>O: permission_request (필요 시)
  O-->>UI: 활동창 + 리드 도킹 + 모바일 승인 팝업 동시 표출
  U->>UI: 승인 응답
  UI->>O: resolvePermission -> S 재개
  S-->>O: 턴 완료 (Status: done + Result/Evidence/Open)
  O->>L: <task-notification> 자동 깨우기 (리드 턴 직렬화 큐 경유)
  Note over U,S: 종료 후(또는 실행 중) 사용자가 활동창 하단에서 직접 추가 명령 입력
  U->>UI: 추가 지시 전송
  UI->>O: subagent:sendUserDirect(runId, message)
  O->>S: 기존 세션 resume (또는 steer/큐 적재)
  S-->>O: 추가 반영 완료
  O->>L: <task-notification origin=user-direct> 자동 고지 (검수 기준 반영 요청)
```

---

## 3. 데몬 SQLite 스키마 & RPC 계약

저장 위치: `<crewProfile>/workflows.sqlite` (`node:sqlite` `DatabaseSync`, WAL 모드, `foreign_keys = ON`).

### 3.1 테이블 정의 (DDL 초안)

```sql
CREATE TABLE IF NOT EXISTS workflows (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  is_builtin INTEGER NOT NULL DEFAULT 0,
  is_hidden INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow_agents (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('lead', 'builtin', 'subagent')),
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  permission TEXT NOT NULL DEFAULT 'inherit' CHECK (permission IN ('inherit', 'read', 'read-write')),
  harness_id TEXT,
  model TEXT,
  effort TEXT,
  enabled INTEGER NOT NULL DEFAULT 0,
  is_builtin INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS project_workflow_prefs (
  project_id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL DEFAULT 'default',
  orchestration_mode TEXT NOT NULL DEFAULT 'balanced'
    CHECK (orchestration_mode IN ('balanced', 'focused', 'swarm', 'none')),
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS subagent_runs (
  id TEXT PRIMARY KEY,
  parent_session_id TEXT NOT NULL,
  parent_adapter_id TEXT NOT NULL,
  parent_subagent_id TEXT,
  project_id TEXT,
  cwd TEXT NOT NULL,
  tag TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  agent_name TEXT NOT NULL,
  harness_id TEXT NOT NULL,
  model TEXT NOT NULL,
  effort TEXT,
  permission_mode TEXT NOT NULL,
  status TEXT NOT NULL,
  stage TEXT NOT NULL DEFAULT 'starting',
  failure_reason TEXT,
  external_session_id TEXT,
  transcript_path TEXT,
  brief_summary TEXT NOT NULL DEFAULT '',
  result_summary TEXT,
  todo_json TEXT,
  token_total INTEGER NOT NULL DEFAULT 0,
  worktree_path TEXT,
  worktree_branch TEXT,
  started_at INTEGER NOT NULL,
  turn_started_at INTEGER,
  ended_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_subagent_runs_parent
  ON subagent_runs(parent_session_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_subagent_runs_external
  ON subagent_runs(harness_id, external_session_id);
```

### 3.2 영속화 · 삭제 · 격리 규칙
1. **원본 로그 링크 전용**: `subagent_runs`에는 대화 원문을 복제하지 않고 `external_session_id`와 `transcript_path`만 저장합니다. 열람 시 기존 하네스 트랜스크립트 리더(`agent-claude/transcript.ts`, `agent-codex/bridge.ts`, `agent-agy/transcript.ts`·`nativeTranscript.ts`)로 원본에서 직접 읽습니다.
2. **리드 세션 삭제 연동**: 메인(리드) 세션을 크루 목록에서 삭제할 때 해당 `parent_session_id`의 `subagent_runs` 레코드를 함께 정리합니다(하네스 원본 파일은 수정·삭제하지 않음).
3. **좌측 메인 세션 목록 자동 숨김**: `Daemon/projectSessionCatalog.ts` 스캔·조회 시 `subagent_runs.external_session_id`에 등록된 세션 ID는 좌측 일반 세션 목록에서 자동 제외합니다.

### 3.3 데몬 RPC 및 이벤트 버스
- **워크플로우 RPC (`workflow:*`)**:
  - `workflow:state.get`: 작업 규칙·에이전트 전체 목록·정렬 순서 반환
  - `workflow:pack.save` / `workflow:pack.delete` / `workflow:pack.reset` / `workflow:pack.reorder`
  - `workflow:agent.save` / `workflow:agent.delete` / `workflow:agent.reset` / `workflow:agent.toggle` / `workflow:agent.reorder`
  - `workflow:projectPref.get` / `workflow:projectPref.set` (`projectId`, `workflowId`, `orchestrationMode`)
- **서브에이전트 RPC (`subagent:*`)**:
  - `subagent:list` (`parentSessionId`)
  - `subagent:loadTranscript` (`runId`, `limit?`, `beforeCursor?`) — 윈도잉 지원
  - `subagent:sendUserDirect` (`runId`, `message`, `interrupt?`) — 실행 중 `steer`/큐, 완료 후 `resume` + 리드 자동 고지
  - `subagent:cancel` (`runId`) / `subagent:resolvePermission` / `subagent:resolveQuestion`
- **실시간 브로드캐스트 이벤트**:
  - `workflow:changed`: 워크플로우/에이전트/프로젝트 기본값 변경 시
  - `subagent:delta`: 30~50ms 배칭된 상태·단계·토큰·진행도 변경분 푸시
  - `subagent:stream`: 선택·구독 중인 서브에이전트 실시간 스트림 청크
  - `subagent:approval`: 승인/질문 대기 생성·해제 동기화 (우측 활동창·리드 도킹·모바일 팝업 공통)

---

## 4. 프롬프트 조합 · 한국어 현지화 · 하네스 연동 매트릭스

### 4.1 믹스독 BP3 구조 기반 프롬프트 조립 순서 (`\n\n---\n\n` 구분)
- **리드 세션**:
  1. 선택된 작업 규칙 본문 (`workflows.body`, 기본값: `Default` 한국어 현지화)
  2. 리드 역할 규칙 (`LEAD.md` 한국어 현지화 — 브리프 원칙, `<task-notification>` 비폴링 원칙, 신선한 `Reviewer` 검수 & 2회 반려 인수 규칙, Git 인덱스 리드 단독 소유)
  3. 선택된 위임 모드 본문 (`balanced` / `focused` / `swarm` / `none` 한국어 현지화)
  4. 선별 공통 규칙 6종 (한국어 현지화)
  5. `# 사용 가능한 에이전트 (Available Agents)` 동적 카탈로그 — **`enabled = 1`이고 유효한 `harness_id + model`이 지정된 서브에이전트만 노출**
- **서브에이전트 세션**:
  1. 서브에이전트 공통 역할 규칙 (`AGENT.md` 한국어 현지화 — 범위 준수, 2회 동일 실패 시 블로커 보고, Git 스테이징/커밋 금지, 최종 보고 규격 `Status: done|partial|blocked` / `Result` / `Evidence` / `Open`)
  2. 선별 공통 규칙 6종 (한국어 현지화)
  3. 해당 에이전트 고유 지침 (`workflow_agents.instructions`)
  4. 읽기 전용 역할(`permission = 'read'`)인 경우 쓰기·수정 금지 재명시

### 4.2 믹스독 `src/rules/shared/` 13종 선별 결과
- **유지 · 한국어 현지화 (6종)**: `30-exploration`, `35-implementation`, `45-destructive`, `50-execution`, `60-verification`, `70-delivery`
- **제외 (7종 — 하네스 내장 도구명과 충돌)**: `05-tool-calls`, `10-tool-workflow`, `15-skills`, `20-research`, `25-plan`, `40-editing`, `80-memory`

### 4.3 기본 제공 에이전트 시드 (믹스독 1:1 일치)
- **리드 에이전트 (1)**: `lead`
- **기본 에이전트 (3)**: `web-search` (라우트·토글 슬롯 유지, 2차 실행 훅 연결), `explore` (`permission: read`, `crew_orchestrator`의 `explore` 도구와 즉시 연동), `maintainer` (라우트·토글 슬롯 유지, 2차 세션 제목/요약 훅 연결)
- **위임 에이전트 (7)**: `worker`, `heavy-worker`, `front-worker`, `reviewer` (`permission: read`), `advisor` (`permission: read`), `security` (`permission: read`), `writer`

### 4.4 하네스별 주입 · 차단 · MCP 연결 매트릭스

| 하네스 | 시스템 프롬프트 주입 | 내장 서브에이전트 차단 | `crew_orchestrator` MCP 등록 | 실행 중 추가 지시 |
|---|---|---|---|---|
| **Claude Code** (`agent-claude`) | `systemPrompt: { type: 'preset', preset: 'claude_code', append }` | 기존 `disallowedTools`에 `Agent`, `Task`, `TeamCreate`, `TeamDelete`, `SendMessage` 자동 병합 | `queryOptions.mcpServers`에 세션별 로컬 루프백 서버 주입 | 턴 대기열 적재(완료 직후 실행) 또는 즉시 중단 후 재실행 |
| **Antigravity** (`agent-agy`) | `session/new` `_meta.antigravity.systemPrompt.append` (미지원 시 1턴 접두사 폴백 + 히스토리 스트립) | `_meta.antigravity.disabledTools`에 `invoke_subagent`, `define_subagent`, `manage_subagents`, `send_message`, `run_workflow`, `swarm` 지정 | `session/new` `mcpServers` 배열에 로컬 루프백 MCP(HTTP/stdio 브리지) 등록 | 턴 대기열 적재(완료 직후 실행) 또는 즉시 중단 후 재실행 |
| **Codex** (`agent-codex`) | `thread/start` `developerInstructions` (미지원 시 1턴 접두사 폴백 + 히스토리 스트립) | `thread/start` `config`에서 멀티에이전트/협업 기능 플래그 비활성화(설치 CLI 키 실측 확인) | `thread/start` `config.mcp_servers`로 로컬 루프백 MCP 등록 | `turn/steer` 즉시 반영 지원 |

> **읽기 전용 역할(`permission: read`) 강제 가드**: `Reviewer`, `Explore`, `Advisor`, `Security` 실행 시에는 리드가 `turbo`여도 ① Claude `disallowedTools`에 파일 쓰기/편집/명령 도구 추가, ② Codex `sandbox: 'read-only'` 강제, ③ Antigravity `plan`/읽기 전용 모드 + 쓰기 도구 비활성화를 적용합니다.

---

## 5. `crew_orchestrator` MCP & 오케스트레이터 동작 규격

### 5.1 로컬 MCP 서버 보안 및 수명
- 데몬이 `127.0.0.1:0`(임시 포트)에 내부 HTTP/JSON-RPC MCP 리스너를 기동(stdio만 받는 하네스용 경량 `mcp-bridge` 래퍼 포함).
- 리드 세션별로 256-bit 랜덤 Bearer 토큰을 발급해 `parent_session_id` 컨텍스트를 서버 측에서 강제 바인딩(토큰 없거나 불일치 시 401 거부).
- **서브에이전트 세션에는 `crew_orchestrator` MCP 자체를 주입하지 않음 → Depth 1 구조적 보장.**

### 5.2 `agent` 도구 8액션 동작
1. `spawn`: `agent` + `prompt`(또는 `message`/`file`) + 선택 `tag`. 동일 `tag`가 이미 살아있으면 재사용/재개, 아니면 동시 실행 상한(기본 4개) 확인 후 신규 `subagent_runs` 생성·비동기 기동 후 즉시 `{ task_id, run_id, tag, status }` 반환.
2. `send`: `tag`/`sessionId` 대상 후속 메시지. 실행 중이면 큐 적재(Codex는 steer 옵션), 유휴/종료면 원본 `external_session_id`로 `resume`.
3. `list`: 현재 리드 소속 활성·완료 서브에이전트 목록과 상태 요약.
4. `status`: 특정 `task_id`/`tag`의 현재 단계(`starting`, `streaming`, `tool_running`, `waiting_approval`, `idle`, `done`, `failed`, `cancelled`), 경과 시간, 워치독 무응답 진단 반환.
5. `read`: 최종 보고 원문 재조회.
6. `close`: 유휴 에이전트 활성 핸들 정리(SQLite 이력·원본 로그 링크 보존).
7. `cancel`: 실행 중인 턴 즉시 `cancelTurn` + 종료 정산(Windows 종료 미확인 시 `cancel-unconfirmed` 표기).
8. `cleanup`: 보고 완료된 유휴 에이전트 일괄 정리.

### 5.3 리드 턴 직렬화 큐 & `<task-notification>` 자동 깨우기
- 데몬이 리드 세션마다 **턴 직렬화 큐**를 관리합니다.
- 서브에이전트가 종료·실패·워치독 중단(`stalled`)되거나 사용자가 직접 추가 지시(`origin: 'user-direct'`)를 완료하면:
  - 리드가 유휴 상태면 즉시 `<task-notification>`을 다음 턴으로 자동 투입
  - 리드가 현재 응답 중이거나 사용자 메시지를 처리 중이면 현재 턴 종료 직후 큐에서 순차 투입(동시 알림 여러 개는 1턴으로 합쳐 컨텍스트·턴 낭비 절감)

---

## 6. UI/UX 설계 (데스크톱 & 모바일)

### 6.1 좌측 워크플로우 메뉴 (믹스독 4섹션 이식)
- `src/App.tsx`의 정적 `workflows.html`을 실제 React 뷰(`WorkflowsPane.tsx`)로 교체.
- **4개 섹션**: ① 작업 규칙(`+` 생성·편집 모달·삭제/초기화·드래그 정렬) ② 리드 에이전트 ③ 기본 에이전트(`Web Search`, `Explore`, `Maintainer`) ④ 위임 에이전트(7종 + `+` 커스텀 생성, 이름/설명/`AGENT.md` 편집/`.md,.txt` 불러오기/하네스·모델·추론 선택/활성 토글).

### 6.2 채팅 하단 작업 규칙 · 위임 모드 · `?` 도움말
- `src/plugins/pane-chat/ChatPaneView.tsx` 하단 `[모델] [프로젝트]` 우측에 **`[작업 규칙 · 위임 모드]` 칩 + 동그란 `?` 아이콘** 배치.
- 변경 시 `workflow:projectPref.set`으로 데몬 SQLite에 저장 → 해당 프로젝트에서 새 채팅 시 자동 로드.
- **`?` 팝오버**: 위임 모드 4종(`Solo` / `Focused` / `Balanced` / `Swarm`) 동작 기준 + 디폴트 에이전트 8종 호출 상황 요약 표시(**커스텀 에이전트 제외**).

### 6.3 우측 30% '서브에이전트 실시간 활동내역' 창 (`subagent-activity`)
- `src/kernel/client/layoutStore.ts`의 `splitLeafInTree`에 선택 `ratio` 추가(기본 `0.5`, 활동창 우측 자동 분할 시 `0.7` → 우측 30% 폭).
- **자동 활성화**: 서브에이전트 최초 가동 시 우측에 자동 오픈(이미 열려 있으면 유지·갱신).
- **상단 영역 (목록)**: 현재 리드 소속 활성+완료 에이전트 행 표시 — 하네스 아이콘, 역할/태그, 모델·추론 강도, 진행 단계/Todo, 경과 시간 타이머, 상태 배지(`실행 중`, `승인 대기`, `완료`, `실패`, `중지`), 누적 토큰.
- **하단 영역 (선택 상세 + 직접 명령)**: 행 클릭 시 하단 분할 확장 → 기존 `AssistantTurnView`로 실시간 스트림/원본 로그 표시 + 승인 대기 시 `PermissionPromptCard` 표시 + 하단 컴포저로 사용자 직접 추가 명령 전송(`subagent:sendUserDirect`) + `중지`/`새 탭 열기` 액션.
- **리드 채팅창 승인 도킹**: 서브에이전트 승인 요청 발생 시 리드 채팅창 컴포저 상단에도 믹스독 스타일 도킹 배너(어느 서브에이전트인지 + `세션 열기` + `PermissionPromptCard`) 동시 표출 및 양방향 동기화.

### 6.4 모바일 웹 (`Daemon/mobile-web`)
- 채팅창 상단 컴팩트 활동 바에 **활동 중 + 승인 대기 중 서브에이전트만** 표시(**종료된 에이전트는 모바일 목록에서 즉시 숨김**).
- 각 항목 표시 정보: `에이전트명(역할/태그)` · `모델명` · `추론 강도` · `상태(활동중 / 승인대기중)`.
- 채팅 본문은 모바일에서 노출하지 않고, **`승인대기중` 항목 탭 시 승인 요청 상세 + 선택지(`허용`/`항상 허용`/`거부`) 모달 팝업**으로 즉시 처리(질문 요청도 동일 팝업).

---

## 7. 전송 · I/O 성능 최적화 계획 (병행 반영)

UUID 기반 병렬 멀티요청(`Daemon/client.ts`, `Daemon/main.ts`)은 그대로 유지하고 실제 병목 4곳만 해소합니다.

1. **이벤트 루프 동기 I/O 제거**: 대용량 JSONL 트랜스크립트 파싱·세션 카탈로그 스캔을 `fs.promises` 및 Node `worker_threads`로 오프로딩.
2. **트랜스크립트 윈도잉**: `sessions.load` 및 `subagent:loadTranscript`에 최근 N턴 우선 반환 + 상단 스크롤 시 과거 구간 페이지네이션 도입.
3. **원격 WebSocket 압축**: 원격 연결(`!trustedLocal`) 및 대용량 응답에 선택적 압축(`perMessageDeflate` 임계값 적용) 도입해 4MB 송신 버퍼 한계 및 원격 로드 지연 해소.
4. **스트림 배칭 & Delta 푸시**: 다중 서브에이전트·채팅 이벤트를 30~50ms 단위로 코얼레싱하고, `subagent:delta`로 변경된 행만 전송.

---

## 8. 단계별 구현 로드맵 & 검증 전략

| 단계 | 핵심 구현 대상 | 주요 파일 (예정) | 완료 검증 기준 |
|---|---|---|---|
| **Phase 0** 전송·I/O 기반 | WS 선택적 압축, 대용량 트랜스크립트 비동기/윈도잉, 스트림 배칭 유틸 | `Daemon/main.ts`, `Daemon/client.ts`, `Daemon/transcriptWorker.ts`(신규), `electron/plugins/agent-*/transcript.ts` | 대용량 세션 로드 시 다른 탭 스트림 블로킹 0, 원격 전송 크기 70%+ 감소 |
| **Phase 1** 워크플로우 DB · UI | `workflows.sqlite` + 한국어 기본 시드, `workflow:*` RPC, 좌측 `WorkflowsPane`, 채팅 하단 작업규칙·위임모드·`?` 팝오버 | `Daemon/workflows.ts`(신규), `Daemon/workflowSeeds.ts`(신규), `src/shared/workflowProtocol.ts`(신규), `src/plugins/workflow/*`(신규), `src/App.tsx`, `src/plugins/pane-chat/ChatPaneView.tsx` | 로컬·원격 클라이언트 간 작업규칙·프로젝트 선택 동기화 및 새 채팅 자동 복원 |
| **Phase 2** MCP · 오케스트레이터 · 하네스 | 로컬 `crew_orchestrator` MCP, 8액션 `agent` + `explore`, 3개 하네스 프롬프트 주입·내장 서브에이전트 차단·읽기전용 가드, 리드 턴 직렬화 큐, 좌측 세션 목록 격리 | `Daemon/subagentOrchestrator.ts`(신규), `Daemon/crewMcpServer.ts`(신규), `Daemon/projectSessionCatalog.ts`, `electron/plugins/agent-{claude,codex,agy}/bridge.ts` | Claude·Codex·Agy 리드에서 교차 하네스 서브에이전트 spawn→비동기 알림 회신, 내장 서브에이전트 차단 확인 |
| **Phase 3** 우측 30% 활동창 · 승인 · 직접지시 | `layoutStore` ratio 확장, `pane-subagent-activity` 상·하 분할 창, 사용자 직접 `resume/steer` + `user-direct` 리드 고지, 승인 양방향 버블링 | `src/kernel/client/layoutStore.ts`, `src/plugins/pane-subagent-activity/*`(신규), `src/plugins/pane-chat/ChatPaneView.tsx` | 서브에이전트 가동 시 우측 30% 자동 오픈, 완료 후 재시작에도 원본 로그 열람, 직접 지시 후 리드 자동 고지 확인 |
| **Phase 4** 모바일 · 통합 검수 | 모바일 상단 컴팩트 활동바(진행중+승인대기만 표시, 종료 숨김) + 승인 팝업, Windows 스모크 테스트 | `Daemon/mobile-web/MobileShell.tsx`, `Daemon/subagent-workflow-smoke.cjs`(신규) | 모바일 승인 팝업 응답 즉시 반영, 운영 프로필 분리 스모크 전항목 통과 |
| **2차 로드맵** (별도 패치) | 병렬 쓰기 워커 전용 선택적 Git Worktree 격리(`worktree_path/branch` 활용, `merge-tree` 사전 충돌 검사·의존성/`.env`·Windows 정리) | `Daemon/worktreeManager.ts`(추후) | 병렬 쓰기 워커 충돌 0 및 Windows 유령 워크트리 0 |
