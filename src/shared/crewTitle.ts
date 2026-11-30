import { stripA2uiPromptPrefix } from './a2ui';
import type { ChatBlock, ChatMessage } from './types';

export const CREW_TITLE_DIRECTIVE = '아래 프롬프트를 파악해서 20자 내외의 적절한 제목을 <title>제목</title> 형식으로 먼저 출력해줘';
export const CREW_NEUTRAL_TITLE = '새 채팅';

export function prependCrewTitleDirective(question: string): string {
  return CREW_TITLE_DIRECTIVE + '\n' + question;
}

/** The native SDK can prepend textual attachment references; keep those when hiding Crew's exact directive. */
function splitRecordedQuestion(text: string): { matched: boolean; text: string } {
  const plain = stripA2uiPromptPrefix(text);
  const attachments = /^(?:\[첨부 파일: [^\r\n]*\]\r?\n)+\r?\n?/.exec(plain)?.[0] ?? '';
  const start = plain.slice(attachments.length);
  const prefix = start.startsWith(CREW_TITLE_DIRECTIVE + '\r\n') ? CREW_TITLE_DIRECTIVE.length + 2 :
    start.startsWith(CREW_TITLE_DIRECTIVE + '\n') ? CREW_TITLE_DIRECTIVE.length + 1 : 0;
  return prefix ? { matched: true, text: attachments + start.slice(prefix) } : { matched: false, text };
}

export const hasRecordedCrewQuestion = (text: string): boolean => splitRecordedQuestion(text).matched;

type TitleRead =
  | { kind: 'pending' }
  | { kind: 'plain' }
  | { kind: 'title'; title: string; start: number; end: number; consumed: number };

const open = '<title>';
const close = '</title>';
const pendingLimit = 320;
const leadingBadgeLine = /^\[[^\[\]\r\n]{1,80}\][ \t]*(?:\r?\n){1,2}/;
const partialBadgeLine = /^\[[^\[\]\r\n]{0,80}(?:\][ \t]*(?:\r?\n){0,2})?$/;

/** Inspect only the leading line (allowing one optional leading [MODEL] badge line). Never consume part of plain or malformed assistant content. */
export function readLeadingCrewTitle(raw: string, final: boolean): TitleRead {
  let offset = raw.length - raw.trimStart().length;
  let body = raw.slice(offset);
  const canWait = !final && raw.length <= pendingLimit;

  const badge = leadingBadgeLine.exec(body);
  if (badge) {
    offset += badge[0].length;
    body = raw.slice(offset);
    const extraWs = body.length - body.trimStart().length;
    offset += extraWs;
    body = raw.slice(offset);
  } else if (canWait && body.startsWith('[') && partialBadgeLine.test(body)) {
    return { kind: 'pending' };
  }

  const accepted = /^<title>([^<>\r\n]*)<\/title>/.exec(body);
  if (accepted && offset <= pendingLimit) {
    const title = accepted[1].trim();
    if (title && Array.from(title).length <= 60 && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(title)) {
      let end = offset + accepted[0].length;
      const spacing = /^(?:\r?\n){1,2}/.exec(raw.slice(end));
      if (spacing) end += spacing[0].length;
      const start = badge ? offset : 0;
      return { kind: 'title', title, start, end, consumed: end };
    }
    return { kind: 'plain' };
  }
  if (!canWait) return { kind: 'plain' };
  if (open.startsWith(body)) return { kind: 'pending' };
  if (!body.startsWith(open)) return { kind: 'plain' };
  const draft = body.slice(open.length);
  const boundary = draft.indexOf('<');
  const label = boundary < 0 ? draft : draft.slice(0, boundary);
  const tail = boundary < 0 ? '' : draft.slice(boundary);
  return Array.from(label.trim()).length <= 60 && !/[<>\r\n]/.test(label) && close.startsWith(tail)
    ? { kind: 'pending' } : { kind: 'plain' };
}

/** Only the daemon's durable ownership marker may call this for a persisted session. */
export function hideCrewTitleInHistory(history: ChatMessage[], savedTitle: string | null): ChatMessage[] {
  const first = history.findIndex((message) => message.role === 'user');
  if (first < 0) return history;
  const question = splitRecordedQuestion(history[first].text);
  if (!question.matched) return history;
  const result = [...history];
  result[first] = { ...result[first], text: question.text };
  if (!savedTitle) return result;

  // Some providers put tools or reasoning in separate messages before the first visible text.
  for (let i = first + 1; i < result.length && result[i].role !== 'user'; i++) {
    const item = result[i];
    if (item.role !== 'assistant' || !item.text.trim()) continue;
    const leading = readLeadingCrewTitle(item.text, true);
    if (leading.kind !== 'title' || leading.title !== savedTitle) break;
    // A provider may save the first assistant string in multiple consecutive text blocks.
    const leadingBlocks: string[] = [];
    for (const block of item.blocks ?? []) {
      if (block.type === 'text') leadingBlocks.push(block.text);
      else if (leadingBlocks.some((text) => text.trim())) break;
    }
    const blockPrefix = readLeadingCrewTitle(leadingBlocks.join(''), true);
    const removeStart = blockPrefix.kind === 'title' && blockPrefix.title === savedTitle ? blockPrefix.start : 0;
    const removeEnd = blockPrefix.kind === 'title' && blockPrefix.title === savedTitle ? blockPrefix.end : 0;
    let cursor = 0;
    const blocks = item.blocks?.flatMap((block): ChatBlock[] => {
      if (removeStart >= removeEnd || block.type !== 'text') return [block];
      const blockStart = cursor;
      const blockEnd = cursor + block.text.length;
      cursor = blockEnd;
      if (blockEnd <= removeStart || blockStart >= removeEnd) return [block];
      const keepBefore = block.text.slice(0, Math.max(0, removeStart - blockStart));
      const keepAfter = block.text.slice(Math.min(block.text.length, removeEnd - blockStart));
      const body = keepBefore + keepAfter;
      return body ? [{ ...block, text: body }] : [];
    });
    result[i] = { ...item, text: item.text.slice(0, leading.start) + item.text.slice(leading.end), ...(blocks ? { blocks } : {}) };
    break;
  }
  return result;
}
