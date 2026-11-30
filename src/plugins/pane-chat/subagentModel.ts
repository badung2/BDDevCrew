import type { ChatMessage, SubagentActivity } from '../../shared/types';
import { delegationName } from '../../shared/subagentActivity';

export function collectSubagents(messages: ChatMessage[]): SubagentActivity[] {
  const agents = new Map<string, SubagentActivity>();
  for (const message of messages) {
    const tools = message.tools || message.blocks?.flatMap((b) => b.type === 'tool' ? [b.tool] : []) || [];
    for (const tool of tools) {
      if (!delegationName(tool.name) || agents.has(tool.id)) continue;
      agents.set(tool.id, { id: tool.id, toolUseId: tool.id, name: tool.name,
        description: tool.title || tool.argsSummary || '위임 작업',
        status: tool.status === 'error' ? 'error' : 'unknown',
        activity: tool.status === 'running' ? '실행 요청 중' : '호출 종료. 에이전트 종료 상태는 미제공',
        startedAt: tool.startedAt, updatedAt: tool.endedAt || tool.startedAt || message.createdAt });
    }
    for (const agent of message.subagents || []) {
      const previous = agents.get(agent.id);
      if (!previous || previous.updatedAt <= agent.updatedAt) agents.set(agent.id, agent);
    }
  }
  return [...agents.values()].slice(-100);
}
