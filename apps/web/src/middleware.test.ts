import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { auth0 } from '@/lib/auth0';
import { clearAuthCookies } from '@/lib/auth-cookies';
import { middleware } from './middleware';

vi.mock('@trace-flow/utils', () => ({
  applySecurityHeaders: vi.fn(),
}));

vi.mock('@/lib/auth0', () => ({
  auth0: {
    middleware: vi.fn(),
    getSession: vi.fn(),
    getAccessToken: vi.fn(),
  },
}));

vi.mock('@/lib/auth-cookies', () => ({
  clearAuthCookies: vi.fn(),
}));

vi.mock('@/lib/csp', () => ({
  buildCsp: vi.fn(() => "default-src 'self'"),
  buildSentryReportUri: vi.fn(() => null),
  CSP_HEADER_NAME: 'content-security-policy',
  readOrigin: vi.fn(() => null),
}));

const mockedAuth0 = vi.mocked(auth0);
const mockedClearAuthCookies = vi.mocked(clearAuthCookies);

function request(path: string): NextRequest {
  return new NextRequest(`https://trace-flow.dev${path}`);
}

function validIdToken(): string {
  const payload = btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 300 }))
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  return `header.${payload}.signature`;
}

describe('protected app middleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedAuth0.middleware.mockResolvedValue(NextResponse.next());
    mockedAuth0.getAccessToken.mockResolvedValue({ token: 'access-token', expiresAt: 1 });
  });

  it('redirects an unauthenticated app request before rendering', async () => {
    mockedAuth0.getSession.mockResolvedValue(null);
    const req = request('/app/traces?range=24h');

    const response = await middleware(req);

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(
      'https://trace-flow.dev/auth/login?returnTo=%2Fapp%2Ftraces%3Frange%3D24h',
    );
    expect(mockedAuth0.getAccessToken).not.toHaveBeenCalled();
    expect(mockedClearAuthCookies).toHaveBeenCalledWith(req, response);
    expect(response.headers.get('clear-site-data')).toBe('"storage"');
  });

  it('redirects an expired Convex ID token instead of rendering with it', async () => {
    mockedAuth0.getSession.mockResolvedValue({
      tokenSet: { idToken: 'header.eyJleHAiOjF9.signature' },
    } as never);

    const response = await middleware(request('/app'));

    expect(response.status).toBe(307);
    expect(mockedAuth0.getAccessToken).not.toHaveBeenCalled();
    expect(mockedClearAuthCookies).toHaveBeenCalledOnce();
    expect(response.headers.get('clear-site-data')).toBe('"storage"');
  });

  it('clears a session that Auth0 cannot verify', async () => {
    mockedAuth0.getSession.mockRejectedValue(new Error('Could not verify OIDC token claim'));

    const response = await middleware(request('/app'));

    expect(response.status).toBe(307);
    expect(mockedClearAuthCookies).toHaveBeenCalledOnce();
  });

  it('continues authenticated requests and persists token refreshes', async () => {
    mockedAuth0.getSession.mockResolvedValue({
      tokenSet: { idToken: validIdToken() },
    } as never);
    const req = request('/app');

    const response = await middleware(req);

    expect(response.status).toBe(200);
    expect(mockedAuth0.getAccessToken).toHaveBeenCalledWith(req, response);
    expect(mockedClearAuthCookies).not.toHaveBeenCalled();
    expect(response.headers.get('clear-site-data')).toBeNull();
  });

  it('clears browser storage on direct Auth0 logout routes', async () => {
    const response = await middleware(request('/auth/logout'));

    expect(response.headers.get('clear-site-data')).toBe('"storage"');
  });

  it('clears browser storage when an Auth0 logout route throws', async () => {
    mockedAuth0.middleware.mockRejectedValue(new Error('invalid session'));

    const response = await middleware(request('/auth/logout'));

    expect(response.status).toBe(307);
    expect(mockedClearAuthCookies).toHaveBeenCalledOnce();
    expect(response.headers.get('clear-site-data')).toBe('"storage"');
  });

  it('clears browser storage on terminal auth error recovery', async () => {
    mockedAuth0.middleware.mockRejectedValue(new Error('invalid session'));

    const response = await middleware(request('/auth/login?cleared=1'));

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('https://trace-flow.dev/auth/error');
    expect(response.headers.get('clear-site-data')).toBe('"storage"');
  });
});

describe('homepage middleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedAuth0.middleware.mockResolvedValue(NextResponse.next());
  });

  it('serves the static homepage when signed out', async () => {
    mockedAuth0.getSession.mockResolvedValue(null);
    const response = await middleware(request('/'));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toBe("default-src 'self'");
    expect(mockedAuth0.getAccessToken).not.toHaveBeenCalled();
  });

  it('redirects signed-in users and preserves refreshed session cookies', async () => {
    const authResponse = NextResponse.next();
    authResponse.cookies.set('session', 'rotated', { httpOnly: true, secure: true });
    mockedAuth0.middleware.mockResolvedValue(authResponse);
    mockedAuth0.getSession.mockResolvedValue({ user: { sub: 'local-test' } } as never);
    const response = await middleware(request('/?source=docs'));
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('https://trace-flow.dev/app');
    expect(response.cookies.get('session')?.value).toBe('rotated');
    expect(response.headers.get('content-security-policy')).toBe("default-src 'self'");
  });

  it('treats an unverifiable homepage session as signed out', async () => {
    mockedAuth0.getSession.mockRejectedValue(new Error('invalid session'));
    expect((await middleware(request('/'))).status).toBe(200);
  });
});

// The bypass hands back a response the route handler marks publicly cacheable, so
// anything that reaches auth0 here can leak a rotated session cookie into a shared
// cache. Exact-match paths only: a prefix match would exempt everything beneath it.
describe('public discovery middleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedAuth0.middleware.mockResolvedValue(NextResponse.next());
  });

  it.each([
    '/llms.txt',
    '/agents.md',
    '/auth.md',
    '/.well-known/api-catalog',
    '/.well-known/oauth-protected-resource',
    '/.well-known/mcp/server-card.json',
    '/.well-known/ai-catalog.json',
    '/docs/mcp.md',
  ])('serves %s without touching the session', async (path) => {
    const response = await middleware(request(path));

    expect(response.status).toBe(200);
    expect(mockedAuth0.middleware).not.toHaveBeenCalled();
    expect(mockedAuth0.getSession).not.toHaveBeenCalled();
  });

  it.each([
    '/.well-known/mcp/server-card.json/extra',
    '/.well-known/mcp',
    '/.well-known/ai-catalog.json.bak',
    '/docs/mcp',
  ])('does not extend the bypass to %s', async (path) => {
    await middleware(request(path));

    expect(mockedAuth0.middleware).toHaveBeenCalledOnce();
  });

  it('rewrites gateway markdown docs to the configured local gateway in non-production', async () => {
    vi.stubEnv('APP_BASE_URL', 'http://127.0.0.1:3000');
    vi.stubEnv('NEXT_PUBLIC_GATEWAY_URL', 'http://127.0.0.1:8787');
    try {
      const agentsRes = await middleware(request('/agents.md'));
      expect(agentsRes.status).toBe(200);
      expect(agentsRes.headers.get('content-type')).toContain('text/markdown');
      const agentsText = await agentsRes.text();
      expect(agentsText).toContain('http://127.0.0.1:8787');
      expect(agentsText).not.toContain('gateway.trace-flow.dev');

      const quickStartRes = await middleware(request('/docs/quick-start.md'));
      const quickStartText = await quickStartRes.text();
      expect(quickStartText).toContain("const gatewayUrl = 'http://127.0.0.1:8787';");
      expect(quickStartText).not.toContain('gateway.trace-flow.dev');

      const encodedRes = await middleware(request('/docs/%71uick-start.md'));
      expect(encodedRes.status).toBe(200);
      expect(await encodedRes.text()).toContain("const gatewayUrl = 'http://127.0.0.1:8787';");

      const headRes = await middleware(
        new NextRequest('https://trace-flow.dev/agents.md', { method: 'HEAD' }),
      );
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get('content-type')).toContain('text/markdown');
      expect(await headRes.text()).toBe('');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
