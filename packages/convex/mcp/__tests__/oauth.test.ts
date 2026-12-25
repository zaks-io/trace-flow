import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  auth0Issuer,
  exchangeAuth0Code,
  getAuth0UserInfo,
  signConsent,
  signState,
  verifyConsent,
  verifyState,
  buildAuth0AuthorizeUrl,
  type StatePayload,
} from '../oauth';

describe('exchangeAuth0Code', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.stubEnv('AUTH0_DOMAIN', 'test.auth0.com');
    vi.stubEnv('AUTH0_CLIENT_ID', 'test-client-id');
    vi.stubEnv('AUTH0_CLIENT_SECRET', 'test-client-secret');
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.unstubAllEnvs();
  });

  it('returns tokens on successful exchange', async () => {
    const mockTokens = {
      access_token: 'access-token-123',
      token_type: 'Bearer',
      expires_in: 3600,
      refresh_token: 'refresh-token-456',
    };

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(mockTokens),
    });

    const result = await exchangeAuth0Code('auth-code', 'https://example.com/callback');

    expect(result).toEqual(mockTokens);
    expect(globalThis.fetch).toHaveBeenCalledWith(
      'https://test.auth0.com/oauth/token',
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      }),
    );
  });

  it.each([
    ['AUTH0_DOMAIN', 'AUTH0_DOMAIN not configured'],
    ['AUTH0_CLIENT_ID', 'Auth0 configuration missing'],
    ['AUTH0_CLIENT_SECRET', 'Auth0 configuration missing'],
  ])('throws when %s is missing', async (envVar, expectedError) => {
    vi.stubEnv(envVar, '');

    await expect(exchangeAuth0Code('code', 'https://example.com/callback')).rejects.toThrow(
      expectedError,
    );
  });

  it('throws on non-200 response without copying the provider body', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      text: () => Promise.resolve('Invalid authorization code'),
    });

    await expect(exchangeAuth0Code('invalid-code', 'https://example.com/callback')).rejects.toThrow(
      'Auth0 token exchange failed with status 401',
    );
  });
});

describe('getAuth0UserInfo', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.stubEnv('AUTH0_DOMAIN', 'test.auth0.com');
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.unstubAllEnvs();
  });

  it('returns user info on success', async () => {
    const mockUserInfo = {
      sub: 'auth0|123456',
      name: 'Test User',
      email: 'test@example.com',
      email_verified: true,
    };

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(mockUserInfo),
    });

    const result = await getAuth0UserInfo('access-token');

    expect(result).toEqual(mockUserInfo);
    expect(globalThis.fetch).toHaveBeenCalledWith(
      'https://test.auth0.com/userinfo',
      expect.objectContaining({
        headers: { Authorization: 'Bearer access-token' },
      }),
    );
  });

  it('throws on non-200 response', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      text: () => Promise.resolve('Unauthorized'),
    });

    await expect(getAuth0UserInfo('invalid-token')).rejects.toThrow(
      'Auth0 userinfo failed with status 401',
    );
  });
});

describe('signState', () => {
  beforeEach(() => {
    vi.stubEnv('MCP_JWT_SECRET', 'test-secret-key-for-signing');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('throws when MCP_JWT_SECRET missing', async () => {
    vi.stubEnv('MCP_JWT_SECRET', '');

    const payload: StatePayload = {
      clientState: 'state',
      redirectUri: 'https://example.com/callback',
    };

    await expect(signState(payload)).rejects.toThrow('MCP_JWT_SECRET not configured');
  });
});

describe('verifyState', () => {
  beforeEach(() => {
    vi.stubEnv('MCP_JWT_SECRET', 'test-secret-key-for-signing');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns payload for valid token', async () => {
    const payload: StatePayload = {
      consentNonce: 'browser-nonce',
      clientState: 'client-state-123',
      redirectUri: 'https://example.com/callback',
    };

    const token = await signState(payload);
    const result = await verifyState(token);

    expect(result).toMatchObject({
      tokenUse: 'mcp_state',
      consentNonce: 'browser-nonce',
      clientState: 'client-state-123',
      redirectUri: 'https://example.com/callback',
    });
  });

  it('returns null for invalid token', async () => {
    const result = await verifyState('invalid-token');
    expect(result).toBeNull();
  });

  it('returns null for tampered token', async () => {
    const payload: StatePayload = {
      clientState: 'state',
      redirectUri: 'https://example.com/callback',
    };

    const token = await signState(payload);
    const tamperedToken = `${token.slice(0, -5)}XXXXX`;

    const result = await verifyState(tamperedToken);
    expect(result).toBeNull();
  });

  it('rejects consent tokens as state tokens', async () => {
    const token = await signConsent({
      consentNonce: 'browser-nonce',
      clientState: 'client-state',
      clientId: 'client-1',
      redirectUri: 'https://example.com/callback',
      resource: 'https://mcp.example.com/mcp',
      codeChallenge: 'challenge-123',
      codeChallengeMethod: 'S256',
    });

    await expect(verifyState(token)).resolves.toBeNull();
  });

  it('throws when MCP_JWT_SECRET missing', async () => {
    vi.stubEnv('MCP_JWT_SECRET', '');

    await expect(verifyState('some-token')).rejects.toThrow('MCP_JWT_SECRET not configured');
  });
});

describe('MCP consent tokens', () => {
  beforeEach(() => {
    vi.stubEnv('MCP_JWT_SECRET', 'test-secret-key-for-signing');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('signs and verifies consent payloads', async () => {
    const token = await signConsent({
      consentNonce: 'browser-nonce',
      clientState: 'client-state',
      clientId: 'client-1',
      redirectUri: 'https://example.com/callback',
      resource: 'https://mcp.example.com/mcp',
      codeChallenge: 'challenge-123',
      codeChallengeMethod: 'S256',
      responseType: 'code',
    });

    await expect(verifyConsent(token)).resolves.toEqual({
      tokenUse: 'mcp_consent',
      consentNonce: 'browser-nonce',
      clientState: 'client-state',
      clientId: 'client-1',
      redirectUri: 'https://example.com/callback',
      resource: 'https://mcp.example.com/mcp',
      codeChallenge: 'challenge-123',
      codeChallengeMethod: 'S256',
      responseType: 'code',
    });
  });

  it('rejects state tokens as consent tokens', async () => {
    const token = await signState({
      clientState: 'client-state',
      redirectUri: 'https://example.com/callback',
    });

    await expect(verifyConsent(token)).resolves.toBeNull();
  });

  it('returns null for tampered consent tokens', async () => {
    const token = await signConsent({
      consentNonce: 'browser-nonce',
      clientState: 'client-state',
      clientId: 'client-1',
      redirectUri: 'https://example.com/callback',
      resource: 'https://mcp.example.com/mcp',
      codeChallenge: 'challenge-123',
      codeChallengeMethod: 'S256',
    });

    await expect(verifyConsent(`${token.slice(0, -5)}XXXXX`)).resolves.toBeNull();
  });
});

describe('buildAuth0AuthorizeUrl', () => {
  beforeEach(() => {
    vi.stubEnv('AUTH0_DOMAIN', 'test.auth0.com');
    vi.stubEnv('AUTH0_CLIENT_ID', 'test-client-id');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('builds correct URL with all params', () => {
    const url = buildAuth0AuthorizeUrl('state-token', 'https://example.com/callback');

    expect(url).toContain('https://test.auth0.com/authorize?');
    expect(url).toContain('response_type=code');
    expect(url).toContain('client_id=test-client-id');
    expect(url).toContain('redirect_uri=https%3A%2F%2Fexample.com%2Fcallback');
    expect(url).toContain('state=state-token');
    expect(url).toContain('scope=openid+profile+email+offline_access');
  });

  it('builds on a full issuer URL, such as the local stack mock issuer', () => {
    vi.stubEnv('AUTH0_DOMAIN', 'http://127.0.0.1:3230/');
    const url = new URL(
      buildAuth0AuthorizeUrl('state-token', 'http://127.0.0.1:3211/mcp/callback'),
    );

    expect(url.origin + url.pathname).toBe('http://127.0.0.1:3230/authorize');
    expect(url.searchParams.get('state')).toBe('state-token');
  });
});

describe('auth0Issuer', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('turns a tenant host into its issuer URL', () => {
    vi.stubEnv('AUTH0_DOMAIN', 'tenant.us.auth0.com');
    expect(auth0Issuer()).toBe('https://tenant.us.auth0.com/');
  });

  it('keeps a full issuer URL with one trailing slash', () => {
    for (const domain of ['http://sbx.example.ts.net:3230/', 'http://sbx.example.ts.net:3230']) {
      vi.stubEnv('AUTH0_DOMAIN', domain);
      expect(auth0Issuer()).toBe('http://sbx.example.ts.net:3230/');
    }
  });
});
