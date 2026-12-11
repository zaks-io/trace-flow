import { afterEach, describe, expect, it, vi } from 'vitest';
import { SELF, env } from 'cloudflare:test';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import {
  JWKS_PATH,
  MCP_ACCESS_TOKEN_ALG,
  MCP_ACCESS_TOKEN_KID,
  SERVER_CARD_MEDIA_TYPE,
} from '@trace-flow/mcp-core';
import { BASELINE_SECURITY_HEADERS } from '@trace-flow/utils/security-headers';

const CONNECT_ORIGIN = 'https://connect.test';
const signingKeyPair = generateKeyPair(MCP_ACCESS_TOKEN_ALG, { extractable: true });

function expectBaselineSecurityHeaders(res: Response): void {
  for (const [name, value] of Object.entries(BASELINE_SECURITY_HEADERS)) {
    expect(res.headers.get(name), `header ${name}`).toBe(value);
  }
}

function immutableJsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  const res = new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
  const throwImmutable = () => {
    throw new TypeError("Can't modify immutable headers");
  };
  Object.defineProperty(res.headers, 'set', { value: throwImmutable });
  Object.defineProperty(res.headers, 'append', { value: throwImmutable });
  Object.defineProperty(res.headers, 'delete', { value: throwImmutable });
  return res;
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
    expect(req.url).toBe(`${CONNECT_ORIGIN}${JWKS_PATH}`);
    return new Response(JSON.stringify({ keys: [jwk] }), {
      headers: { 'Content-Type': 'application/json' },
    });
  });

  return `Bearer ${token}`;
}

describe('MCP worker baseline security headers', () => {
  afterEach(() => vi.restoreAllMocks());

  it('applies baseline security headers to /healthz and discovery metadata routes', async () => {
    const health = await SELF.fetch('http://localhost/healthz');
    expect(health.status).toBe(200);
    expect(health.headers.get('Content-Type')).toContain('application/json');
    expect(await health.json()).toEqual({ status: 'ok' });
    expectBaselineSecurityHeaders(health);

    const protectedResource = await SELF.fetch(
      'http://localhost/.well-known/oauth-protected-resource',
    );
    expect(protectedResource.status).toBe(200);
    expectBaselineSecurityHeaders(protectedResource);

    const card = await SELF.fetch('http://localhost/mcp/server-card');
    expect(card.status).toBe(200);
    expect(card.headers.get('Content-Type')).toBe(SERVER_CARD_MEDIA_TYPE);
    expect(card.headers.get('Cache-Control')).toBe('public, max-age=300, s-maxage=300');
    expectBaselineSecurityHeaders(card);
  });

  it('applies baseline security headers to OPTIONS preflight while preserving CORS headers', async () => {
    const res = await SELF.fetch('http://localhost/mcp', {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost',
        'Access-Control-Request-Method': 'POST',
      },
    });

    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(res.headers.get('Access-Control-Allow-Methods')).toContain('POST');
    expect(res.headers.get('Access-Control-Allow-Headers')).toContain('Mcp-Session-Id');
    expect(res.headers.get('Access-Control-Expose-Headers')).toBe('Mcp-Session-Id');
    expect(res.headers.get('Access-Control-Max-Age')).toBe('86400');
    expectBaselineSecurityHeaders(res);
  });

  it('applies baseline security headers to GET /mcp SSE while preserving streaming headers', async () => {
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
    expect(res.headers.get('Cache-Control')).toBe('no-cache, no-transform');
    expectBaselineSecurityHeaders(res);

    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    const chunk = await reader!.read();
    expect(new TextDecoder().decode(chunk.value)).toContain(': connected');
    await reader!.cancel();
  });

  it('applies baseline security headers across POST /mcp and DELETE /mcp responses', async () => {
    const forbidden = await SELF.fetch('http://localhost/mcp', {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example',
        'cf-connecting-ip': '203.0.113.10',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(forbidden.status).toBe(403);
    expectBaselineSecurityHeaders(forbidden);

    const unauthorized = await SELF.fetch('http://localhost/mcp', {
      method: 'POST',
      headers: {
        'cf-connecting-ip': '203.0.113.10',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get('WWW-Authenticate')).toContain('resource_metadata=');
    expectBaselineSecurityHeaders(unauthorized);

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
    expect(init.status).toBe(200);
    expect(init.headers.get('Mcp-Session-Id')).toBeTruthy();
    expectBaselineSecurityHeaders(init);

    const notification = await SELF.fetch('http://localhost/mcp', {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'cf-connecting-ip': '203.0.113.10',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(notification.status).toBe(202);
    expectBaselineSecurityHeaders(notification);

    const invalidJson = await SELF.fetch('http://localhost/mcp', {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'cf-connecting-ip': '203.0.113.10',
        'Content-Type': 'application/json',
      },
      body: '{invalid',
    });
    expect(invalidJson.status).toBe(400);
    expectBaselineSecurityHeaders(invalidJson);

    const deleted = await SELF.fetch('http://localhost/mcp', {
      method: 'DELETE',
      headers: {
        Authorization: authorization,
        'cf-connecting-ip': '203.0.113.10',
      },
    });
    expect(deleted.status).toBe(204);
    expectBaselineSecurityHeaders(deleted);

    vi.spyOn(env.MCP_LIMITER, 'limit').mockResolvedValueOnce({ success: false });
    const rateLimited = await SELF.fetch('http://localhost/mcp', {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'cf-connecting-ip': '203.0.113.10',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.headers.get('Retry-After')).toBe('60');
    expectBaselineSecurityHeaders(rateLimited);
  });

  it('applies baseline security headers to /mcp/authorize redirects and 404 responses', async () => {
    const authorize = await SELF.fetch(
      'http://localhost/mcp/authorize?client_id=client-1&state=state-1',
      { redirect: 'manual' },
    );
    expect(authorize.status).toBe(302);
    expect(authorize.headers.get('Location')).toBe(
      `${CONNECT_ORIGIN}/mcp/authorize?client_id=client-1&state=state-1&resource=http%3A%2F%2Flocalhost%2Fmcp`,
    );
    expectBaselineSecurityHeaders(authorize);

    const notFound = await SELF.fetch('http://localhost/does-not-exist');
    expect(notFound.status).toBe(404);
    expectBaselineSecurityHeaders(notFound);
  });

  it('clones immutable-headers fetch responses on proxied OAuth endpoints', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === `${CONNECT_ORIGIN}/.well-known/oauth-authorization-server`) {
        const res = immutableJsonResponse({ issuer: CONNECT_ORIGIN }, 200, {
          'Cache-Control': 'public, max-age=60',
          'X-Frame-Options': 'SAMEORIGIN',
        });
        expect(() => res.headers.set('X-Probe', '1')).toThrow(TypeError);
        return res;
      }
      if (url === `${CONNECT_ORIGIN}/mcp/register`) {
        const res = immutableJsonResponse({ client_id: 'client-1' }, 201);
        expect(() => res.headers.set('X-Probe', '1')).toThrow(TypeError);
        return res;
      }
      if (url === `${CONNECT_ORIGIN}/mcp/token`) {
        const res = immutableJsonResponse({ access_token: 'access-1' }, 200, {
          'Cache-Control': 'no-store',
        });
        expect(() => res.headers.set('X-Probe', '1')).toThrow(TypeError);
        return res;
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const metadata = await SELF.fetch('http://localhost/.well-known/oauth-authorization-server');
    expect(metadata.status).toBe(200);
    expect(metadata.headers.get('Content-Type')).toBe('application/json');
    expect(metadata.headers.get('Cache-Control')).toBe('public, max-age=60');
    expect(metadata.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(await metadata.json()).toEqual({ issuer: CONNECT_ORIGIN });
    expectBaselineSecurityHeaders(metadata);

    const register = await SELF.fetch('http://localhost/mcp/register', {
      method: 'POST',
      headers: {
        'cf-connecting-ip': '203.0.113.20',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ client_name: 'Claude Code' }),
    });
    expect(register.status).toBe(201);
    expect(register.headers.get('Content-Type')).toBe('application/json');
    expect(register.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(await register.json()).toEqual({ client_id: 'client-1' });
    expectBaselineSecurityHeaders(register);

    const token = await SELF.fetch('http://localhost/mcp/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=authorization_code&code=code-1',
    });
    expect(token.status).toBe(200);
    expect(token.headers.get('Content-Type')).toBe('application/json');
    expect(token.headers.get('Cache-Control')).toBe('no-store');
    expect(token.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(await token.json()).toEqual({ access_token: 'access-1' });
    expectBaselineSecurityHeaders(token);
  });

  it('handles native immutable Response.redirect from proxied fetch', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const res = Response.redirect(`${CONNECT_ORIGIN}/v2/oauth-metadata`, 302);
      expect(() => res.headers.set('X-Probe', '1')).toThrow(TypeError);
      return res;
    });

    const res = await SELF.fetch('http://localhost/.well-known/oauth-authorization-server', {
      redirect: 'manual',
    });

    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe(`${CONNECT_ORIGIN}/v2/oauth-metadata`);
    expectBaselineSecurityHeaders(res);
  });

  it('applies baseline security headers to unhandled 500 responses when upstream discovery fetch rejects', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('upstream network failure'));

    const res = await SELF.fetch('http://localhost/.well-known/oauth-authorization-server');

    expect(res.status).toBe(500);
    expectBaselineSecurityHeaders(res);
  });
});
