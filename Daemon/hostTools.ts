import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { isLoopbackHost } from '../src/kernel/shared/previewAddress';

const exec = promisify(execFile);
const windows = () => process.env.SystemRoot ?? 'C:\\Windows';
const powershell = () => path.join(windows(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
type Shell = { id: string; label: string; executable: string; args: string[] };

export function availableShells(): Shell[] {
  if (process.platform !== 'win32') return [];
  const programFiles = process.env.ProgramFiles;
  const candidates: Shell[] = [
    { id: 'powershell', label: 'Windows PowerShell', executable: powershell(), args: ['-NoLogo'] },
    { id: 'cmd', label: '명령 프롬프트', executable: path.join(windows(), 'System32', 'cmd.exe'), args: ['/D'] },
  ];
  if (programFiles) candidates.push(
    { id: 'pwsh', label: 'PowerShell 7', executable: path.join(programFiles, 'PowerShell', '7', 'pwsh.exe'), args: ['-NoLogo'] },
    { id: 'git-bash', label: 'Git Bash', executable: path.join(programFiles, 'Git', 'bin', 'bash.exe'), args: ['--login', '-i'] },
  );
  return candidates.filter(({ executable }) => fs.statSync(executable, { throwIfNoEntry: false })?.isFile());
}

export function selectShell(id: unknown) {
  const candidates = availableShells();
  const result = id == null ? candidates[0] : candidates.find((shell) => shell.id === id);
  if (!result) throw new Error('서버에 선택한 셸이 설치되어 있지 않아.');
  return result;
}

type ListeningPort = { address: string; port: number; preview: boolean };
const MAX_PREVIEW_BYTES = 256 * 1024;
let pendingPorts: Promise<ListeningPort[]> | undefined;
let cachedPorts: { at: number; value: ListeningPort[] } | undefined;

function allowedPreviewPorts() {
  // Deliberately opt in to the application's listen ports on the host. No blanket loopback proxy.
  return new Set((process.env.BDDEVCREW_PREVIEW_PORTS ?? '3000,4173,5173')
    .split(',').map((p) => Number(p.trim())).filter((p) => Number.isInteger(p) && p >= 1024 && p <= 65535));
}

export async function listListeningPorts(): Promise<ListeningPort[]> {
  if (process.platform !== 'win32') throw new Error('이 포트 조회는 Windows 데몬에서만 지원돼.');
  if (cachedPorts && Date.now() - cachedPorts.at < 2500) return cachedPorts.value;
  if (pendingPorts) return pendingPorts;
  pendingPorts = (async () => {
    const script = 'Get-NetTCPConnection -State Listen -ErrorAction Stop | Select-Object LocalAddress,LocalPort | ConvertTo-Json -Compress';
    const { stdout } = await exec(powershell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 8000, maxBuffer: 1024 * 1024, windowsHide: true });
    const rows = stdout.trim() ? JSON.parse(stdout.replace(/^\uFEFF/, '')) : [];
    const allowed = allowedPreviewPorts();
    const dedupe = new Map<string, ListeningPort>();
    for (const row of Array.isArray(rows) ? rows : [rows]) {
      const address: string = row?.LocalAddress;
      const port: number = row?.LocalPort;
      if (typeof address !== 'string' || !Number.isInteger(port) || port < 1 || port > 65535) continue;
      const preview = (isLoopbackHost(address) || address === '0.0.0.0' || address === '::') && allowed.has(port);
      dedupe.set(address + ':' + port, { address, port, preview });
    }
    const value = [...dedupe.values()].sort((a, b) => a.port - b.port || a.address.localeCompare(b.address)).slice(0, 512);
    cachedPorts = { at: Date.now(), value };
    return value;
  })();
  try { return await pendingPorts; }
  finally { pendingPorts = undefined; }
}

export function validatePreviewUrl(input: unknown, allowed = allowedPreviewPorts()): URL {
  if (typeof input !== 'string' || input.length > 2048 || !/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):[0-9]+(?:[\/#?]|$)/i.test(input))
    throw new Error('서버 미리보기는 포트를 지정한 HTTP 루프백 주소만 지원해.');
  const url = new URL(input);
  if (!isLoopbackHost(url.hostname) || url.username || url.password ||
    url.search || url.hash || !allowed.has(Number(url.port))) {
    throw new Error('서버에서 허용한 미리보기 포트만 열 수 있어. 주소에 쿼리와 인증정보를 넣을 수 없어.');
  }
  return url;
}

let activePreviews = 0;
export async function serverPreview(input: unknown) {
  const url = validatePreviewUrl(input);
  if (activePreviews >= 2) throw new Error('서버 미리보기를 이미 불러오는 중이야.');
  // Resolve localhost directly to loopback, never through DNS or a caller-selected target.
  const hostname = url.hostname === '[::1]' ? '::1' : '127.0.0.1';
  activePreviews++;
  try {
    return await new Promise<{ kind: 'html' | 'text'; body: string }>((resolve, reject) => {
      const request = http.request({
        method: 'GET', hostname, port: Number(url.port), path: url.pathname, agent: false, maxHeaderSize: 8192,
        headers: { Accept: 'text/html, text/plain;q=0.9', 'Accept-Encoding': 'identity' },
      }, (response) => {
        const mime = (response.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
        if (response.statusCode !== 200 || !['text/html', 'text/plain'].includes(mime) ||
            (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') ||
            Number(response.headers['content-length']) > MAX_PREVIEW_BYTES) {
          reject(new Error('HTTP 200의 일반 HTML·텍스트만 미리볼 수 있어. 리디렉션은 따르지 않아.'));
          request.destroy();
          return;
        }
        let bytes = 0;
        const chunks: Buffer[] = [];
        response.on('error', reject);
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > MAX_PREVIEW_BYTES) request.destroy(new Error('미리보기 크기가 256 KiB를 넘었어.'));
          else chunks.push(chunk);
        });
        response.on('end', () => resolve({
          kind: mime === 'text/html' ? 'html' : 'text', body: Buffer.concat(chunks).toString('utf8'),
        }));
      });
      const timer = setTimeout(() => request.destroy(new Error('서버 미리보기 응답 시간이 초과됐어.')), 4500);
      request.on('close', () => clearTimeout(timer));
      request.on('error', reject);
      request.end();
    });
  } finally { activePreviews--; }
}
