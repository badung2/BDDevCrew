import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { CrewMcpOAuth, CrewOAuthPollResult, CrewOAuthStartRequest, CrewOAuthStartResult } from '../src/shared/crewPluginProtocol';

const TTL = 180_000;
export function oauthUrl(value: unknown): URL {
  if (typeof value !== 'string') throw new Error('OAuth 주소가 없습니다.');
  const url = new URL(value);
  if (url.username || url.password || url.hash || (url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)))) {
    throw new Error('OAuth 주소는 HTTPS 또는 로컬 루프백 HTTP여야 합니다.');
  }
  return url;
}

function request(url: URL, signal?: AbortSignal, init?: RequestInit) {
  const timeout = AbortSignal.timeout(10_000);
  return fetch(url, { ...init, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
}
async function json(url: URL, signal?: AbortSignal, init?: RequestInit) {
  const res = await request(url, signal, init);
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`OAuth 서버가 HTTP ${res.status} 오류를 반환했습니다.`);
  }
  const value = await res.json();
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('잘못된 OAuth 응답입니다.');
  return value as Record<string, unknown>;
}
async function discover(resource: URL, signal: AbortSignal) {
  const probe = await request(resource, signal, { method: 'HEAD' });
  const hint = probe.status === 401 ? /(?:^|[ ,])resource_metadata\s*=\s*"([^"]+)"/i.exec(probe.headers.get('www-authenticate') ?? '')?.[1] : undefined;
  const path = resource.pathname === '/' ? '' : resource.pathname;
  const protectedUrl = new URL('/.well-known/oauth-protected-resource', resource.origin);
  const prm = hint ? await json(oauthUrl(hint), signal) : await json(new URL(protectedUrl.href + path), signal)
    .catch((error) => path && !signal.aborted ? json(protectedUrl, signal) : Promise.reject(error));
  if (prm.resource !== undefined && oauthUrl(prm.resource).href !== resource.href) throw new Error('OAuth 리소스 주소가 일치하지 않습니다.');
  const issuer = oauthUrl(Array.isArray(prm.authorization_servers) ? prm.authorization_servers[0] : undefined);
  if (issuer.search) throw new Error('OAuth 발급자 주소가 올바르지 않습니다.');
  const issuerPath = issuer.pathname === '/' ? '' : issuer.pathname.replace(/\/$/, '');
  const metadata = await json(new URL('/.well-known/oauth-authorization-server' + issuerPath, issuer.origin), signal)
    .catch((error) => signal.aborted ? Promise.reject(error) : json(new URL(issuerPath + '/.well-known/openid-configuration', issuer.origin), signal));
  if (metadata.issuer !== undefined && oauthUrl(metadata.issuer).href !== issuer.href) throw new Error('OAuth 발급자가 일치하지 않습니다.');
  return { metadata, prm };
}

async function exchange(oauth: CrewMcpOAuth, params: Record<string, string>, signal?: AbortSignal) {
  if (!oauth.clientId) throw new Error('OAuth 클라이언트 ID가 없습니다.');
  const body = new URLSearchParams({ ...params, client_id: oauth.clientId });
  if (oauth.clientSecret) body.set('client_secret', oauth.clientSecret);
  const value = await json(oauthUrl(oauth.tokenEndpoint), signal, { method: 'POST', body });
  if (typeof value.access_token !== 'string' || !/^[A-Za-z0-9._~+/-]+=*$/.test(value.access_token) ||
      (value.token_type !== undefined && (typeof value.token_type !== 'string' || value.token_type.toLowerCase() !== 'bearer'))) {
    throw new Error('유효한 OAuth Bearer 토큰을 받지 못했습니다.');
  }
  return {
    accessToken: value.access_token, tokenType: 'Bearer',
    expiresAt: typeof value.expires_in === 'number' && Number.isFinite(value.expires_in) && value.expires_in >= 0
      ? Date.now() + value.expires_in * 1000 : undefined,
    refreshToken: typeof value.refresh_token === 'string' && value.refresh_token ? value.refresh_token : oauth.refreshToken,
    scope: typeof value.scope === 'string' ? value.scope : oauth.scope,
  };
}
export function refreshOAuthToken(oauth: CrewMcpOAuth, resource?: string) {
  if (!oauth.refreshToken) throw new Error('OAuth 갱신 토큰이 없습니다.');
  return exchange(oauth, { grant_type: 'refresh_token', refresh_token: oauth.refreshToken,
    ...(resource ? { resource: oauthUrl(resource).href } : {}) });
}

type Flow = { owner: string; result: CrewOAuthPollResult; stop: () => void };

export function createMcpOAuthManager() {
  const flows = new Map<string, Flow>();
  async function start(req: CrewOAuthStartRequest, owner = ''): Promise<CrewOAuthStartResult> {
    if (flows.size >= 32) throw new Error('진행 중인 OAuth 요청이 너무 많습니다.');
    const resource = oauthUrl(req?.url);
    for (const value of [req.clientId, req.clientSecret, req.scope, req.connectorId]) {
      if (value !== undefined && (typeof value !== 'string' || !value.trim())) throw new Error('OAuth 입력이 올바르지 않습니다.');
    }
    const flowId = randomUUID();
    const verifier = randomBytes(32).toString('base64url');
    const state = randomBytes(24).toString('hex');
    const controller = new AbortController();
    const expiresAt = Date.now() + TTL;
    let redirectUri = '';
    let oauth: CrewMcpOAuth | undefined;
    let exchanging = false;
    function page(res: import('node:http').ServerResponse, ok: boolean) {
      res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'", Connection: 'close' });
      res.end('<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>BDDevCrew OAuth</title>' +
        '<style>body{font:1rem system-ui;max-width:36rem;margin:12vh auto;padding:1rem}</style><h1>' +
        (ok ? '인증 완료' : '인증 실패') + '</h1><p>이 창을 닫고 BDDevCrew로 돌아가 주세요.</p></html>');
    }
    const server = createServer(async (req, res) => {
      const callback = new URL('http://127.0.0.1' + (req.url?.startsWith('/') ? req.url : '/'));
      if (req.method !== 'GET' || callback.pathname !== '/oauth/callback') { res.writeHead(404).end(); return; }
      if (!oauth || exchanging || flow.result.status !== 'pending') { page(res, false); return; }
      const code = callback.searchParams.get('code');
      if (callback.searchParams.getAll('state').length !== 1 || callback.searchParams.get('state') !== state) {
        page(res, false);
        return;
      }
      if (!code || callback.searchParams.getAll('code').length !== 1 || callback.searchParams.has('error')) {
        flow.result = { status: 'error', message: 'OAuth 인증이 거부되었거나 코드가 없습니다.' };
        page(res, false);
        stop();
        return;
      }
      exchanging = true;
      try {
        const token = await exchange(oauth, { grant_type: 'authorization_code', code, redirect_uri: redirectUri,
          code_verifier: verifier, resource: resource.href }, controller.signal);
        if (flow.result.status !== 'pending') return;
        flow.result = { ...oauth, ...token, status: 'completed' };
        page(res, true);
      } catch {
        if (flow.result.status === 'pending') flow.result = { status: 'error', message: 'OAuth 토큰 교환에 실패했습니다.' };
        page(res, false);
      } finally { stop(); }
    });
    let cleanup: ReturnType<typeof setTimeout> | undefined;
    function stop() {
      controller.abort();
      clearTimeout(deadline);
      server.close();
      cleanup ??= setTimeout(() => flows.delete(flowId), TTL).unref();
    }
    const deadline = setTimeout(() => {
      flow.result = { status: 'error', message: 'OAuth 인증 시간이 초과되었습니다.' };
      stop();
    }, TTL).unref();
    const flow: Flow = { owner, result: { status: 'pending' }, stop };
    flows.set(flowId, flow);
    try {
      const { metadata, prm } = await discover(resource, controller.signal);
      const auth = oauthUrl(metadata.authorization_endpoint);
      const tokenEndpoint = oauthUrl(metadata.token_endpoint).href;
      if (Array.isArray(metadata.code_challenge_methods_supported) && !metadata.code_challenge_methods_supported.includes('S256')) {
        throw new Error('OAuth 서버가 PKCE S256을 지원하지 않습니다.');
      }
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen({ host: '127.0.0.1', port: 0, signal: controller.signal }, resolve);
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('OAuth 콜백 서버를 열 수 없습니다.');
      redirectUri = `http://127.0.0.1:${address.port}/oauth/callback`;
      let { clientId, clientSecret } = req;
      if (!clientId) {
        if (!metadata.registration_endpoint) throw new Error('OAuth 서버가 자동 등록을 지원하지 않습니다. 클라이언트 ID를 입력해 주세요.');
        const registration = await json(oauthUrl(metadata.registration_endpoint), controller.signal, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'BDDevCrew',
            redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'], token_endpoint_auth_method: 'none' }),
        });
        if (typeof registration.client_id !== 'string' || !registration.client_id) throw new Error('OAuth 클라이언트 등록에 실패했습니다.');
        clientId = registration.client_id;
        clientSecret = undefined;
      }
      const available = prm.scopes_supported ?? metadata.scopes_supported;
      const scope = req.scope?.trim() || (Array.isArray(available) ? available.filter((s) => typeof s === 'string').join(' ') : '') || undefined;
      controller.signal.throwIfAborted();
      oauth = { clientId, clientSecret, tokenEndpoint, scope };
      for (const [key, value] of Object.entries({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state,
        resource: resource.href, ...(scope ? { scope } : {}) })) auth.searchParams.set(key, value);
      return { flowId, authUrl: auth.href, redirectUri, expiresAt };
    } catch (error) {
      stop();
      clearTimeout(cleanup);
      flows.delete(flowId);
      throw error;
    }
  }
  return {
    start,
    poll(flowId: string, owner = ''): CrewOAuthPollResult {
      const flow = flows.get(flowId);
      return flow?.owner === owner ? flow.result : { status: 'error', message: 'OAuth 요청을 찾을 수 없습니다.' };
    },
    cancel(flowId: string, owner = '') {
      const flow = flows.get(flowId);
      if (!flow || flow.owner !== owner || flow.result.status !== 'pending') return false;
      flow.result = { status: 'cancelled' };
      flow.stop();
      return true;
    },
    close() {
      for (const flow of flows.values()) {
        if (flow.result.status === 'pending') flow.result = { status: 'cancelled' };
        flow.stop();
      }
      flows.clear();
    },
  };
}
