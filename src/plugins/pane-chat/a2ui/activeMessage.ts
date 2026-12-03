import { parseA2uiFences, type A2uiSegment } from '../../../shared/a2ui';
import type { ChatMessage } from '../../../shared/types';
import { isTaskNotificationMessage } from '../remoteHistory';

export type A2uiSurfaceSegment = Extract<A2uiSegment, { type: 'surface' }>;

export interface ActiveA2uiMessage {
  message: ChatMessage;
  surfaces: A2uiSurfaceSegment[];
}

export function getAssistantA2uiText(message: ChatMessage): string {
  const blocks = message.blocks?.flatMap((block) => block.type === 'text' && block.text.trim() ? [block.text] : []);
  return blocks?.length ? blocks.join('\n\n') : message.text;
}

export function extractMessageA2uiSurfaces(message: ChatMessage): A2uiSurfaceSegment[] {
  if (message.role !== 'assistant' || message.streaming) return [];
  const blocks = message.blocks?.flatMap((block) => block.type === 'text' && block.text.trim() ? [block.text] : []);
  return (blocks?.length ? blocks : [message.text]).flatMap((text) =>
    /a2ui/i.test(text)
      ? parseA2uiFences(text).filter((seg): seg is A2uiSurfaceSegment => seg.type === 'surface')
      : [],
  );
}

/**
 * 사용자의 마지막 직접 입력 이후 응답 대기 중인 가장 최근 A2UI 어시스턴트 메시지를 찾는다.
 * 서브에이전트 보고(<task-notification>)와 그로 인해 깨어난 텍스트 전용 응답은
 * 사용자의 응답이 아니므로 건너뛰어, 이전 승인/선택 카드의 상호작용을 유지한다.
 */
export function findActiveA2uiMessage(
  messages: readonly ChatMessage[],
  endExclusive: number = messages.length,
): ActiveA2uiMessage | null {
  for (let i = Math.min(endExclusive, messages.length) - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === 'user') {
      if (isTaskNotificationMessage(msg)) continue;
      return null;
    }
    if (msg.streaming) return null;
    const surfaces = extractMessageA2uiSurfaces(msg);
    if (surfaces.length > 0) return { message: msg, surfaces };
  }
  return null;
}
