import type { ChatMode, PermissionPrompt, QuestionPrompt } from './types';
export {
  COMMAND_GUARD_TOOLS,
  DEFAULT_COMMAND_GUARD_CONFIG,
  type ActiveCommandGuardPolicy,
  type CommandGuardConfig,
  type CommandGuardPolicyScope,
  type CommandGuardTool,
  type CommandGuardToolAllowMap,
} from './commandGuard';
import type { CommandGuardConfig } from './commandGuard';

export type OrchestrationMode = 'balanced' | 'focused' | 'swarm' | 'conductor' | 'none';
export type WorkflowAgentKind = 'lead' | 'builtin' | 'subagent';
export type WorkflowAgentPermission = 'inherit' | 'read' | 'read-write';
export type SubagentSessionReuseMode = 'auto' | 'tag-only' | 'fresh';

export interface WorkflowPack {
  id: string;
  name: string;
  description: string;
  body: string;
  isBuiltin: boolean;
  isHidden: boolean;
  sortOrder: number;
  updatedAt: number;
}

export interface WorkflowAgent {
  id: string;
  kind: WorkflowAgentKind;
  name: string;
  description: string;
  instructions: string;
  permission: WorkflowAgentPermission;
  sessionReuseMode?: SubagentSessionReuseMode;
  harnessId: string | null;
  model: string | null;
  effort: string | null;
  allowedMcps?: string[];
  allowedSkills?: string[];
  allowedPlugins?: string[];
  allowedCrewMcps?: string[];
  allowedCrewSkills?: string[];
  allowedCrewConnectors?: string[];
  enabled: boolean;
  isBuiltin: boolean;
  sortOrder: number;
  updatedAt: number;
}

export interface ProjectWorkflowPref {
  projectId: string;
  workflowId: string;
  orchestrationMode: OrchestrationMode;
  updatedAt: number;
}

export interface WorkflowStateSnapshot {
  workflows: WorkflowPack[];
  agents: WorkflowAgent[];
  prefs: Record<string, ProjectWorkflowPref>;
  commandGuard: CommandGuardConfig;
}

export type SubagentRunStatus =
  | 'starting'
  | 'running'
  | 'waiting_approval'
  | 'idle'
  | 'done'
  | 'failed'
  | 'cancelled'
  | 'cancel_unconfirmed';

export interface SubagentTodoSummary {
  done: number;
  total: number;
  current?: string;
}

export interface SubagentRunRecord {
  id: string;
  parentSessionId: string;
  /** Provider conversation of the lead, when known; distinct from the worker's externalSessionId. */
  parentConversationId?: string;
  parentAdapterId: string;
  parentSubagentId?: string | null;
  projectId?: string | null;
  cwd: string;
  tag: string;
  agentId: string;
  agentName: string;
  harnessId: string;
  model: string;
  effort?: string | null;
  permissionMode: ChatMode;
  status: SubagentRunStatus;
  stage: string;
  failureReason?: string | null;
  externalSessionId?: string | null;
  transcriptPath?: string | null;
  briefSummary: string;
  resultSummary?: string | null;
  todo?: SubagentTodoSummary | null;
  tokenTotal: number;
  lastContextUsed?: number;
  contextWindow?: number;
  lastUsedPct?: number;
  lastCacheRead?: number;
  lastCacheWrite?: number;
  lastCacheHitPct?: number;
  lastCallAt?: number | null;
  reuseCount?: number;
  turnCount?: number;
  worktreePath?: string | null;
  worktreeBranch?: string | null;
  startedAt: number;
  turnStartedAt?: number | null;
  endedAt?: number | null;
  updatedAt: number;
  pendingApproval?: PermissionPrompt | null;
  pendingQuestion?: QuestionPrompt | null;
}

export type OrchestrationConcurrencyConfig = Record<OrchestrationMode, number>;
export const DEFAULT_ORCHESTRATION_CONCURRENCY: Readonly<OrchestrationConcurrencyConfig> = {
  balanced: 4, focused: 4, swarm: 10, conductor: 10, none: 0,
};

export function resolveOrchestrationLimit(
  mode: string,
  limits = DEFAULT_ORCHESTRATION_CONCURRENCY,
  envCap = NaN,
): number {
  if (mode === 'none') return 0;
  const configured = Object.hasOwn(limits, mode) ? limits[mode as OrchestrationMode] : limits.balanced;
  return Number.isInteger(envCap) && envCap >= 1 ? Math.min(configured, envCap) : configured;
}

export const WORKFLOW_RPC = {
  ORCHESTRATION_SETTINGS_GET: 'workflow:orchestrationSettings.get',
  ORCHESTRATION_SETTINGS_UPDATE: 'workflow:orchestrationSettings.update',
  STATE_GET: 'workflow:state.get',
  PACK_SAVE: 'workflow:pack.save',
  PACK_DELETE: 'workflow:pack.delete',
  PACK_RESET: 'workflow:pack.reset',
  PACK_REORDER: 'workflow:pack.reorder',
  AGENT_SAVE: 'workflow:agent.save',
  AGENT_DELETE: 'workflow:agent.delete',
  AGENT_RESET: 'workflow:agent.reset',
  AGENT_TOGGLE: 'workflow:agent.toggle',
  AGENT_REORDER: 'workflow:agent.reorder',
  PROJECT_PREF_GET: 'workflow:projectPref.get',
  PROJECT_PREF_SET: 'workflow:projectPref.set',
  COMMAND_GUARD_GET: 'workflow:commandGuard.get',
  COMMAND_GUARD_SAVE: 'workflow:commandGuard.save',
} as const;

export const SUBAGENT_RPC = {
  LIST: 'subagent:list',
  LOAD_TRANSCRIPT: 'subagent:loadTranscript',
  SEND_USER_DIRECT: 'subagent:sendUserDirect',
  CANCEL: 'subagent:cancel',
  RESOLVE_PERMISSION: 'subagent:resolvePermission',
  RESOLVE_QUESTION: 'subagent:resolveQuestion',
} as const;

export const WORKFLOW_CHANGED = 'workflow:changed';

export const SUBAGENT_BUS = {
  DELTA: 'subagent:delta',
  STREAM: 'subagent:stream',
  APPROVAL: 'subagent:approval',
} as const;

export interface OrchestrationModeGuide {
  id: OrchestrationMode;
  label: string;
  shortLabel: string;
  summary: string;
  whenToUse: string;
}

export const ORCHESTRATION_MODE_GUIDES: readonly OrchestrationModeGuide[] = [
  {
    id: 'balanced',
    label: 'Balanced (균형)',
    shortLabel: '균형',
    summary: '독립된 기능·모듈 단위로 에이전트를 1명씩 위임하고, 단일·소규모 변경은 리드가 직접 처리합니다.',
    whenToUse: '일반적인 기능 개발·리팩토링·검수 흐름의 권장 기본값',
  },
  {
    id: 'focused',
    label: 'Focused (집중)',
    shortLabel: '집중',
    summary: '핵심 구현은 리드가 직접 맡고, 독립적인 보조 작업(탐색·검수·문서 등)만 역할당 1명씩 위임합니다.',
    whenToUse: '리드가 코드 문맥을 직접 쥐고 작업하며 보조만 받고 싶을 때',
  },
  {
    id: 'swarm',
    label: 'Swarm (병렬)',
    shortLabel: '병렬',
    summary: '겹치지 않는 파일·모듈 단위로 모든 독립 스코프를 병렬 분해해 각자 전담 에이전트를 동시 투입합니다.',
    whenToUse: '대규모 멀티모듈 작업·동시 리서치·다영역 일괄 수정 시',
  },
  {
    id: 'conductor',
    label: 'Conductor (풀위임)',
    shortLabel: '풀위임',
    summary: '리드는 설계·작업 분할·브리핑·결과 통합만 맡고, 탐색·소규모 수정·검증까지 모든 실행을 서브에이전트에 병렬 위임합니다.',
    whenToUse: '리드 컨텍스트·토큰 소모를 최소화하고 전 과정을 병렬 위임할 때',
  },
  {
    id: 'none',
    label: 'Solo (단독)',
    shortLabel: '단독',
    summary: '리드가 모든 작업을 직접 수행하며, 서브에이전트는 호출하지 않습니다.',
    whenToUse: '빠른 단건 수정이나 위임 없이 리드 단독으로 진행할 때',
  },
];

/** Built-in default agent call guide for the ? help popover (strictly excludes custom user agents). */
export const DEFAULT_AGENT_GUIDES: ReadonlyArray<{ id: string; name: string; readonly?: boolean; trigger: string }> = [
  { id: 'worker', name: 'Worker', trigger: '요구사항이 명확한 일반 기능 구현, 버그 수정, 리팩토링, 테스트 작성' },
  { id: 'heavy-worker', name: 'Heavy Worker', trigger: '동시성·상태 불변식·복합 설계 충돌·일반 디버깅으로 안 좁혀지는 고난도 수정' },
  { id: 'front-worker', name: 'Front Worker', trigger: '웹 프론트엔드, GUI, UI 레이아웃, 시각 디자인 및 인터랙션 구현' },
  { id: 'reviewer', name: 'Reviewer', readonly: true, trigger: '읽기 전용 코드 분석 및 단순 1줄·문서 외 비단순 기능 변경 후 독립 검수' },
  { id: 'advisor', name: 'Advisor', readonly: true, trigger: '되돌리기 어렵거나 다영역 아키텍처 설계 판단, 원인 불명 난제 자문' },
  { id: 'security', name: 'Security', readonly: true, trigger: '보안 감사, 위협 모델·권한 경계 검토, 취약점 분석 및 보안 강화' },
  { id: 'writer', name: 'Writer', trigger: '번역, 문서 편집, 문체 통일, 최종 문구 다듬기' },
  { id: 'explore', name: 'Explore', readonly: true, trigger: '컨텍스트 외부에서 병렬로 빠르게 파일 위치·근거를 탐색할 때' },
];

export function isActiveSubagentStatus(status: SubagentRunStatus): boolean {
  return status === 'starting' || status === 'running' || status === 'waiting_approval';
}
