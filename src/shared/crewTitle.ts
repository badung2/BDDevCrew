import { stripA2uiPromptPrefix } from './a2ui';
import type { ChatBlock, ChatMessage } from './types';

const LEGACY_CREW_TITLE_DIRECTIVE = '아래 프롬프트를 파악해서 20자 내외의 적절한 제목을 <title>제목</title> 형식으로 먼저 출력해줘';
export const CREW_TITLE_DIRECTIVE = '아래 프롬프트를 파악해 20자 내외의 제목을 <title>제목</title> 형식으로 응답의 맨 앞에 출력하세요. 제목을 출력한 뒤 같은 턴에서 사용자의 실제 요청을 계속 수행하세요. 제목만 출력하고 응답을 종료하지 마세요.';
export const CREW_NEUTRAL_TITLE = '새 채팅';

export function prependCrewTitleDirective(question: string): string {
  return CREW_TITLE_DIRECTIVE + '\n' + question;
}

/** The native SDK can prepend textual attachment references; keep those when hiding Crew's exact directive. */
function splitRecordedQuestion(text: string): { matched: boolean; text: string } {
  const plain = stripA2uiPromptPrefix(text);
  const attachments = /^(?:\[첨부 파일: [^\r\n]*\]\r?\n)+\r?\n?/.exec(plain)?.[0] ?? '';
  const start = plain.slice(attachments.length);
  const directive = [CREW_TITLE_DIRECTIVE, LEGACY_CREW_TITLE_DIRECTIVE].find((value) => start.startsWith(value + '\r\n') || start.startsWith(value + '\n'));
  const prefix = directive ? directive.length + (start.startsWith(directive + '\r\n') ? 2 : 1) : 0;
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

  // Allow optional markdown heading/bold/backtick wrapper around leading <title>...</title>
  const wrapMatch = /^(?:#{1,3}[ \t]+|\*\*|`)/.exec(body);
  const wrapPrefix = wrapMatch ? wrapMatch[0] : '';
  const inner = wrapPrefix ? body.slice(wrapPrefix.length) : body;
  const accepted = /^<title>([^<>\r\n]*)<\/title>(?:\*\*|`|[ \t]*)?/.exec(inner);
  if (accepted && offset <= pendingLimit) {
    const title = accepted[1].trim();
    if (title && Array.from(title).length <= 60 && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(title)) {
      let end = offset + wrapPrefix.length + accepted[0].length;
      const spacing = /^(?:\r?\n){1,2}/.exec(raw.slice(end));
      if (spacing) end += spacing[0].length;
      const start = badge ? offset : 0;
      return { kind: 'title', title, start, end, consumed: end };
    }
    return { kind: 'plain' };
  }
  if (!canWait) return { kind: 'plain' };
  if (open.startsWith(inner) || (!wrapPrefix && /^(?:#{1,3}[ \t]*|\*{1,2}|`)$/.test(body))) return { kind: 'pending' };
  if (!inner.startsWith(open)) return { kind: 'plain' };
  const draft = inner.slice(open.length);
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
    const matched = leading.kind === 'title' && leading.title === savedTitle
      ? { start: leading.start, end: leading.end }
      : (() => { const found = extractStandaloneCrewTitle(item.text); return found && found.title === savedTitle ? { start: found.start, end: found.end } : null; })();
    if (!matched) continue;
    // A provider may save the first assistant string in multiple text blocks (even split across tool calls).
    const allTextBlocks = (item.blocks ?? []).filter((b): b is Extract<ChatBlock, { type: 'text' }> => b.type === 'text').map((b) => b.text);
    const joinedBlocks = allTextBlocks.join('');
    const blockPrefix = readLeadingCrewTitle(joinedBlocks, true);
    const blockMatch = blockPrefix.kind === 'title' && blockPrefix.title === savedTitle
      ? { start: blockPrefix.start, end: blockPrefix.end }
      : (() => { const found = extractStandaloneCrewTitle(joinedBlocks); return found && found.title === savedTitle ? { start: found.start, end: found.end } : null; })();
    const removeStart = blockMatch ? blockMatch.start : 0;
    const removeEnd = blockMatch ? blockMatch.end : 0;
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
      if (!body) return [];
      if (block.sourceEndOffset === undefined) return [{ ...block, text: body }];
      const offset = block.sourceEndOffset - block.text.length;
      const afterStart = block.sourceEndOffset - keepAfter.length;
      return [{ ...block, text: body, sourceEndOffset: keepAfter ? block.sourceEndOffset : offset + keepBefore.length,
        sourceRanges: keepBefore && keepAfter ? [{ start: offset, text: keepBefore }, { start: afterStart, text: keepAfter }] : undefined }];
    });
    result[i] = { ...item, text: item.text.slice(0, matched.start) + item.text.slice(matched.end), ...(blocks ? { blocks } : {}) };
    break;
  }
  return result;
}

/** Extract a standalone <title>...</title> line outside fenced code blocks (e.g. emitted after initial tool calls in turn 1). */
export function extractStandaloneCrewTitle(raw: string): { title: string; start: number; end: number } | null {
  if (!raw.includes('<title>')) return null;
  const lines = raw.split(/(\r?\n)/);
  let inFence = false;
  let pos = 0;
  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i] ?? '';
    const nl = lines[i + 1] ?? '';
    if (/^\s*`{3,}/.test(line)) {
      inFence = !inFence;
    } else if (!inFence) {
      const m = /^[ \t]*(?:#{1,3}[ \t]+|\*\*|`)?<title>([^<>\r\n]*)<\/title>(?:\*\*|`|[ \t]*)?$/.exec(line);
      if (m) {
        const title = m[1].trim();
        if (title && Array.from(title).length <= 60 && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(title)) {
          let end = pos + line.length + nl.length;
          if (lines[i + 2] === '' && lines[i + 3]) end += lines[i + 3].length;
          return { title, start: pos, end };
        }
      }
    }
    pos += line.length + nl.length;
  }
  return null;
}
