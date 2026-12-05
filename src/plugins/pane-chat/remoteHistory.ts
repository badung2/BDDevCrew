import { parseA2uiActionPrompt, stripA2uiPromptPrefix } from '../../shared/a2ui';
import { addClaudeRange, claudeBlockRanges, claudeRangeFields, isClaudeTurnId } from '../../shared/claudeResponse';
import { isAgyTurnId } from '../../shared/agyTurnKey';
import type { ChatBlock, ChatMessage } from '../../shared/types';

const delegationNoticeStart = /^\[작업 규칙 · 위임 모드 변경 알림\]\r?\n이전 턴의 작업 규칙과 위임 모드는 무시하고, 지금 턴부터 아래 새로운 지침으로 완전히 덮어써서 작업하세요\.\r?\n\r?\n/;
const delegationAgentsSection = /(?:^|\r?\n\r?\n---\r?\n\r?\n)# 사용 가능한 서브에이전트 \(Available Agents\)\r?\n\r?\n/;
const delegationNoticeEnd = /\r?\n\r?\n---(?:\r?\n\r?\n|\r?\n?$)/;
const botPersonaHeading = /\r?\n\r?\n## (?:IDENTITY|SOUL|MEMORY|HEARTBEAT)\.md(?=\r?\n)/g;
const taskNotificationStart = /^<task-notification(?:\s+origin="[^"]*")?>/;
const leadingAttachmentRefs = /^(?:\[첨부 파일: [^\r\n]*\]\r?\n)+(?:\r?\n)?/;

function delegationBody(tail: string): string | undefined {
  const firstEnd = delegationNoticeEnd.exec(tail);
  if (!firstEnd) return undefined;
  const firstBody = tail.slice(firstEnd.index + firstEnd[0].length);
  const headings = [...tail.matchAll(botPersonaHeading)];
  if (!headings.length || headings[0].index >= firstEnd.index) return firstBody;

  // Bot homes append named persona files after the agent list. Their Markdown
  // can include dividers; skip sections that are still part of those files.
  const lastHeading = headings.at(-1)!;
  const ends = new RegExp(delegationNoticeEnd.source, 'g');
  ends.lastIndex = lastHeading.index + lastHeading[0].length;
  let fallback: string | undefined;
  for (let end = ends.exec(tail); end; end = ends.exec(tail)) {
    const body = tail.slice(ends.lastIndex);
    fallback ??= body;
    if (stripA2uiPromptPrefix(body) !== body ||
        (taskNotificationStart.test(body) && body.trimEnd().endsWith('</task-notification>'))) return body;
  }
  // Legacy plain text has no explicit marker; preserve any later user dividers.
  return fallback ?? firstBody;
}

export function stripInternalUserPrefixes(raw: string): string {
  const plain = stripA2uiPromptPrefix(raw);
  // Some providers prepend attachment references outside the daemon's notice.
  const attachments = leadingAttachmentRefs.exec(plain)?.[0] ?? '';
  const prompt = plain.slice(attachments.length);
  const framed = /^\[lead-instructions lines=([1-9]\d*)\]\r?\n/.exec(prompt);
  if (framed) {
    const lines = /[^\r\n]*(?:\r\n|\r|\n)/y;
    lines.lastIndex = framed[0].length;
    for (let i = 0; i < Number(framed[1]); i++) {
      if (!lines.test(prompt)) return plain;
    }
    const body = /^\r?\n---\r?\n\r?\n/.exec(prompt.slice(lines.lastIndex));
    if (!body) return plain;
    const visible = stripA2uiPromptPrefix(prompt.slice(lines.lastIndex + body[0].length));
    return visible ? attachments + visible : attachments.trimEnd();
  }
  const start = delegationNoticeStart.exec(prompt);
  if (!start) return plain;

  // The workflow itself contains separators. Only look for the closing one after the agent list heading.
  const rules = prompt.slice(start[0].length);
  const agents = delegationAgentsSection.exec(rules);
  if (!agents) return plain;
  const tail = rules.slice(agents.index + agents[0].length);
  const userBody = delegationBody(tail);
  if (userBody === undefined) return plain;
  const body = stripA2uiPromptPrefix(userBody);
  return body ? attachments + body : attachments.trimEnd();
}

export interface ParsedTaskNotification {
  origin?: string;
  taskId: string;
  tag: string;
  agent: string;
  status: string;
  userInstruction?: string;
  summary?: string;
  result?: string;
}

export function parseTaskNotifications(text: string): ParsedTaskNotification[] | null {
  if (!text || !text.includes('<task-notification')) return null;
  const blockRe = /<task-notification(?:\s+origin="([^"]*)")?>([\s\S]*?)<\/task-notification>(?=\s*(?:<task-notification(?:\s+origin="[^"]*")?>|$))/g;
  const items: ParsedTaskNotification[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  const readTag = (body: string, name: string): string | undefined => {
    const m = body.match(new RegExp(`<${name}${name === 'result' ? '(?:\\s+[\\w-]+="[^"<>]*")*\\s*' : ''}>([\\s\\S]*?)<\\/${name}>`));
    return m ? m[1].trim() : undefined;
  };
  while ((match = blockRe.exec(text)) !== null) {
    if (text.slice(cursor, match.index).trim()) return null;
    const body = match[2] || '';
    const taskId = readTag(body, 'task-id') || '';
    const tag = readTag(body, 'tag') || '';
    const agent = readTag(body, 'agent');
    const status = readTag(body, 'status');
    const userInstruction = readTag(body, 'user-instruction');
    const summary = readTag(body, 'summary');
    const result = readTag(body, 'result');
    if (!taskId || !agent || !status) return null;
    items.push({
      origin: match[1] || undefined,
      taskId,
      tag,
      agent: agent || 'subagent',
      status: status || 'done',
      userInstruction,
      summary,
      result,
    });
    cursor = blockRe.lastIndex;
  }
  if (items.length === 0 || text.slice(cursor).trim()) return null;
  return items;
}

export function isTaskNotificationMessage(message: ChatMessage): boolean {
  if (message.role !== 'user' || message.images?.length) return false;
  if (typeof message.taskNotification === 'boolean') return message.taskNotification;
  return parseTaskNotifications(stripInternalUserPrefixes(message.text)) !== null;
}

export function getUserTurnEntry(message: ChatMessage): { id: string; text: string } | null {
  if (message.role !== 'user') return null;
  const visibleText = stripInternalUserPrefixes(message.text);
  if (visibleText !== message.text && !visibleText.trim() && !message.images?.length) return null;
  if (isTaskNotificationMessage(message)) return null;
  const a2uiAction = parseA2uiActionPrompt(visibleText);
  return { id: message.id, text: a2uiAction ? a2uiAction.action.name : visibleText };
}

export function sanitizeChatHistory(history: ChatMessage[]): ChatMessage[] {
  return history.flatMap((message) => {
    if (message.role !== 'user') return [message];
    const text = stripInternalUserPrefixes(message.text);
    if (text === message.text) return [message];
    if (!text.trim() && !message.images?.length) return [];
    return [{ ...message, text }];
  });
}

function comparableText(message: ChatMessage): string {
  if (message.role !== 'user' || !message.text.trimStart().startsWith('<task-notification')) return message.text;
  // Some native transcripts normalize the envelope's line endings or batch separators.
  return message.text.trim().replace(/\r\n/g, '\n')
    .replace(/<\/task-notification>\s*(?=<task-notification[\s>])/g, '</task-notification>\n\n');
}

const historyMatchWindowMs = 120000;

function userBoundaries(messages: ChatMessage[]): Map<ChatMessage, ChatMessage> {
  const boundaries = new Map<ChatMessage, ChatMessage>();
  let user: ChatMessage | undefined;
  for (const message of messages) {
    if (message.role === 'user') user = message;
    if (user) boundaries.set(message, user);
  }
  return boundaries;
}

// AGY joins consecutive planner responses into one saved reply. A completed
// live reply can end at an earlier planner segment. Require a saved text-block
// boundary, not just an arbitrary common prefix within a paragraph.
function hasSavedReplySuffix(saved: ChatMessage, liveText: string, savedReply: string): boolean {
  if (!liveText || !savedReply.startsWith(liveText + '\n\n')) return false;
  let prefix = '';
  for (const block of saved.blocks ?? []) {
    if (block.type !== 'text' || !block.text.trim()) continue;
    prefix += (prefix ? '\n\n' : '') + block.text.trim();
    if (prefix.length >= liveText.length) return prefix === liveText;
  }
  return false;
}

export function mergeClaudeReply(live: ChatMessage, saved: ChatMessage, running: boolean): ChatMessage {
  if (!saved.blocks?.length) return live;
  if (!live.blocks?.length && (live.text || live.thinking) &&
      (live.text.length > saved.text.length || (running && live.streaming))) return live;
  const liveBlocks = new Map((live.blocks ?? []).map((b) => [b.id, b]));
  const savedToolIds = new Set((saved.tools ?? []).map((t) => t.id));
  const blocks: ChatBlock[] = saved.blocks.map((block) => {
    const previous = liveBlocks.get(block.id);
    liveBlocks.delete(block.id);
    if ((block.type === 'text' || block.type === 'thinking') && previous?.type === block.type) {
      const ranges = claudeBlockRanges(previous).reduce(addClaudeRange, claudeBlockRanges(block));
      const fields = claudeRangeFields(ranges);
      if (block.type === 'thinking' && previous.type === 'thinking') return { ...block, ...fields,
        startedAt: previous.startedAt, endedAt: previous.endedAt ?? block.endedAt };
      return { ...block, ...fields };
    }
    return block;
  });
  blocks.push(...[...liveBlocks.values()].filter((block) => block.type !== 'tool' || !savedToolIds.has(block.tool.id)));
  const streaming = running && Boolean(live.streaming || saved.streaming);
  return { ...live, ...saved, id: live.id, blocks, streaming, createdAt: live.createdAt,
    endedAt: streaming ? undefined : Math.max(live.endedAt ?? 0, saved.endedAt ?? 0) || undefined,
    text: blocks.flatMap((b) => b.type === 'text' ? [b.text] : []).join('\n\n'),
    thinking: blocks.flatMap((b) => b.type === 'thinking' ? [b.text] : []).join('') || undefined,
    tools: [...(saved.tools ?? []), ...(live.tools ?? []).filter((t) => !savedToolIds.has(t.id))] };
}

export function mergeRemoteHistory(rawLocal: ChatMessage[], rawHistory: ChatMessage[], running = false): ChatMessage[] {
  const local = sanitizeChatHistory(rawLocal);
  const history = sanitizeChatHistory(rawHistory);
  if (!local.length) return history;
  if (!history.length) return local;
  const localById = new Map(local.map((message) => [message.id, message]));
  const localByTurn = new Map<string, ChatMessage>();
  for (const message of local) {
    if (message.role !== 'assistant' || !message.providerTurnId) continue;
    const previous = localByTurn.get(message.providerTurnId);
    if (!previous?.streaming || message.streaming) localByTurn.set(message.providerTurnId, message);
  }
  const localUsersByTurn = new Map(local.flatMap((message) =>
    message.role === 'user' && message.providerTurnId ? [[message.providerTurnId, message] as const] : []));
  const savedAgyTurns = new Set(history.flatMap((m) => isAgyTurnId(m.providerTurnId) ? [JSON.stringify([m.role, m.providerTurnId])] : []));
  const savedAgyMessageIds = new Map(history.filter((m) => isAgyTurnId(m.providerTurnId)).map((m) => [m.id, m.role]));
  const hasSavedAgyCopy = (m: ChatMessage) => m.providerTurnId
    ? isAgyTurnId(m.providerTurnId) && savedAgyTurns.has(JSON.stringify([m.role, m.providerTurnId]))
    : savedAgyMessageIds.get(m.id) === m.role;
  const savedClaudeTurns = new Set(history.flatMap((m) => isClaudeTurnId(m.providerTurnId) ? [JSON.stringify([m.role, m.providerTurnId])] : []));
  const hasSavedCopy = (m: ChatMessage) => hasSavedAgyCopy(m) ||
    (isClaudeTurnId(m.providerTurnId) && savedClaudeTurns.has(JSON.stringify([m.role, m.providerTurnId])));
  const represented = new Set<ChatMessage>();
  const recent = local.slice(-256).reverse().map((message) => ({ message, text: comparableText(message) }));
  const localBoundaries = userBoundaries(local);
  const savedBoundaries = userBoundaries(history);
  const savedUsers = history.filter((message) => message.role === 'user');
  const savedUserIds = new Set(savedUsers.map((message) => message.id));
  const localUserOrder = new Map(local.flatMap((message, index) => message.role === 'user' ? [[message, index] as const] : []));
  const matchedUsers = new Map<ChatMessage, ChatMessage>();
  let nextUserIndex = local.length;
  // Pair prompts before replies. Nearest time distinguishes repeats when the transcript lags.
  for (const saved of savedUsers.reverse()) {
    const exact = localById.get(saved.id);
    let user = (saved.providerTurnId ? localUsersByTurn.get(saved.providerTurnId) : undefined) ??
      (exact?.role === 'user' && (!saved.providerTurnId || !exact.providerTurnId || saved.providerTurnId === exact.providerTurnId) ? exact : undefined);
    if (!user && !isAgyTurnId(saved.providerTurnId)) {
      let bestGap = historyMatchWindowMs;
      const savedText = comparableText(saved);
      for (const { message, text } of recent) {
        const index = localUserOrder.get(message);
        if (message.providerTurnId && saved.providerTurnId && message.providerTurnId !== saved.providerTurnId) continue;
        if (index === undefined || index >= nextUserIndex || savedUserIds.has(message.id) || text !== savedText) continue;
        const gap = Math.abs(message.createdAt - saved.createdAt);
        if (gap <= bestGap) {
          bestGap = gap;
          user = message;
        }
      }
    }
    if (user) {
      matchedUsers.set(saved, user);
      nextUserIndex = localUserOrder.get(user)!;
    }
  }
  // Reserve strong matches before reverse traversal can consume them via a
  // weaker match. Resolve message IDs before provider-turn IDs and claim once.
  const exactMatches = new Map<ChatMessage, ChatMessage>();
  const reserved = new Set<ChatMessage>();
  for (const saved of history) {
    if (saved.role === 'user') continue;
    const exact = localById.get(saved.id);
    if (exact?.role !== saved.role || reserved.has(exact) || isAgyTurnId(saved.providerTurnId) ||
        (exact.providerTurnId && saved.providerTurnId && exact.providerTurnId !== saved.providerTurnId)) continue;
    exactMatches.set(saved, exact);
    reserved.add(exact);
  }
  for (const saved of history) {
    if (saved.role !== 'assistant' || !saved.providerTurnId || exactMatches.has(saved)) continue;
    const exact = localByTurn.get(saved.providerTurnId);
    if (!exact || reserved.has(exact)) continue;
    exactMatches.set(saved, exact);
    reserved.add(exact);
  }
  // A previous SQLite snapshot can carry the same message ID without a key.
  // Prefer the keyed live match, then allow that exact legacy ID as fallback.
  for (const saved of history) {
    if (saved.role !== 'assistant' || !isAgyTurnId(saved.providerTurnId) || exactMatches.has(saved)) continue;
    const exact = localById.get(saved.id);
    if (exact?.role !== 'assistant' || exact.providerTurnId || reserved.has(exact)) continue;
    exactMatches.set(saved, exact);
    reserved.add(exact);
  }
  const available = (message: ChatMessage, saved: ChatMessage) =>
    !reserved.has(message) && !represented.has(message) && message.role === saved.role &&
    (!isAgyTurnId(message.providerTurnId) || message.providerTurnId === saved.providerTurnId) &&
    (!message.providerTurnId || !saved.providerTurnId || message.providerTurnId === saved.providerTurnId);

  const localTail = local.at(-1);
  const savedTail = history.at(-1);
  const combined = [...history].reverse().map((saved) => {
    const savedText = comparableText(saved);
    const savedUser = savedBoundaries.get(saved);
    const localUser = savedUser && matchedUsers.get(savedUser);
    const exact = exactMatches.get(saved);
    const liveStreamingMatch = !exact && !isAgyTurnId(saved.providerTurnId) && saved.role === 'assistant' && saved.streaming
      ? [...local].reverse().find((message) => available(message, saved) && message.streaming &&
          (localUser ? localBoundaries.get(message) === localUser : !savedUser && !localBoundaries.has(message)))
      : undefined;
    const existing = saved.role === 'user' ? matchedUsers.get(saved) :
      exact ?? liveStreamingMatch ?? (isAgyTurnId(saved.providerTurnId) ? undefined : recent.find(({ message, text }) => {
        if (!available(message, saved)) return false;
        if (saved.role !== 'assistant') {
          return !message.streaming && text === savedText && Math.abs(message.createdAt - saved.createdAt) <= historyMatchWindowMs;
        }
        if (!localUser || localBoundaries.get(message) !== localUser) return false;
        const liveText = text.trim();
        const savedReply = savedText.trim();
        if (!message.streaming) return liveText === savedReply ||
          (!message.providerTurnId && !saved.providerTurnId && !saved.streaming && saved.endedAt !== undefined &&
            hasSavedReplySuffix(saved, liveText, savedReply));
        return message === localTail && saved === savedTail && !saved.streaming &&
          saved.endedAt !== undefined && !saved.providerTurnId && Boolean(liveText && savedReply) &&
          (savedReply.startsWith(liveText) || liveText.startsWith(savedReply));
      })?.message);
    if (!existing) return saved;
    represented.add(existing);
    if (saved.role === 'assistant' && isClaudeTurnId(saved.providerTurnId) && saved.providerTurnId === existing.providerTurnId) {
      return mergeClaudeReply(existing, saved, running);
    }
    if (saved.role === 'assistant' && isAgyTurnId(saved.providerTurnId) && saved.providerTurnId === existing.providerTurnId) {
      // No finality marker in AGY history. Use the key for identity, not text.
      // Keep the live stream or a reply whose saved snapshot is still partial.
      if (running && existing.streaming && !existing.text && !existing.thinking && !existing.tools?.length) {
        return { ...existing, ...saved, id: existing.id, streaming: true, endedAt: undefined };
      }
      if ((running && existing.streaming) || saved.text.trim().length < existing.text.trim().length ||
          (saved.tools?.length ?? 0) < (existing.tools?.length ?? 0)) return existing;
    }
    const matchesLiveStream = existing.role === 'assistant' && existing.streaming && !saved.streaming &&
      saved.endedAt !== undefined && !saved.providerTurnId;
    // While running, ACP still has to deliver the suffix; once stopped, only the snapshot can restore it.
    const restoreSuffix = matchesLiveStream && !running && saved.text.trim().length > existing.text.trim().length;
    if (matchesLiveStream && !restoreSuffix) return existing;
    if (saved.streaming && existing.streaming) {
      const preferLocal = (existing.text?.length ?? 0) > (saved.text?.length ?? 0)
        || (existing.blocks?.length ?? 0) > (saved.blocks?.length ?? 0);
      const primary = preferLocal ? existing : saved;
      const secondary = preferLocal ? saved : existing;
      return {
        ...secondary, ...primary,
        id: existing.id,
        providerTurnId: saved.providerTurnId ?? existing.providerTurnId,
        streaming: true,
        ...(primary.blocks?.length ? {} : { blocks: secondary.blocks }),
        ...(primary.tools?.length ? {} : { tools: secondary.tools }),
        ...(primary.subagents?.length ? {} : { subagents: secondary.subagents }),
        ...(primary.images?.length ? {} : { images: secondary.images }),
      };
    }
    const keepLiveTiming = saved.role === 'assistant' && saved.createdAt === saved.endedAt &&
      existing.endedAt !== undefined && existing.endedAt > existing.createdAt;
    const liveThinking = keepLiveTiming || restoreSuffix ? existing.blocks?.filter((block) => block.type === 'thinking') : undefined;
    const savedBlocks = restoreSuffix && !saved.blocks?.some((block) => block.type === 'text')
      ? [...(saved.blocks ?? existing.blocks ?? []).filter((block) => block.type !== 'text'),
          { id: saved.id + '-text', type: 'text' as const, text: saved.text }]
      : saved.blocks;
    const blocks = savedBlocks?.length ? savedBlocks.map((block) => {
      if (block.type !== 'thinking' || !liveThinking?.length) return block;
      const index = liveThinking.findIndex((live) => live.text.trim() === block.text.trim());
      if (index === -1) return block;
      const [live] = liveThinking.splice(index, 1);
      return { ...block, startedAt: live.startedAt, endedAt: live.endedAt };
    }) : existing.blocks;
    return {
      ...existing, ...saved, streaming: Boolean(saved.streaming), blocks,
      ...(keepLiveTiming || restoreSuffix ? { createdAt: existing.createdAt, endedAt: existing.endedAt } : {}),
      ...(restoreSuffix ? { id: existing.id, streaming: existing.streaming } : {}),
      ...(saved.tools?.length ? {} : { tools: existing.tools }),
      ...(saved.subagents?.length ? {} : { subagents: existing.subagents }),
      ...(saved.images?.length ? {} : { images: existing.images }),
      ...(saved.taskNotification === undefined && existing.taskNotification !== undefined ? { taskNotification: existing.taskNotification } : {}),
    };
  }).reverse();
  // Keep explicitly distinct replies at the end of their saved user turn,
  // before the next saved user, even when their optimistic clock is older.
  const turnEnds = new Map<ChatMessage, number>();
  const savedTurnIds = new Map<ChatMessage, Set<string>>();
  history.forEach((saved, index) => {
    const savedUser = savedBoundaries.get(saved);
    const localUser = savedUser && matchedUsers.get(savedUser);
    if (!localUser) return;
    turnEnds.set(localUser, index);
    if (saved.role !== 'assistant' || !saved.providerTurnId) return;
    const ids = savedTurnIds.get(localUser) ?? new Set<string>();
    ids.add(saved.providerTurnId);
    savedTurnIds.set(localUser, ids);
  });
  const turnExtras = new Map<number, ChatMessage[]>();
  const placed = new Set<ChatMessage>();
  for (const message of local) {
    if (hasSavedCopy(message) || represented.has(message) || message.role !== 'assistant' || message.streaming || !message.providerTurnId) continue;
    const localUser = localBoundaries.get(message);
    if (!localUser) continue;
    const index = turnEnds.get(localUser);
    const ids = savedTurnIds.get(localUser);
    if (index === undefined || !ids || ids.has(message.providerTurnId)) continue;
    const extras = turnExtras.get(index) ?? [];
    extras.push(message);
    turnExtras.set(index, extras);
    placed.add(message);
  }

  const firstSaved = history.reduce((time, message) => Math.min(time, message.createdAt), Number.POSITIVE_INFINITY);
  const lastSaved = history.reduce((time, message) => Math.max(time, message.createdAt), 0);
  const firstLocalMatch = local.findIndex((message) => represented.has(message));
  const lastLocalMatch = local.reduce((last, message, index) => represented.has(message) ? index : last, -1);
  return [
    // A local reply can share its user's optimistic timestamp. Once the saved
    // history matches a local message, nothing after that anchor is prehistory.
    ...local.filter((message, index) => (firstLocalMatch === -1 || index < firstLocalMatch) &&
      !represented.has(message) && !placed.has(message) && !hasSavedCopy(message) &&
      !message.streaming && message.createdAt < firstSaved),
    ...combined.flatMap((message, index) => [message, ...(turnExtras.get(index) ?? [])]),
    ...local.filter((message, index) =>
      !represented.has(message) && !placed.has(message) &&
      !hasSavedCopy(message) &&
      (message.streaming || isAgyTurnId(message.providerTurnId) ||
        (isClaudeTurnId(message.providerTurnId) && (message.role !== 'assistant' || message.text || message.thinking || message.tools?.length)) ||
        (index > lastLocalMatch && message.createdAt > lastSaved))),
  ];
}

