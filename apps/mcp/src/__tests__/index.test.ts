import { afterEach, describe, expect, it, vi } from 'vitest';
import { SELF, env } from 'cloudflare:test';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { JWKS_PATH, MCP_ACCESS_TOKEN_ALG, MCP_ACCESS_TOKEN_KID } from '@trace-flow/mcp-core';

const CONNECT_ORIGIN = 'https://connect.test';
const clientTraceHeaders = {
  traceparent: '00-11111111111111111111111111111111-2222222222222222-01',
  tracestate: 'vendor=value',
  baggage: 'sentry-environment=external',
  'sentry-trace': '11111111111111111111111111111111-2222222222222222-1',
};
const signingKeyPair = generateKeyPair(MCP_ACCESS_TOKEN_ALG, { extractable: true });

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function signedAuthHeader(resourceUrl = 'http://localhost/mcp'): Promise<string> {
  const { privateKey, publicKey } = await signingKeyPair;
  const jwk = {
    ...(await exportJWK(publicKey)),
    kid: MCP_ACCESS_TOKEN_KID,
    alg: MCP_ACCESS_TOKEN_ALG,
    use: 'sig',
  };
  const token = await new SignJWT({ userId: 'u-1', tokenId: 't-1' })
    .setProtectedHeader({ alg: MCP_ACCESS_TOKEN_ALG, kid: MCP_ACCESS_TOKEN_KID })
    .setIssuer(CONNECT_ORIGIN)
    .setAudience(resourceUrl)
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(privateKey);

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    expect(req.method).toBe('GET');
    expect(req.url).toBe(`${CONNECT_ORIGIN}${JWKS_PATH}`);
    return jsonResponse({ keys: [jwk] });
  });

  return `Bearer ${token}`;
}

describe('MCP worker auth discovery', () => {
  afterEach(() => vi.restoreAllMocks());

  it('publishes protected resource metadata pointing at Connect', async () => {
    const res = await SELF.fetch('http://localhost/.well-known/oauth-protected-resource');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      resource: 'http://localhost/mcp',
      authorization_servers: [CONNECT_ORIGIN],
      bearer_methods_supported: ['header'],
      resource_name: 'Trace Flow MCP',
    });
  });

  it('serves an unauthenticated server card for its own origin', async () => {
    const res = await SELF.fetch('http://localhost/mcp/server-card');

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/mcp-server-card+json');

    const card: {
      remotes: { url: string }[];
      transport: { endpoint: string };
    } = await res.json();
    expect(card.remotes[0]?.url).toBe('http://localhost/mcp');
    expect(card.transport.endpoint).toBe('http://localhost/mcp');
  });

  it('401s missing auth with a protected-resource challenge', async () => {
    const res = await SELF.fetch('http://localhost/mcp', {
      method: 'POST',
      headers: {
        'cf-connecting-ip': '203.0.113.10',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });

    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toBe(
      'Bearer resource_metadata="http://localhost/.well-known/oauth-protected-resource"',
    );
    expect(await res.json()).toEqual({ error: 'Missing or invalid Authorization header' });
  });

  it('rejects a cross-origin browser request before authentication', async () => {
    const res = await SELF.fetch('http://localhost/mcp', {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example',
        'cf-connecting-ip': '203.0.113.10',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden origin' });
  });

  it('accepts a same-origin browser request', async () => {
    const res = await SELF.fetch('http://localhost/mcp', {
      method: 'POST',
      headers: {
        Origin: 'http://localhost',
        'cf-connecting-ip': '203.0.113.10',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });

    expect(res.status).toBe(401);
  });

  it('returns 413 for an oversized authenticated MCP request', async () => {
    const authorization = await signedAuthHeader();
    const res = await SELF.fetch('http://localhost/mcp', {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'cf-connecting-ip': '203.0.113.10',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'ping',
        padding: 'x'.repeat(256 * 1024),
      }),
    });

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Request body is too large' },
    });
  });

  async function postRpc(authorization: string, method: string, sessionId?: string) {
    return SELF.fetch('http://localhost/mcp', {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'cf-connecting-ip': '203.0.113.10',
        'Content-Type': 'application/json',
        ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method }),
    });
  }

  it('404s an expired session so the client re-initializes', async () => {
    const authorization = await signedAuthHeader();
    const expiredSession = await new SignJWT({ userId: 'u-1', protocolVersion: '2025-11-25' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt(Math.floor(Date.now() / 1000) - 2 * 86400)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 86400)
      .sign(new TextEncoder().encode('test-session-secret-at-least-32-bytes-long'));

    const res = await postRpc(authorization, 'tools/list', expiredSession);

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { message: 'Session not found or expired.' } });
  });

  it('404s a session minted for a different user', async () => {
    const authorization = await signedAuthHeader();
    const foreignSession = await new SignJWT({ userId: 'u-2', protocolVersion: '2025-11-25' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode('test-session-secret-at-least-32-bytes-long'));

    const res = await postRpc(authorization, 'tools/list', foreignSession);

    expect(res.status).toBe(404);
  });

  it('400s a non-initialize request without a session', async () => {
    const res = await postRpc(await signedAuthHeader(), 'tools/list');

    expect(res.status).toBe(400);
  });

  it('serves tools/list on the session minted by initialize', async () => {
    const authorization = await signedAuthHeader();
    const init = await SELF.fetch('http://localhost/mcp', {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'cf-connecting-ip': '203.0.113.10',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'test', version: '1' },
        },
      }),
    });
    const sessionId = init.headers.get('Mcp-Session-Id');
    expect(init.status).toBe(200);
    expect(sessionId).toBeTruthy();

    const res = await postRpc(authorization, 'tools/list', sessionId!);

    expect(res.status).toBe(200);
  });

  it('401s missing GET auth with a protected-resource challenge', async () => {
    const res = await SELF.fetch('http://localhost/mcp', {
      headers: {
        Accept: 'text/event-stream',
        'cf-connecting-ip': '203.0.113.10',
      },
    });

    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toBe(
      'Bearer resource_metadata="http://localhost/.well-known/oauth-protected-resource"',
    );
    expect(await res.json()).toEqual({ error: 'Missing or invalid Authorization header' });
  });

  it('accepts GET /mcp as an idle SSE receive stream for Codex clients', async () => {
    const authorization = await signedAuthHeader();
    const res = await SELF.fetch('http://localhost/mcp', {
      headers: {
        Accept: 'text/event-stream',
        Authorization: authorization,
        'cf-connecting-ip': '203.0.113.10',
      },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/event-stream');

    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    const chunk = await reader!.read();
    expect(new TextDecoder().decode(chunk.value)).toContain(': connected');
    await reader!.cancel();
  });

  it('proxies authorization-server metadata to Connect for legacy clients', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      expect(req.method).toBe('GET');
      expect(req.url).toBe(`${CONNECT_ORIGIN}/.well-known/oauth-authorization-server`);
      for (const header of Object.keys(clientTraceHeaders))
        expect(req.headers.has(header)).toBe(false);
      return jsonResponse({ issuer: CONNECT_ORIGIN });
    });

    const res = await SELF.fetch('http://localhost/.well-known/oauth-authorization-server', {
      headers: clientTraceHeaders,
    });

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ issuer: CONNECT_ORIGIN });
  });

  it('proxies dynamic client registration to Connect', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      expect(req.method).toBe('POST');
      expect(req.url).toBe(`${CONNECT_ORIGIN}/mcp/register`);
      for (const header of Object.keys(clientTraceHeaders))
        expect(req.headers.has(header)).toBe(false);
      expect(await req.json()).toEqual({ client_name: 'Claude Code' });
      return jsonResponse({ client_id: 'client-1' }, 201);
    });

    const res = await SELF.fetch('http://localhost/mcp/register', {
      method: 'POST',
      headers: {
        'cf-connecting-ip': '203.0.113.20',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ client_name: 'Claude Code' }),
    });

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ client_id: 'client-1' });
  });

  it('rejects registration without a Cloudflare client IP before proxying', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await SELF.fetch('http://localhost/mcp/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...clientTraceHeaders },
      body: JSON.stringify({ client_name: 'Claude Code' }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Missing client IP' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rate-limits registration per Cloudflare client IP', async () => {
    const limitedIp = '198.51.100.42';
    const allowedIp = '198.51.100.43';
    // The simulated limiter counts in wall-clock windows, so exhausting it for real
    // fails whenever the run crosses a window boundary.
    const limitSpy = vi
      .spyOn(env.MCP_REGISTRATION_LIMITER, 'limit')
      .mockImplementation(async ({ key }) => ({ success: key !== limitedIp }));
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => jsonResponse({ client_id: 'client-1' }, 201));
    const register = (ip: string) =>
      SELF.fetch('http://localhost/mcp/register', {
        method: 'POST',
        headers: { 'cf-connecting-ip': ip, 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_name: 'Claude Code' }),
      });

    const limited = await register(limitedIp);
    const otherClient = await register(allowedIp);

    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('60');
    expect(otherClient.status).toBe(201);
    expect(limitSpy.mock.calls).toEqual([[{ key: limitedIp }], [{ key: allowedIp }]]);
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it('redirects authorization requests to Connect', async () => {
    const res = await SELF.fetch(
      'http://localhost/mcp/authorize?client_id=client-1&state=state-1',
      { redirect: 'manual' },
    );

    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe(
      `${CONNECT_ORIGIN}/mcp/authorize?client_id=client-1&state=state-1&resource=http%3A%2F%2Flocalhost%2Fmcp`,
    );
  });

  it('proxies token exchange to Connect', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      expect(req.method).toBe('POST');
      expect(req.url).toBe(`${CONNECT_ORIGIN}/mcp/token`);
      for (const header of Object.keys(clientTraceHeaders))
        expect(req.headers.has(header)).toBe(false);
      const body = await req.formData();
      expect(body.get('grant_type')).toBe('authorization_code');
      expect(body.get('code')).toBe('code-1');
      expect(body.get('resource')).toBe('http://localhost/mcp');
      return jsonResponse({ access_token: 'access-1' });
    });

    const res = await SELF.fetch('http://localhost/mcp/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        ...clientTraceHeaders,
      },
      body: 'grant_type=authorization_code&code=code-1',
    });

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ access_token: 'access-1' });
  });

  it('rejects an oversized token request without proxying it', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const res = await SELF.fetch('http://localhost/mcp/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=authorization_code&code=${'x'.repeat(16 * 1024)}`,
    });

    expect(res.status).toBe(413);
    await expect(res.json()).resolves.toMatchObject({ error: 'invalid_request' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each(['application/json', 'application/x-www-form-urlencodedx'])(
    'rejects unsupported token content type %s without proxying it',
    async (contentType) => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const res = await SELF.fetch('http://localhost/mcp/token', {
        method: 'POST',
        headers: { 'Content-Type': contentType },
        body: JSON.stringify({ grant_type: 'authorization_code', code: 'code-1' }),
      });

      expect(res.status).toBe(415);
      await expect(res.json()).resolves.toEqual({
        error: 'invalid_request',
        error_description: 'Content-Type must be application/x-www-form-urlencoded',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it('preserves a client-supplied resource on form token exchange', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      expect(req.method).toBe('POST');
      expect(req.url).toBe(`${CONNECT_ORIGIN}/mcp/token`);
      const body = await req.formData();
      expect(body.get('grant_type')).toBe('authorization_code');
      expect(body.get('code')).toBe('code-1');
      expect(body.get('resource')).toBe('https://custom.example/mcp');
      return jsonResponse({ access_token: 'access-1' });
    });

    const res = await SELF.fetch('http://localhost/mcp/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=authorization_code&code=code-1&resource=https%3A%2F%2Fcustom.example%2Fmcp',
    });

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ access_token: 'access-1' });
  });

  it('preserves a client-supplied resource on raw token exchange', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      expect(req.method).toBe('POST');
      expect(req.url).toBe(`${CONNECT_ORIGIN}/mcp/token`);
      expect(req.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
      const body = await req.formData();
      expect(body.get('grant_type')).toBe('authorization_code');
      expect(body.get('code')).toBe('code-1');
      expect(body.get('resource')).toBe('https://custom.example/mcp');
      return jsonResponse({ access_token: 'access-1' });
    });

    const res = await SELF.fetch('http://localhost/mcp/token', {
      method: 'POST',
      body: new TextEncoder().encode(
        'grant_type=authorization_code&code=code-1&resource=https%3A%2F%2Fcustom.example%2Fmcp',
      ),
    });

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ access_token: 'access-1' });
  });
});
