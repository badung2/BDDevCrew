import { canonicalSessionCwd } from '../sessionCwd';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AccountQuotaSnapshot,
  ChatBlock,
  ChatMessage,
  SessionMetrics,
  SessionSummary,
  ToolCallItem,
} from '../../../src/shared/types';
import { advanceClaudeBlock, claudeTextBlock, claudeTurnId, ClaudeResponse } from '../../../src/shared/claudeResponse';
import { safeTruncateUtf16 } from '../../../src/shared/agentProtocol';
import { resolveClaudeConfigDir } from './env';
import { projectPathContains } from '../../../src/shared/projectProtocol';

interface ClaudeSessionEntry {
  sessionId: string;
  filePath: string;
  cwd: string;
  title: string;
  updatedAt: number;
  model: string;
  currentContext: number;
}

function inferClaudeContextWindow(model: string): number {
  const m = model.toLowerCase();
  if (m.includes('[1m]') || m.includes('1m') || m.includes('opus-5') || m.includes('sonnet-5') || m.includes('opus-4-6') || m.includes('sonnet-4-6')) {
    return 1_000_000;
  }
  return 200_000;
}

function summarizeToolInput(name: string, input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const o = input as Record<string, unknown>;
  const cand =
    o.command ??
    o.file_path ??
    o.path ??
    o.pattern ??
    o.query ??
    o.url ??
    o.description ??
    '';
  const s = String(cand).replace(/\s+/g, ' ').trim();
  if (!s) return name;
  if (s.includes('/') && !s.includes(' ')) return path.basename(s);
  return safeTruncateUtf16(s, 64);
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (obj.type === 'text' && typeof obj.text === 'string') {
      parts.push(obj.text);
    }
  }
  return parts.join('\n').trim();
}

function readHeadAndTailSummary(filePath: string): {
  title: string;
  cwd: string;
  model: string;
  currentContext: number;
  latestUserRequestAt?: number;
  latestAssistantResponseAt?: number;
} {
  let title = '';
  let cwd = '';
  let model = '';
  let currentContext = 0;
  let latestUserRequestAt: number | undefined;
  let latestAssistantResponseAt: number | undefined;

  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const st = fs.fstatSync(fd);
    // Claude can emit large attachment/skill records before the actual first user turn.
    // Walk complete JSONL records in bounded chunks instead of treating a 32 KiB prefix as the transcript.
    const chunk = Buffer.alloc(64 * 1024);
    const scanEnd = Math.min(st.size, 8 * 1024 * 1024);
    const maxLine = 1024 * 1024;
    let remainder = Buffer.alloc(0);
    let skipLine = false;
    const inspect = (line: Buffer) => {
      try {
        const obj = JSON.parse(line.toString('utf8')) as Record<string, unknown>;
        if (!cwd && typeof obj.cwd === 'string' && obj.cwd) cwd = obj.cwd;
        if (obj.type !== 'user' || obj.isMeta || obj.isSidechain || title) return;
        const msg = obj.message as Record<string, unknown> | undefined;
        const txt = extractTextFromContent(msg?.content).replace(/\s+/g, ' ').trim();
        if (txt && !txt.startsWith('<local-command') && !txt.startsWith('<command-name>') && !txt.startsWith('<system-reminder>')) {
          title = safeTruncateUtf16(txt, 48);
        } else if (!txt && Array.isArray(msg?.content) && msg.content.some((it) => it?.type === 'image')) {
          title = '이미지';
        }
      } catch { /* partial, invalid, or non-message record */ }
    };
    for (let offset = 0; offset < scanEnd && !(title && cwd);) {
      const read = fs.readSync(fd, chunk, 0, Math.min(chunk.length, scanEnd - offset), offset);
      if (!read) break;
      offset += read;
      for (let start = 0; start < read && !(title && cwd);) {
        const newline = chunk.indexOf(10, start);
        const complete = newline >= 0 && newline < read;
        const end = complete ? newline : read;
        if (!skipLine) {
          const piece = chunk.subarray(start, end);
          if (remainder.length + piece.length > maxLine) skipLine = true;
          else remainder = Buffer.concat([remainder, piece]);
        }
        if (complete) {
          if (!skipLine) inspect(remainder);
          remainder = Buffer.alloc(0);
          skipLine = false;
        }
        start = end + 1;
      }
      if (offset === st.size && !skipLine && remainder.length && !(title && cwd)) inspect(remainder);
    }

    const tailLen = Math.min(st.size, 65_536);
    const tailBuf = Buffer.alloc(tailLen);
    fs.readSync(fd, tailBuf, 0, tailLen, Math.max(0, st.size - tailLen));
    let customTitleFound = false;
    for (const line of tailBuf.toString('utf8').split('\n').reverse()) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        if (!cwd && typeof obj.cwd === 'string' && obj.cwd) cwd = obj.cwd;
        if (!customTitleFound && obj.type === 'custom-title' && typeof obj.customTitle === 'string' && obj.customTitle.trim()) {
          title = obj.customTitle.trim();
          customTitleFound = true;
        }
        if (latestUserRequestAt === undefined && obj.type === 'user' && !obj.isMeta && !obj.isSidechain &&
          typeof obj.timestamp === 'string') {
          const msg = obj.message as Record<string, unknown> | undefined;
          const txt = extractTextFromContent(msg?.content);
          const image = Array.isArray(msg?.content) && msg.content.some((item) => item?.type === 'image');
          if ((image || txt) && !txt.startsWith('<local-command') && !txt.startsWith('<command-name>') &&
            !txt.startsWith('<system-reminder>')) {
            const time = Date.parse(obj.timestamp);
            if (Number.isFinite(time)) latestUserRequestAt = time;
          }
        }
        if (obj.type === 'assistant') {
          const msg = obj.message as Record<string, unknown> | undefined;
          const m = typeof msg?.model === 'string' ? msg.model : '';
          if (m && m !== '<synthetic>') {
            if (latestAssistantResponseAt === undefined && !obj.isMeta && !obj.isSidechain &&
              typeof obj.timestamp === 'string' && extractTextFromContent(msg?.content).trim()) {
              const time = Date.parse(obj.timestamp);
              if (Number.isFinite(time)) latestAssistantResponseAt = time;
            }
            if (!model) model = m;
            const u = msg?.usage as Record<string, unknown> | undefined;
            if (u && !currentContext) {
              const inp =
                Number(u.input_tokens || 0) +
                Number(u.cache_creation_input_tokens || 0) +
                Number(u.cache_read_input_tokens || 0);
              if (inp > 0) currentContext = inp + Number(u.output_tokens || 0);
            }
          }
        }
        if (model && currentContext > 0 && latestUserRequestAt !== undefined && latestAssistantResponseAt !== undefined) break;
      } catch {
        // ignore partial line
      }
    }
  } catch {
    // ignore unreadable file
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }

  return { title, cwd, model, currentContext, latestUserRequestAt, latestAssistantResponseAt };
}

export function findClaudeTranscriptPath(sessionId: string, configDir?: string): string | null {
  if (!sessionId) return null;
  const projectsRoot = path.join(resolveClaudeConfigDir(configDir), 'projects');
  if (!fs.existsSync(projectsRoot)) return null;
  try {
    for (const proj of fs.readdirSync(projectsRoot)) {
      const candidate = path.join(projectsRoot, proj, `${sessionId}.jsonl`);
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    // ignore
  }
  return null;
}

const summaryCache = new Map<string, { mtimeMs: number; size: number; data: ReturnType<typeof readHeadAndTailSummary> }>();

export function listRecentClaudeSessions(limit = 30, configDir?: string, projectRoots?: readonly string[]): SessionSummary[] {
  const projectsRoot = path.join(resolveClaudeConfigDir(configDir), 'projects');
  if (!fs.existsSync(projectsRoot)) return [];

  const files: Array<{ sessionId: string; filePath: string; mtimeMs: number; size: number }> = [];
  try {
    for (const proj of fs.readdirSync(projectsRoot)) {
      if (proj.startsWith('.')) continue;
      const projDir = path.join(projectsRoot, proj);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(projDir);
      } catch {
        continue;
      }
      if (!stat.isDirectory()) continue;
      let entries: string[];
      try {
        entries = fs.readdirSync(projDir);
      } catch {
        continue;
      }
      for (const f of entries) {
        if (!f.endsWith('.jsonl')) continue;
        const full = path.join(projDir, f);
        try {
          const fst = fs.statSync(full);
          if (!fst.isFile() || fst.size < 20) continue;
          files.push({
            sessionId: f.slice(0, -'.jsonl'.length),
            filePath: full,
            mtimeMs: fst.mtimeMs,
            size: fst.size,
          });
        } catch {
          // ignore
        }
      }
    }
  } catch {
    return [];
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const seenIds = new Set<string>();
  const out: SessionSummary[] = [];

  for (const item of projectRoots ? files : files.slice(0, Math.min(limit * 3, 180))) {
    if (seenIds.has(item.sessionId)) continue;
    const cached = summaryCache.get(item.filePath);
    const summary = cached?.mtimeMs === item.mtimeMs && cached.size === item.size ? cached.data : readHeadAndTailSummary(item.filePath);
    if (summary !== cached?.data) {
      if (summaryCache.size >= 4096) summaryCache.delete(summaryCache.keys().next().value!);
      summaryCache.set(item.filePath, { mtimeMs: item.mtimeMs, size: item.size, data: summary });
    }
    const cwd = canonicalSessionCwd(summary.cwd) || '';
    if (projectRoots && (!cwd || !projectRoots.some((root) => projectPathContains(root, cwd)))) continue;
    if (!summary.title && (!projectRoots || summary.latestUserRequestAt === undefined)) continue;
    // Skip internal scratchpad / temp probe sessions
    if (summary.cwd.includes('/private/tmp/') || summary.cwd.includes('/var/folders/')) continue;
    seenIds.add(item.sessionId);
    const entry: ClaudeSessionEntry = {
      sessionId: item.sessionId,
      filePath: item.filePath,
      cwd,
      title: summary.title || '이름 없는 Claude 세션',
      updatedAt: item.mtimeMs,
      model: summary.model || 'claude',
      currentContext: summary.currentContext,
    };
    out.push({
      adapterId: 'agent-claude',
      conversationId: entry.sessionId,
      ...(projectRoots ? { transcriptPath: entry.filePath } : {}),
      source: 'cli',
      title: entry.title,
      projectId: entry.cwd || 'claude',
      projectLabel: entry.cwd ? path.basename(entry.cwd).normalize('NFC') : 'Claude',
      cwd: entry.cwd || undefined,
      updatedAt: entry.updatedAt,
      currentContext: entry.currentContext,
      model: entry.model,
      latestUserRequestAt: summary.latestUserRequestAt,
      latestAssistantResponseAt: summary.latestAssistantResponseAt,
    });
  }

  out.sort((a, b) => (b.latestUserRequestAt ?? b.updatedAt) - (a.latestUserRequestAt ?? a.updatedAt));
  return projectRoots ? out : out.slice(0, limit);
}

export function loadClaudeTranscript(
  sessionId: string,
  quotaSnapshot?: AccountQuotaSnapshot,
  configDir?: string,
  indexedPath?: string,
): { messages: ChatMessage[]; metrics: SessionMetrics | null } {
  let filePath: string | null = null;
  if (indexedPath && path.basename(indexedPath) === sessionId + '.jsonl') {
    try {
      const root = fs.realpathSync.native(path.join(resolveClaudeConfigDir(configDir), 'projects'));
      const candidate = fs.realpathSync.native(indexedPath);
      if (projectPathContains(root, candidate) && fs.statSync(candidate).isFile()) filePath = candidate;
    } catch { /* Fall back to the native lookup. */ }
  }
  filePath ??= findClaudeTranscriptPath(sessionId, configDir);
  if (!filePath) return { messages: [], metrics: null };

  let raw = '';
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return { messages: [], metrics: null };
  }

  const messages: ChatMessage[] = [];
  const responses = new Map<string, ClaudeResponse>();
  const seenRecords = new Set<string>();
  const seenUsage = new Set<string>();
  const textBlocks = new Map<string, Extract<ChatBlock, { type: 'text' | 'thinking' }>>();
  let providerTurnId: string | undefined;
  let recordOrdinal = 0;
  const toolIndex = new Map<string, ToolCallItem>();
  let latestModel = '';
  let invocations = 0;
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let totalDirectInput = 0;
  let totalCacheWrite = 0;
  let latestCacheWrite = 0;
  let latestCtx = 0;
  let latestInput = 0;
  let latestCacheRead = 0;
  let latestCallAt: number | null = null;
  let lastTurnTokens = 0;
  let lastTurnOutput = 0;

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (obj.isSidechain === true) continue;
    const ts = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : Date.now();
    const safeTs = Number.isNaN(ts) ? Date.now() : ts;

    if (obj.type === 'user' && !obj.isMeta) {
      const msg = obj.message as Record<string, unknown> | undefined;
      const content = msg?.content;

      // Match tool_result blocks back to prior tool calls
      if (Array.isArray(content)) {
        let hasNonToolText = false;
        for (const item of content) {
          if (!item || typeof item !== 'object') continue;
          const b = item as Record<string, unknown>;
          if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
            const target = toolIndex.get(b.tool_use_id);
            if (target) {
              const resTxt =
                typeof b.content === 'string'
                  ? b.content
                  : extractTextFromContent(b.content);
              target.outputPreview = safeTruncateUtf16(resTxt, 600);
              target.status = b.is_error === true ? 'error' : 'done';
              target.endedAt = safeTs;
            }
          } else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
            hasNonToolText = true;
          }
        }
        if (!hasNonToolText) continue;
      }

      const txt = extractTextFromContent(content).trim();
      if (!txt || txt.startsWith('<local-command-stdout>')) continue;
      providerTurnId = claudeTurnId(obj.uuid);
      messages.push({
        providerTurnId,
        id: String(obj.uuid || `u-${messages.length}`),
        role: 'user',
        text: txt,
        createdAt: safeTs,
      });
    } else if (obj.type === 'assistant') {
      const msg = obj.message as Record<string, unknown> | undefined;
      const model = typeof msg?.model === 'string' ? msg.model : '';
      if (model === '<synthetic>') continue;
      if (model) latestModel = model;
      if (typeof obj.uuid === 'string') {
        if (seenRecords.has(obj.uuid)) continue;
        seenRecords.add(obj.uuid);
      }
      const id = typeof msg?.id === 'string' && msg.id ? msg.id : String(obj.uuid || 'legacy-' + ++recordOrdinal);
      let response = responses.get(id);
      if (!response) responses.set(id, response = new ClaudeResponse(id));
      providerTurnId = claudeTurnId(obj.user_message_uuid) ?? providerTurnId;

      const u = msg?.usage as Record<string, unknown> | undefined;
      if (u && !seenUsage.has(id)) {
        const inp = Number(u.input_tokens || 0);
        const cw = Number(u.cache_creation_input_tokens || 0);
        const cr = Number(u.cache_read_input_tokens || 0);
        const out = Number(u.output_tokens || 0);
        const ctx = inp + cw + cr;
        if (ctx > 0) {
          seenUsage.add(id);
          invocations += 1;
          totalInput += inp + cw;
          totalDirectInput += inp;
          totalCacheWrite += cw;
          totalCacheRead += cr;
          totalOutput += out;
          latestCtx = ctx + out;
          latestInput = inp + cw;
          latestCacheRead = cr;
          latestCacheWrite = cw;
          latestCallAt = safeTs;
          lastTurnTokens = inp + cw + out;
          lastTurnOutput = out;
        }
      }

      const content = Array.isArray(msg?.content) ? (msg.content as Array<Record<string, unknown>>) : [];
      const blocks: ChatBlock[] = [];
      const tools: ToolCallItem[] = [];
      // Native JSONL can stamp end_turn on multiple single-block rows of the
      // same response. Without raw stream indices, preserve distinct row UUIDs.
      const slots = response.confirm(content);
      for (const [i, b] of content.entries()) {
        const slot = slots[i];
        const value = claudeTextBlock(b);
        if (value) {
          if (!slot || !advanceClaudeBlock(slot, value.text)) continue;
          const prev = textBlocks.get(slot.id);
          if (prev) {
            prev.text = slot.text;
            prev.sourceEndOffset = slot.text.length;
            continue;
          }
          const block = { id: slot.id, text: slot.text, sourceEndOffset: slot.text.length };
          const saved = value.kind === 'thinking'
            ? { ...block, type: 'thinking' as const, startedAt: safeTs, endedAt: safeTs }
            : { ...block, type: 'text' as const };
          textBlocks.set(slot.id, saved);
          blocks.push(saved);
        } else if (b.type === 'tool_use') {
          const id = String(b.id || `tc-${safeTs}-${blocks.length}`);
          if (toolIndex.has(id)) continue;
          const name = String(b.name || 'tool');
          const item: ToolCallItem = {
            id,
            name,
            argsSummary: summarizeToolInput(name, b.input),
            status: 'done',
            startedAt: safeTs,
            endedAt: safeTs,
          };
          toolIndex.set(id, item);
          tools.push(item);
          blocks.push({ id: `tb-${id}`, type: 'tool', tool: item });
        }
      }

      if (blocks.length === 0) continue;
      const prev = messages[messages.length - 1];
      const turnId = providerTurnId;
      if (prev?.role === 'assistant' && prev.providerTurnId === turnId) {
        prev.blocks = [...(prev.blocks || []), ...blocks];
        prev.tools = [...(prev.tools || []), ...tools];
        prev.endedAt = safeTs;
      } else {
        messages.push({
          id: String(obj.uuid || `a-${messages.length}`),
          role: 'assistant',
          providerTurnId: turnId,
          text: '',
          tools: tools.length > 0 ? tools : undefined,
          blocks,
          createdAt: safeTs,
          endedAt: safeTs,
        });
      }
    }
  }

  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    message.text = message.blocks?.flatMap((block) => block.type === 'text' ? [block.text] : []).join('\n\n') ?? '';
    message.thinking = message.blocks?.flatMap((block) => block.type === 'thinking' ? [block.text] : []).join('') || undefined;
  }

  const contextWindow = inferClaudeContextWindow(latestModel || 'claude');
  const usedPct = contextWindow > 0 ? Number(((latestCtx / contextWindow) * 100).toFixed(1)) : 0;
  const denom = latestInput + latestCacheRead;
  const lastCacheHitPct = denom > 0 ? Number(((latestCacheRead / denom) * 100).toFixed(1)) : 0;
  const totalDenom = totalInput + totalCacheRead;
  const overallCacheHitPct = totalDenom > 0 ? Number(((totalCacheRead / totalDenom) * 100).toFixed(1)) : 0;
  const quota = quotaSnapshot || { buckets: [], updatedAt: null };

  const metrics: SessionMetrics = {
    conversationId: sessionId,
    model: latestModel || 'claude',
    invocations,
    currentContext: latestCtx,
    contextWindow,
    usedPct,
    lastCacheRead: latestCacheRead,
    lastInputTokens: latestInput,
    lastCacheHitPct,
    lastCallAt: latestCallAt,
    lastTurnTokens,
    lastTurnCalls: Math.max(1, invocations > 0 ? 1 : 0),
    lastTurnOutput,
    tokPerSec: null,
    sessionCumulative: totalInput + totalOutput,
    overallCacheHitPct,
    totalInputTokens: totalDirectInput,
    totalOutputTokens: totalOutput,
    totalCacheRead,
    totalCacheWrite,
    lastCacheWrite: latestCacheWrite,
    toolDeltas: [],
    recentTurns: [],
    quotaBuckets: quota.buckets,
    quotaUpdatedAt: quota.updatedAt,
  };

  return { messages: messages.slice(-80), metrics };
}
