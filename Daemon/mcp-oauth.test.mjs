import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { build } from 'esbuild';

import { fileURLToPath } from 'node:url';

const { outputFiles } = await build({ entryPoints: [fileURLToPath(new URL('./mcpOAuth.ts', import.meta.url))],
  bundle: true, platform: 'node', format: 'esm', write: false });
const { createMcpOAuthManager, refreshOAuthToken } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].text).toString('base64'));

test('MCP metadata, DCR, PKCE, state, refresh and cancellation', async () => {
  const manager = createMcpOAuthManager();
  let origin;
  let auth;
  let registered;
  let exchanges = 0;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const json = (value) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    try {
      switch (req.url) {
        case '/mcp': return res.writeHead(401).end();
        case '/.well-known/oauth-protected-resource': return json({ resource: origin + '/mcp', authorization_servers: [origin] });
        case '/.well-known/oauth-authorization-server': return res.writeHead(404).end();
        case '/.well-known/openid-configuration': return json({ issuer: origin, authorization_endpoint: origin + '/auth',
          token_endpoint: origin + '/token', registration_endpoint: origin + '/register', scopes_supported: ['read'] });
        case '/register':
          registered = JSON.parse(raw);
          return json({ client_id: 'mock-client' });
        case '/token': {
          exchanges++;
          const body = new URLSearchParams(raw);
          assert.equal(body.get('resource'), origin + '/mcp');
          assert.equal(body.get('client_id'), 'mock-client');
          if (body.get('grant_type') === 'refresh_token') {
            assert.equal(body.get('refresh_token'), 'refresh');
            return json({ access_token: 'renewed', refresh_token: 'rotated' });
          }
          assert.equal(body.get('grant_type'), 'authorization_code');
          assert.equal(body.get('code'), 'good');
          assert.equal(body.get('redirect_uri'), registered.redirect_uris[0]);
          assert.equal(createHash('sha256').update(body.get('code_verifier')).digest('base64url'), auth.get('code_challenge'));
          return json({ access_token: 'access', token_type: 'Bearer', expires_in: 3600, refresh_token: 'refresh' });
        }
        default: return res.writeHead(404).end();
      }
    } catch (error) { res.writeHead(500).end(String(error)); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    origin = 'http://127.0.0.1:' + server.address().port;
    const start = await manager.start({ url: origin + '/mcp' }, 'owner');
    auth = new URL(start.authUrl).searchParams;
    assert.equal(registered.client_name, 'BDDevCrew');
    assert.equal(registered.token_endpoint_auth_method, 'none');
    assert.deepEqual(registered.redirect_uris, [start.redirectUri]);
    assert.equal(auth.get('code_challenge_method'), 'S256');
    assert.equal(auth.get('scope'), 'read');
    assert.equal(manager.poll(start.flowId, 'other').status, 'error');
    const bad = await fetch(start.redirectUri + '?state=wrong&code=good');
    assert.equal(bad.status, 400);
    await bad.text();
    assert.equal(exchanges, 0);
    assert.equal(manager.poll(start.flowId, 'owner').status, 'pending');
    const response = await fetch(start.redirectUri + '?code=good&state=' + auth.get('state'));
    assert.equal(response.status, 200);
    assert.match(await response.text(), /인증 완료/);
    const completed = manager.poll(start.flowId, 'owner');
    assert.equal(completed.status, 'completed');
    assert.equal(completed.accessToken, 'access');
    assert.equal(completed.tokenType, 'Bearer');
    const refreshed = await refreshOAuthToken(completed, origin + '/mcp');
    assert.equal(refreshed.accessToken, 'renewed');
    assert.equal(refreshed.refreshToken, 'rotated');
    const pending = await manager.start({ url: origin + '/mcp', clientId: 'manual' });
    assert.equal(manager.cancel(pending.flowId, 'other'), false);
    assert.equal(manager.cancel(pending.flowId), true);
    assert.equal(manager.poll(pending.flowId).status, 'cancelled');
    await assert.rejects(fetch(pending.redirectUri));
  } finally {
    manager.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
