import type { SubagentActivity } from './types';

export function delegationName(name: string): boolean {
  return /^(Agent|Task|spawn_agent|delegate_to_agent|delegate_to_subagent|spawn_subagent)$/i.test(name);
}

export function delegationActivity(id: string, name: string, input: unknown, now = Date.now()): SubagentActivity | null {
  if (!delegationName(name)) return null;
  const args = input && typeof input === 'object' ? input : {};
  const description = 'description' in args && typeof args.description === 'string' ? args.description : '서브에이전트 작업';
  const role = 'subagent_type' in args && typeof args.subagent_type === 'string' ? args.subagent_type : name;
  return { id, toolUseId: id, name: role.slice(0, 100), description: description.slice(0, 240),
    status: 'unknown', activity: '실행 요청 중. 실제 시작은 하네스 이벤트로 확인합니다.', startedAt: now, updatedAt: now };
}
