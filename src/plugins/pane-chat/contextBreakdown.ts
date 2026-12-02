import type { ChatMessage, SessionMetrics } from '../../shared/types';
import type { RuntimeContextAsset } from '../../kernel/shared/types';

export type ContextItem = { name: string; tokens: number };

export type ContextCategory = {
  id: string;
  name: string;
  color: string;
  items: ContextItem[];
  tokens: number;
};

const estimateTokens = (text: string) => Math.ceil(Array.from(text).length / 4);

export const compactTokens = (n: number): string => {
  const safe = Number.isFinite(n) ? Math.max(0, n) : 0;
  if (safe >= 1_000_000) return `${(safe / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (safe >= 1_000) return `${(safe / 1_000).toFixed(safe >= 10_000 ? 0 : 1).replace(/\.0$/, '')}k`;
  return String(Math.round(safe));
};

export const percent = (n: number, total: number): string =>
  total > 0 ? ((Math.max(0, n) / total) * 100).toFixed(1) : '0.0';

export function buildContextBreakdown(
  metrics: SessionMetrics | undefined,
  messages: ChatMessage[],
  assets: readonly RuntimeContextAsset[],
): ContextCategory[] {
  const makeCat = (id: string, name: string, color: string, items: ContextItem[]): ContextCategory => ({
    id,
    name,
    color,
    items,
    tokens: items.reduce((sum, item) => sum + item.tokens, 0),
  });

  const assetItems = (kind: string): ContextItem[] =>
    assets
      .filter((a) => a.enabled && a.kind === kind)
      .map((a) => ({ name: a.name, tokens: Math.max(0, a.promptTokens || 0) }));

  const messagesFor = (role: ChatMessage['role'], fallbackLabel: string): ContextItem[] =>
    messages
      .filter((m) => m.role === role && m.text)
      .map((m, idx) => ({
        name: m.text.replace(/\s+/g, ' ').trim().slice(0, 80) || `${fallbackLabel} ${idx + 1}`,
        tokens: estimateTokens(m.text),
      }));

  const toolResults: ContextItem[] = messages.flatMap((m) =>
    (m.tools || [])
      .filter((t) => Boolean(t.outputPreview))
      .map((t) => ({
        name: t.title || t.name,
        tokens: estimateTokens(t.outputPreview || ''),
      })),
  );

  const rawOthers: ContextCategory[] = [
    makeCat('skills', '스킬', '#eab308', assetItems('skill')),
    makeCat('rules', '규칙', '#94a3b8', assetItems('rule')),
    makeCat('plugins', '플러그인', '#ec4899', assetItems('plugin-bundle')),
    makeCat('user', '사용자 메시지', '#a78bfa', messagesFor('user', '사용자 메시지')),
    makeCat('assistant', '어시스턴트 메시지', '#60a5fa', messagesFor('assistant', '어시스턴트 메시지')),
    makeCat('results', '도구 결과', '#2dd4bf', toolResults),
  ];

  const systemItems: ContextItem[] = [
    ...assetItems('mcp'),
    ...(metrics?.toolDeltas || []).map((t) => ({
      name: `${t.name} (${t.count}회 호출)`,
      tokens: Math.max(0, t.deltaTokens),
    })),
  ];

  const measuredUsed = Math.max(0, metrics?.currentContext || 0);
  const otherRawSum = rawOthers.reduce((sum, c) => sum + c.tokens, 0);

  // 압축 등으로 실측 컨텍스트가 화면에 남은 과거 메시지 추정합보다 작을 경우 실측 사용량에 맞춰 비례 보정
  let scaledOthers = rawOthers;
  if (measuredUsed > 0 && otherRawSum > measuredUsed) {
    const scale = measuredUsed / otherRawSum;
    scaledOthers = rawOthers.map((c) => ({
      ...c,
      tokens: Math.round(c.tokens * scale),
    }));
  }

  const scaledOtherSum = scaledOthers.reduce((sum, c) => sum + c.tokens, 0);
  const residual = Math.max(0, measuredUsed - scaledOtherSum);

  return [
    {
      ...makeCat('system', '시스템 도구·프롬프트', '#4ade80', systemItems),
      tokens: residual,
    },
    ...scaledOthers,
  ];
}

export function buildWaffleCells(
  categories: readonly ContextCategory[],
  limit: number,
  measuredUsed: number,
): string[] {
  if (limit <= 0 || measuredUsed <= 0) return [];
  const targetCells = Math.min(100, Math.max(0, Math.round((measuredUsed / limit) * 100)));
  if (targetCells === 0) return [];

  const totalCatTokens = categories.reduce((sum, c) => sum + Math.max(0, c.tokens), 0);
  if (totalCatTokens <= 0) return [];

  const cells: string[] = [];
  for (const cat of categories) {
    if (cat.tokens <= 0) continue;
    const count = Math.round((cat.tokens / totalCatTokens) * targetCells);
    for (let i = 0; i < count && cells.length < targetCells; i += 1) {
      cells.push(cat.color);
    }
  }
  // 반올림 오차로 모자란 칸은 가장 비중이 큰 카테고리로 채움
  if (cells.length < targetCells) {
    const largest = [...categories].sort((a, b) => b.tokens - a.tokens)[0];
    if (largest && largest.tokens > 0) {
      while (cells.length < targetCells) cells.push(largest.color);
    }
  }
  return cells.slice(0, 100);
}

export function estimateSessionCostUsd(metrics: SessionMetrics | undefined): number | null {
  if (!metrics) return null;
  const input = metrics.totalInputTokens ?? metrics.lastInputTokens ?? 0;
  const output = metrics.totalOutputTokens ?? metrics.lastTurnOutput ?? 0;
  const read = metrics.totalCacheRead ?? metrics.lastCacheRead ?? 0;
  const write = metrics.totalCacheWrite ?? metrics.lastCacheWrite ?? 0;
  const model = (metrics.model || '').toLowerCase();

  // USD per 1M tokens: [input, output, cacheRead, cacheWrite]
  let rates: [number, number, number, number] | null = null;
  if (model.includes('opus')) rates = [15, 75, 1.5, 18.75];
  else if (model.includes('sonnet')) rates = [3, 15, 0.3, 3.75];
  else if (model.includes('haiku')) rates = [0.8, 4, 0.08, 1.0];
  else if (model.includes('gemini') && model.includes('flash')) rates = [0.3, 2.5, 0.03, 0.3];
  else if (model.includes('gemini') && model.includes('pro')) rates = [1.25, 10, 0.125, 1.25];
  else if (model.includes('gpt-5') || model.includes('codex')) rates = [1.25, 10, 0.125, 0];

  if (!rates) return null;
  return (input * rates[0] + output * rates[1] + read * rates[2] + write * rates[3]) / 1_000_000;
}
