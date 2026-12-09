import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignJWT } from 'jose';
import {
  BODY_ACCESS_TOKEN_AUDIENCE,
  BODY_ACCESS_TOKEN_ISSUER,
  BODY_ACCESS_TOKEN_SCOPE,
  buildStoredBodyKey,
} from '@trace-flow/types';
import { encryptStoredBodyPayload } from '@trace-flow/utils';
import { apiApp } from '../index';

const SECRET = 'test-body-access-secret';
const ROOT_KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=';

function executionCtx() {
  return {
    tracing: {
      enterSpan: <T>(_name: string, callback: (span: Span) => T) =>
        callback({ isTraced: false, setAttribute: vi.fn(), end: vi.fn() }),
    },
    waitUntil: vi.fn(),
    passThroughOnException: vi.fn(),
  } as unknown as ExecutionContext;
}

async function signBodyToken(requestId = 'req_123') {
  return new SignJWT({
    sub: 'auth0|user-1',
    userId: 'j57axc8sefsfp6k28nx6c481js806pwv',
    orgId: 'org_123',
    requestId,
    scope: BODY_ACCESS_TOKEN_SCOPE,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(BODY_ACCESS_TOKEN_ISSUER)
    .setAudience(BODY_ACCESS_TOKEN_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime('60s')
    .sign(new TextEncoder().encode(SECRET));
}

function env(storageGet = vi.fn()) {
  return {
    SENTRY_ENVIRONMENT: 'development',
    BODY_ACCESS_JWT_SECRET: SECRET,
    CONVEX_SITE_URL: 'https://convex.test',
    BODY_ENCRYPTION_ROOT_KEY: ROOT_KEY,
    BODY_ENCRYPTION_KEY_ID: 'v1',
    STORAGE: { get: storageGet },
    BODIES_LIMITER: {
      limit: vi.fn().mockResolvedValue({ success: true }),
    },
  };
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(Response.json({ authorized: true, retentionDays: 7 })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function storedObject(body: string, overrides: Partial<R2ObjectBody> = {}) {
  return {
    text: vi.fn().mockResolvedValue(body),
    uploaded: new Date(),
    customMetadata: { orgId: 'org_123' },
    ...overrides,
  } as unknown as R2ObjectBody;
}

async function encryptedStoredObject(requestId: string, payload: unknown, orgId = 'org_123') {
  const encrypted = await encryptStoredBodyPayload(JSON.stringify(payload), {
    rootKeyBase64: ROOT_KEY,
    orgId,
    objectKey: buildStoredBodyKey(requestId),
  });

  return storedObject(JSON.stringify(encrypted), {
    customMetadata: { orgId },
  });
}

describe('GET /bodies/:requestId', () => {
  it('rejects missing authorization', async () => {
    const storageGet = vi.fn();

    const res = await apiApp.fetch(
      new Request('https://raw.trace-flow.dev/bodies/req_123'),
      env(storageGet),
      executionCtx(),
    );

    expect(res.status).toBe(401);
    expect(storageGet).not.toHaveBeenCalled();
  });

  it('returns stored bodies for a valid request-scoped token', async () => {
    const storageGet = vi.fn().mockResolvedValue(
      storedObject(
        JSON.stringify({
          requestBody: '{"prompt":"hi"}',
          responseBody: '{"output":"hello"}',
        }),
      ),
    );
    const token = await signBodyToken();

    const res = await apiApp.fetch(
      new Request('https://raw.trace-flow.dev/bodies/req_123', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      env(storageGet),
      executionCtx(),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(res.headers.get('Vary')).toContain('Authorization');
    await expect(res.json()).resolves.toEqual({
      requestBody: '{"prompt":"hi"}',
      responseBody: '{"output":"hello"}',
    });
    expect(storageGet).toHaveBeenCalledWith('bodies/req_123');
    expect(fetch).toHaveBeenCalledWith(
      'https://convex.test/worker/authorize-body-access',
      expect.objectContaining({
        body: JSON.stringify({
          sub: 'auth0|user-1',
          userId: 'j57axc8sefsfp6k28nx6c481js806pwv',
          orgId: 'org_123',
        }),
      }),
    );
    const authorizationRequest = vi.mocked(fetch).mock.calls[0];
    expect(new Headers(authorizationRequest?.[1]?.headers).get('authorization')).toBe(
      `Bearer ${SECRET}`,
    );
    expect(JSON.stringify(vi.mocked(fetch).mock.calls)).not.toContain(token);
  });

  it('rejects an otherwise valid token immediately after membership is revoked', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ authorized: false }));
    const storageGet = vi.fn();
    const token = await signBodyToken();

    const res = await apiApp.fetch(
      new Request('https://raw.trace-flow.dev/bodies/req_123', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      env(storageGet),
      executionCtx(),
    );

    expect(res.status).toBe(403);
    expect(storageGet).not.toHaveBeenCalled();
  });

  it('fails closed when live authorization is unavailable', async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error('control plane unavailable'));
    const storageGet = vi.fn();
    const token = await signBodyToken();

    const res = await apiApp.fetch(
      new Request('https://raw.trace-flow.dev/bodies/req_123', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      env(storageGet),
      executionCtx(),
    );

    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('1');
    expect(storageGet).not.toHaveBeenCalled();
  });

  it('decrypts encrypted stored bodies for a valid request-scoped token', async () => {
    const storageGet = vi.fn().mockResolvedValue(
      await encryptedStoredObject('req_123', {
        requestBody: '{"prompt":"encrypted"}',
        responseBody: '{"output":"decrypted"}',
      }),
    );
    const token = await signBodyToken();

    const res = await apiApp.fetch(
      new Request('https://raw.trace-flow.dev/bodies/req_123', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      env(storageGet),
      executionCtx(),
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      requestBody: '{"prompt":"encrypted"}',
      responseBody: '{"output":"decrypted"}',
    });
  });

  it('rejects bearer tokens that are not body access tokens', async () => {
    const storageGet = vi.fn();

    const res = await apiApp.fetch(
      new Request('https://raw.trace-flow.dev/bodies/req_123', {
        headers: { Authorization: 'Bearer auth0-access-token' },
      }),
      env(storageGet),
      executionCtx(),
    );

    expect(res.status).toBe(401);
    expect(storageGet).not.toHaveBeenCalled();
  });

  it('rejects body tokens minted for a different request ID', async () => {
    const storageGet = vi.fn();
    const token = await signBodyToken('req_other');

    const res = await apiApp.fetch(
      new Request('https://raw.trace-flow.dev/bodies/req_123', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      env(storageGet),
      executionCtx(),
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden', message: 'Request mismatch' });
    expect(storageGet).not.toHaveBeenCalled();
  });

  it('returns forbidden when the Body Object org does not match the token org', async () => {
    const storageGet = vi.fn().mockResolvedValue(
      storedObject(
        JSON.stringify({
          requestBody: '{"prompt":"hi"}',
          responseBody: '{"output":"hello"}',
        }),
        { customMetadata: { orgId: 'org_other' } },
      ),
    );
    const token = await signBodyToken();

    const res = await apiApp.fetch(
      new Request('https://raw.trace-flow.dev/bodies/req_123', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      env(storageGet),
      executionCtx(),
    );

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({
      error: 'Forbidden',
      message: 'Organization mismatch',
    });
  });

  it('returns not found when the Body Object is missing', async () => {
    const storageGet = vi.fn().mockResolvedValue(null);
    const token = await signBodyToken();

    const res = await apiApp.fetch(
      new Request('https://raw.trace-flow.dev/bodies/req_123', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      env(storageGet),
      executionCtx(),
    );

    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({ error: 'Bodies not found' });
  });

  it('applies a plan downgrade to an existing body on the next read', async () => {
    const storage = vi.fn().mockResolvedValue(
      storedObject(JSON.stringify({ requestBody: 'old', responseBody: null }), {
        uploaded: new Date(Date.now() - 10 * 86400000),
      }),
    );
    const token = await signBodyToken();
    const read = () =>
      apiApp.fetch(
        new Request('https://raw.trace-flow.dev/bodies/req_123', {
          headers: { Authorization: `Bearer ${token}` },
        }),
        env(storage),
        executionCtx(),
      );
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ authorized: true, retentionDays: 30 }));
    expect((await read()).status).toBe(200);
    expect((await read()).status).toBe(410);
  });

  it('fails closed when authorization lacks a valid window', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ authorized: true }));
    const storage = vi.fn();
    const token = await signBodyToken();
    const response = await apiApp.fetch(
      new Request('https://raw.trace-flow.dev/bodies/req_123', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      env(storage),
      executionCtx(),
    );
    expect(response.status).toBe(503);
    expect(storage).not.toHaveBeenCalled();
  });

  it('returns expired when the Body Object is outside the visibility window', async () => {
    const storageGet = vi.fn().mockResolvedValue(
      storedObject(
        JSON.stringify({
          requestBody: '{"prompt":"old"}',
          responseBody: '{"output":"old"}',
        }),
        { uploaded: new Date('2026-01-01T00:00:00.000Z') },
      ),
    );
    const token = await signBodyToken();

    const res = await apiApp.fetch(
      new Request('https://raw.trace-flow.dev/bodies/req_123', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      env(storageGet),
      executionCtx(),
    );

    expect(res.status).toBe(410);
    await expect(res.json()).resolves.toEqual({
      error: 'Bodies expired under current retention policy',
    });
  });

  it('returns not found when the Body Object payload is malformed', async () => {
    const storageGet = vi.fn().mockResolvedValue(storedObject('not json'));
    const token = await signBodyToken();

    const res = await apiApp.fetch(
      new Request('https://raw.trace-flow.dev/bodies/req_123', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      env(storageGet),
      executionCtx(),
    );

    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({ error: 'Bodies not found' });
  });

  it('bounds Convex authorization with an AbortSignal and fails closed on timeout', async () => {
    vi.mocked(fetch).mockImplementationOnce((_input, init) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return Promise.reject(new DOMException('The operation timed out', 'TimeoutError'));
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const storageGet = vi.fn();
    const token = await signBodyToken();

    const res = await apiApp.fetch(
      new Request('https://raw.trace-flow.dev/bodies/req_123', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      env(storageGet),
      executionCtx(),
    );

    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('1');
    expect(storageGet).not.toHaveBeenCalled();
    const errorLog = consoleError.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(errorLog).toContain('api.body_access_authorization_unavailable');
    expect(errorLog).toContain('"reason":"timeout"');
    expect(errorLog).not.toContain(token);
    expect(errorLog).not.toContain(SECRET);
  });

  it('classifies a stalled authorization response body as a timeout', async () => {
    const controller = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => {
        const timeoutError = new DOMException('The operation timed out', 'TimeoutError');
        controller.abort(timeoutError);
        return Promise.reject(timeoutError);
      },
    } as unknown as Response);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const storageGet = vi.fn();
    const token = await signBodyToken();

    const res = await apiApp.fetch(
      new Request('https://raw.trace-flow.dev/bodies/req_123', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      env(storageGet),
      executionCtx(),
    );

    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('1');
    expect(storageGet).not.toHaveBeenCalled();
    const errorLog = consoleError.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(errorLog).toContain('"reason":"timeout"');
  });
});
