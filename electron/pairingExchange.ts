export async function exchangePairingCode(wsUrl: URL, code: string, label: string): Promise<string> {
  const url = new URL(wsUrl);
  url.protocol = wsUrl.protocol === 'wss:' ? 'https:' : 'http:';
  const root = '/api/pair';
  const prefixed = url.pathname.replace(/\/+$/, '') + root;
  // Use the same tunnel path prefix as the configured WebSocket. Some reverse
  // proxies only expose the origin's root route, so retry there only on 404.
  const routes = new Set(prefixed.startsWith('/mobile/') ? [root] : [prefixed, root]);
  for (const route of routes) {
    url.pathname = route;
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST', redirect: 'error', cache: 'no-store',
        signal: AbortSignal.timeout(5000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, label }),
      });
    } catch {
      throw new Error('서버 페어링 요청을 보낼 수 없어. 주소와 연결 상태를 확인해 줘.');
    }
    if (response.status === 404) { await response.body?.cancel(); continue; }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) throw new Error('페어링 코드가 맞지 않아. 서버 콘솔의 최신 코드를 확인해 줘.');
      throw new Error('서버 페어링 요청이 실패했어 (' + response.status + ').');
    }
    const result = await response.json().catch(() => null);
    if (result?.ok !== true || typeof result.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(result.token)) {
      throw new Error('서버가 올바른 기기 토큰을 반환하지 않았어.');
    }
    return result.token;
  }
  // Old daemons used the supplied code directly for WebSocket authentication.
  return code;
}
