import { stripA2uiPromptPrefix } from '../../shared/a2ui';
import type { ChatMessage } from '../../shared/types';

export function sanitizeChatHistory(history: ChatMessage[]): ChatMessage[] {
  return history.map((message) => {
    if (message.role !== 'user') return message;
    const text = stripA2uiPromptPrefix(message.text);
    return text === message.text ? message : { ...message, text };
  });
}

export function mergeRemoteHistory(local: ChatMessage[], rawHistory: ChatMessage[]): ChatMessage[] {
  const history = sanitizeChatHistory(rawHistory);
  if (!local.length) return history;
  if (!history.length) return local;
  const localById = new Map(local.map((message) => [message.id, message]));
  const represented = new Set<ChatMessage>();
  // Transcript and live UI can use different message IDs; pair equal turns from the newest end.
  const recent = local.filter((message) => !message.streaming).slice(-256).reverse();
  const combined = [...history].reverse().map((saved) => {
    const existing = localById.get(saved.id) ?? recent.find((message) =>
      !represented.has(message) && message.role === saved.role && message.text === saved.text &&
      Math.abs(message.createdAt - saved.createdAt) <= 120000);
    if (!existing) return saved;
    represented.add(existing);
    return {
      ...existing, ...saved, streaming: false,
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

