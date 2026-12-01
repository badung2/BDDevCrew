import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { crewProfile } from './profile';
import type { ChatMode } from '../src/shared/types';

export interface CrewMcpSessionContext {
  parentSessionId: string;
  parentAdapterId: string;
  cwd: string;
  projectId?: string;
  permissionMode: ChatMode;
  exploreAvailable: boolean;
}

export interface CrewMcpToolHandler {
  handleAgentTool(ctx: CrewMcpSessionContext, args: Record<string, unknown>): Promise<string>;
  handleExploreTool(ctx: CrewMcpSessionContext, args: Record<string, unknown>): Promise<string>;
}

const AGENT_TOOL_DEF = {
  name: 'agent',
  description:
    '워크플로우에 정의된 서브에이전트를 지정된 하네스·모델·추론으로 백그라운드 실행합니다. spawn/send는 즉시 task_id와 tag를 반환하며 완료 시 비동기 <task-notification>으로 자동 회신됩니다. 같은 스코프에는 동일 tag를 재사용하세요. (type: spawn | send | list | status | read | close | cancel | cleanup)',
  inputSchema: {
    type: 'object',
    properties: {
      type: {
        type: 'string',
        enum: ['spawn', 'send', 'list', 'status', 'read', 'close', 'cancel', 'cleanup'],
        description: '실행할 오케스트레이션 액션 (8액션 단일 도구 계약)',
      },
      agent: { type: 'string', description: '워크플로우 서브에이전트 ID (예: worker, heavy-worker, front-worker, reviewer, advisor, security, writer)' },
      tag: { type: 'string', description: '안정적 작업 스코프 식별자 (생략 시 자동 생성, 같은 작업 재요청 시 동일 tag 재사용)' },
      task_id: { type: 'string', description: 'spawn/send에서 반환된 run/task ID' },
      sessionId: { type: 'string', description: '서브에이전트 세션/실행 ID' },
      prompt: { type: 'string', description: 'spawn 브리프: 목표, 완료 기준, 소유 경로, 제약 중심으로 간결히 작성' },
      message: { type: 'string', description: 'send 후속 지시 내용' },
      cwd: { type: 'string', description: '작업 폴더 경로 (기본: 리드 세션 작업 폴더)' },
      context: { type: 'string', description: '추가 문맥' },
      force: { type: 'boolean', description: 'cleanup 시 완료 항목 즉시 정리 여부' },
    },
    required: ['type'],
  },
};

const EXPLORE_TOOL_DEF = {
  name: 'explore',
  description: '읽기 전용 고속 탐색 에이전트(Explore)를 병렬 호출해 코드베이스 위치와 path:line 근거를 조회합니다.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '탐색 질의 (어디에 무엇이 있는지 구체적으로 질문)' },
      cwd: { type: 'string', description: '탐색 기준 디렉터리 (기본: 현재 프로젝트)' },
    },
    required: ['query'],
  },
};

function ensureBridgeScript(profileDir: string): string {
  fs.mkdirSync(profileDir, { recursive: true });
  const bridgePath = path.join(profileDir, 'crew-mcp-bridge.cjs');
  const script = [
    "'use strict';",
    "const http = require('node:http');",
    "const urlStr = process.env.CREW_MCP_URL || '';",
    "const token = process.env.CREW_MCP_TOKEN || '';",
    "if (!urlStr || !token) process.exit(1);",
    "const parsed = new URL(urlStr);",
    "function post(body) {",
    "  return new Promise((resolve, reject) => {",
    "    const buf = Buffer.from(body, 'utf8');",
    "    const req = http.request({ hostname: parsed.hostname, port: parsed.port, path: parsed.pathname, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': buf.length, 'Authorization': 'Bearer ' + token } }, (res) => {",
    "      const chunks = []; res.on('data', (c) => chunks.push(c));",
    "      res.on('end', () => resolve({ status: res.statusCode || 500, body: Buffer.concat(chunks).toString('utf8') }));",
    "    });",
    "    req.on('error', reject); req.write(buf); req.end();",
    "  });",
    "}",
    "let mode = 'ndjson';",
    "let buf = Buffer.alloc(0);",
    "function writeMsg(text) {",
    "  if (!text) return;",
    "  if (mode === 'lsp') { const b = Buffer.from(text, 'utf8'); process.stdout.write('Content-Length: ' + b.length + '\\r\\n\\r\\n'); process.stdout.write(b); }",
    "  else { process.stdout.write(text.replace(/\\r?\\n/g, ' ') + '\\n'); }",
    "}",
    "async function handle(raw) {",
    "  const t = raw.trim(); if (!t) return;",
    "  try { const res = await post(t); if (res.body && res.body.trim()) writeMsg(res.body.trim()); } catch (e) {",
    "    try { const j = JSON.parse(t); if (j.id !== undefined) writeMsg(JSON.stringify({ jsonrpc: '2.0', id: j.id, error: { code: -32603, message: String(e) } })); } catch {}",
    "  }",
    "}",
    "function drain() {",
    "  while (buf.length > 0) {",
    "    const s = buf.toString('utf8');",
    "    if (s.startsWith('Content-Length:')) {",
    "      mode = 'lsp';",
    "      const sep = buf.indexOf('\\r\\n\\r\\n');",
    "      if (sep < 0) return;",
    "      const hdr = buf.slice(0, sep).toString('ascii');",
    "      const m = /Content-Length:\\s*(\\d+)/i.exec(hdr);",
    "      if (!m) { buf = buf.slice(sep + 4); continue; }",
    "      const len = Number(m[1]);",
    "      if (buf.length < sep + 4 + len) return;",
    "      const body = buf.slice(sep + 4, sep + 4 + len).toString('utf8');",
    "      buf = buf.slice(sep + 4 + len);",
    "      void handle(body);",
    "    } else {",
    "      const nl = buf.indexOf(10);",
    "      if (nl < 0) return;",
    "      const line = buf.slice(0, nl).toString('utf8');",
    "      buf = buf.slice(nl + 1);",
    "      void handle(line);",
    "    }",
    "  }",
    "}",
    "process.stdin.on('data', (chunk) => { buf = Buffer.concat([buf, chunk]); drain(); });",
    "process.stdin.on('end', () => process.exit(0));",
  ].join('\n') + '\n';
  fs.writeFileSync(bridgePath, script, 'utf8');
  return bridgePath;
}

export function createCrewMcpServer(handler: CrewMcpToolHandler, profileDir = crewProfile) {
  const sessions = new Map<string, CrewMcpSessionContext>();
  const parentToToken = new Map<string, string>();
  const bridgePath = ensureBridgeScript(profileDir);
  let server: http.Server | null = null;
  let port = 0;

  function issueSessionToken(ctx: CrewMcpSessionContext): { token: string; url: string; bridgePath: string } {
    const existing = parentToToken.get(ctx.parentSessionId);
    if (existing) {
      sessions.set(existing, ctx);
      return { token: existing, url: `http://127.0.0.1:${port}/mcp`, bridgePath };
    }
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, ctx);
    parentToToken.set(ctx.parentSessionId, token);
    return { token, url: `http://127.0.0.1:${port}/mcp`, bridgePath };
  }

  function revokeSession(parentSessionId: string): void {
    const token = parentToToken.get(parentSessionId);
    if (token) {
      sessions.delete(token);
      parentToToken.delete(parentSessionId);
    }
  }

  async function start(): Promise<{ port: number; bridgePath: string }> {
    if (server && port > 0) return { port, bridgePath };
    server = http.createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/mcp') {
        res.writeHead(404).end();
        return;
      }
      const auth = String(req.headers.authorization || '');
      const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      const ctx = token ? sessions.get(token) : undefined;
      if (!ctx) {
        res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', async () => {
        let rpc: { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };
        try {
          rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
          return;
        }
        const reply = (result: unknown) => {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
        };
        const fail = (code: number, message: string) => {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: { code, message } }));
        };
        if (rpc.method === 'notifications/initialized' || rpc.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        if (rpc.method === 'initialize') {
          reply({
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'crew_orchestrator', version: '1.0.0' },
          });
          return;
        }
        if (rpc.method === 'tools/list') {
          const tools = ctx.exploreAvailable ? [AGENT_TOOL_DEF, EXPLORE_TOOL_DEF] : [AGENT_TOOL_DEF];
          reply({ tools });
          return;
        }
        if (rpc.method === 'tools/call') {
          const name = String(rpc.params?.name || '');
          const args = (rpc.params?.arguments && typeof rpc.params.arguments === 'object' ? rpc.params.arguments : {}) as Record<string, unknown>;
          try {
            const text = name === 'agent'
              ? await handler.handleAgentTool(ctx, args)
              : name === 'explore'
                ? await handler.handleExploreTool(ctx, args)
                : `알 수 없는 도구: ${name}`;
            reply({ content: [{ type: 'text', text }] });
          } catch (err) {
            reply({ content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }], isError: true });
          }
          return;
        }
        fail(-32601, `Method not found: ${rpc.method}`);
      });
    });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', () => {
        const addr = server!.address();
        port = addr && typeof addr === 'object' ? addr.port : 0;
        resolve();
      });
    });
    return { port, bridgePath };
  }

  function close(): void {
    sessions.clear();
    parentToToken.clear();
    try { (server as any)?.closeAllConnections?.(); server?.close(); } catch { /* ignore */ }
    server = null;
    port = 0;
  }

  return { start, close, issueSessionToken, revokeSession, getPort: () => port, getBridgePath: () => bridgePath };
}

export type CrewMcpServer = ReturnType<typeof createCrewMcpServer>;
