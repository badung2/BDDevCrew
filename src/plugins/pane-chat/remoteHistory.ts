import { stripA2uiPromptPrefix } from '../../shared/a2ui';
import type { ChatMessage } from '../../shared/types';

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

export function mergeRemoteHistory(rawLocal: ChatMessage[], rawHistory: ChatMessage[]): ChatMessage[] {
  const local = sanitizeChatHistory(rawLocal);
  const history = sanitizeChatHistory(rawHistory);
  if (!local.length) return history;
  if (!history.length) return local;
  const localById = new Map(local.map((message) => [message.id, message]));
  const localByTurn = new Map(local.flatMap((message) =>
    message.role === 'assistant' && message.providerTurnId ? [[message.providerTurnId, message] as const] : []));
  const represented = new Set<ChatMessage>();
  // Transcript and live UI can use different message IDs; pair equal turns from the newest end.
  const recent = local.filter((message) => !message.streaming).slice(-256).reverse()
    .map((message) => ({ message, text: comparableText(message) }));
  const combined = [...history].reverse().map((saved) => {
    const savedText = comparableText(saved);
    const sameTurn = saved.role === 'assistant' && saved.providerTurnId ? localByTurn.get(saved.providerTurnId) : undefined;
    const liveStreamingMatch = saved.role === 'assistant' && saved.streaming
      ? [...local].reverse().find((message) => !represented.has(message) && message.role === 'assistant' && message.streaming)
      : undefined;
    const existing = sameTurn ?? localById.get(saved.id) ?? liveStreamingMatch ?? recent.find(({ message, text }) =>
      !represented.has(message) && message.role === saved.role && text === savedText &&
      (!message.providerTurnId || !saved.providerTurnId || message.providerTurnId === saved.providerTurnId) &&
      Math.abs(message.createdAt - saved.createdAt) <= 120000)?.message;
    if (!existing) return saved;
    represented.add(existing);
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
    return {
      ...existing, ...saved, streaming: Boolean(saved.streaming),
      ...(saved.blocks?.length ? {} : { blocks: existing.blocks }),
      ...(saved.tools?.length ? {} : { tools: existing.tools }),
      ...(saved.subagents?.length ? {} : { subagents: existing.subagents }),
      ...(saved.images?.length ? {} : { images: existing.images }),
    };
  }).reverse();
  const firstSaved = history.reduce((time, message) => Math.min(time, message.createdAt), Number.POSITIVE_INFINITY);
  const lastSaved = history.reduce((time, message) => Math.max(time, message.createdAt), 0);
  const lastLocalMatch = local.reduce((last, message, index) => represented.has(message) ? index : last, -1);
  return [
    ...local.filter((message) => !represented.has(message) && !message.streaming && message.createdAt < firstSaved),
    ...combined,
    ...local.filter((message, index) =>
      !represented.has(message) && (message.streaming || (index > lastLocalMatch && message.createdAt > lastSaved))),
  ];
}

