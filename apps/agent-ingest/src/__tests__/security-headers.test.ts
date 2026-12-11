import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { BASELINE_SECURITY_HEADERS } from '@trace-flow/utils/security-headers';
import { app } from '../index';
import type { AgentIngestEnv } from '../context';
import { envelope } from './factories';
import { makeEnv, validCredEntries } from './handler-fixture';
import {
  authHeaders,
  interceptAccepted,
  post,
  resetHandlerRequestMocks,
} from './handler-request-fixture';

function expectBaselineSecurityHeaders(res: Response): void {
  for (const [name, value] of Object.entries(BASELINE_SECURITY_HEADERS)) {
    expect(res.headers.get(name), `header ${name}`).toBe(value);
  }
}

describe('agent-ingest baseline security headers', () => {
  beforeEach(resetHandlerRequestMocks);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('applies baseline security headers to GET /healthz', async () => {
    const { env } = makeEnv();
    const res = await app.fetch(new Request('https://ingest.test/healthz'), env);

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('application/json');
    expect(await res.json()).toEqual({ status: 'ok' });
    expectBaselineSecurityHeaders(res);
  });

  it('applies baseline security headers to accepted POST /v1/ingest responses', async () => {
    const { env } = makeEnv({ creds: await validCredEntries() });
    interceptAccepted();

    const res = await post(env, JSON.stringify(envelope()), authHeaders);

    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ accepted: true });
    expectBaselineSecurityHeaders(res);
  });

  it('applies baseline security headers to POST /v1/ingest auth errors', async () => {
    const { env } = makeEnv({ creds: await validCredEntries() });

    const res = await post(env, JSON.stringify(envelope()), {
      'Content-Type': 'application/json',
    });

    expect(res.status).toBe(401);
    expectBaselineSecurityHeaders(res);
  });

  it('applies baseline security headers to POST /v1/ingest validation errors', async () => {
    const { env } = makeEnv({ creds: await validCredEntries() });

    const res = await post(env, 'not valid json', authHeaders);

    expect(res.status).toBe(400);
    expectBaselineSecurityHeaders(res);
  });

  it('applies baseline security headers to POST /internal/organization-erasure success and auth errors', async () => {
    const eraseOrganization = vi.fn(async () => ({ ready: true }));
    const env = {
      AGENT_INGEST_SHARED_SECRET: 'internal-secret',
      AGENT_CONSUMER: { eraseOrganization },
    } as unknown as AgentIngestEnv;

    const unauthorized = await app.fetch(
      new Request('https://ingest.test/internal/organization-erasure', {
        method: 'POST',
        body: JSON.stringify({ orgId: 'org-1' }),
      }),
      env,
    );
    expect(unauthorized.status).toBe(401);
    expectBaselineSecurityHeaders(unauthorized);

    const accepted = await app.fetch(
      new Request('https://ingest.test/internal/organization-erasure', {
        method: 'POST',
        headers: { Authorization: 'Bearer internal-secret' },
        body: JSON.stringify({ orgId: 'org-1' }),
      }),
      env,
    );
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ ready: true });
    expectBaselineSecurityHeaders(accepted);
  });

  it('applies baseline security headers to 404 responses for unknown routes', async () => {
    const { env } = makeEnv();
    const ctx = createExecutionContext();
    const res = await app.fetch(new Request('https://ingest.test/does-not-exist'), env, ctx);
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(404);
    expectBaselineSecurityHeaders(res);
  });

  it('applies baseline security headers when a handler throws an unhandled error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const env = {
      AGENT_INGEST_SHARED_SECRET: 'internal-secret',
      AGENT_CONSUMER: {
        eraseOrganization: vi.fn(async () => {
          throw new Error('boom');
        }),
      },
    } as unknown as AgentIngestEnv;

    const res = await app.fetch(
      new Request('https://ingest.test/internal/organization-erasure', {
        method: 'POST',
        headers: { Authorization: 'Bearer internal-secret' },
        body: JSON.stringify({ orgId: 'org-1' }),
      }),
      env,
    );

    expect(res.status).toBe(500);
    expectBaselineSecurityHeaders(res);
  });
});
