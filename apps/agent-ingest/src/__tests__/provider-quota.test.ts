import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { sha256Hex } from '@trace-flow/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../index';
import { CONVEX, makeEnv, SECRET, validCredEntries } from './handler-fixture';

const reading = {
  provider: 'codex',
  account_key: 'a'.repeat(64),
  account_hint: 'u***@example.com',
  plan: 'pro',
  windows: [
    {
      key: 'codex/primary',
      label: null,
      length_minutes: 10_080,
      used_percent: 72,
      resets_at: 1_798_322_338,
    },
  ],
};
const stored = {
  provider: 'codex',
  accountKey: 'a'.repeat(64),
  accountHint: 'u***@example.com',
  plan: 'pro',
  windows: [
    {
      key: 'codex/primary',
      label: null,
      lengthMinutes: 10_080,
      usedPercent: 72,
      resetsAt: 1_798_322_338,
    },
  ],
};

const convex = vi.fn<(request: Request) => Promise<Response>>();

beforeEach(() => {
  convex.mockReset();
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) =>
    convex(new Request(input, init)),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

const scoped = () => validCredEntries({ scopes: ['provider_quota'] });

async function post(
  env: ReturnType<typeof makeEnv>['env'],
  body: unknown,
  secret: string | null = SECRET,
): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await app.fetch(
    new Request('https://ingest.test/v1/provider-quota', {
      method: 'POST',
      headers: secret === null ? {} : { 'X-Trace-Flow-Collector-Secret': secret },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

describe('POST /v1/provider-quota', () => {
  it('saves readings under the credential identity and returns the current accounts', async () => {
    const { env, rateLimit, queueSend, deliveryPut } = makeEnv({ creds: await scoped() });
    let sent: { url: string; authorization: string | null; body: unknown } | undefined;
    convex.mockImplementation(async (request) => {
      sent = {
        url: request.url,
        authorization: request.headers.get('Authorization'),
        body: await request.json(),
      };
      return Response.json({ accounts: [{ ...stored, observedAt: 1_800_000_000_000 }] });
    });

    const res = await post(env, { readings: [reading] });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      accounts: [{ ...reading, observed_at: 1_800_000_000_000 }],
    });
    expect(sent).toEqual({
      url: `${CONVEX}/agent-ingest/provider-quota`,
      authorization: 'Bearer shared-secret',
      body: {
        orgId: 'org-1',
        userId: 'user-1',
        collectorId: 'collector-1',
        hashedSecret: await sha256Hex(SECRET),
        readings: [stored],
      },
    });
    expect(rateLimit).toHaveBeenCalledWith({ key: 'provider-quota:org-1' });
    expect(queueSend).not.toHaveBeenCalled();
    expect(deliveryPut).not.toHaveBeenCalled();
  });

  it('refuses a missing secret and a credential without the scope', async () => {
    const { env } = makeEnv({ creds: await validCredEntries() });
    expect((await post(env, { readings: [] }, null)).status).toBe(401);

    const res = await post(env, { readings: [] });
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({ error: 'scope_required' });
    expect(convex).not.toHaveBeenCalled();
  });

  it('refuses over the rate limit', async () => {
    const { env } = makeEnv({ creds: await scoped(), limitSuccess: false });
    expect((await post(env, { readings: [] })).status).toBe(429);
    expect(convex).not.toHaveBeenCalled();
  });

  it.each([
    ['text that is not JSON', '{', 400],
    ['a raw email', { readings: [{ ...reading, account_hint: 'user@example.com' }] }, 400],
    ['an oversized body', 'x'.repeat(33 * 1024), 413],
  ])('refuses %s before it reaches Convex', async (_label, body, status) => {
    const { env } = makeEnv({ creds: await scoped() });
    expect((await post(env, body)).status).toBe(status);
    expect(convex).not.toHaveBeenCalled();
  });

  it('passes on a scope refusal from Convex and reports every other failure as retryable', async () => {
    const { env } = makeEnv({ creds: await scoped() });

    convex.mockResolvedValueOnce(Response.json({ error: 'scope_required' }, { status: 403 }));
    expect((await post(env, { readings: [] })).status).toBe(403);

    convex.mockResolvedValueOnce(new Response('down', { status: 500 }));
    expect((await post(env, { readings: [] })).status).toBe(503);

    convex.mockRejectedValueOnce(new Error('network'));
    const res = await post(env, { readings: [] });
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toEqual({ error: 'quota_unavailable' });
  });
});
