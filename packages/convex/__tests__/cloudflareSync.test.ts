import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, internal } from '../_generated/api';
import { initConvexTest } from './convexTest.setup';
import { resumeSyncAll } from '../integrations/cloudflare';
import { KV_BATCH_SIZE } from '../integrations/cloudflareApi';

beforeEach(() => {
  vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'test-account');
  vi.stubEnv('CLOUDFLARE_API_TOKEN', 'test-token');
  vi.stubEnv('CLOUDFLARE_KV_NAMESPACE_ID', 'subscription-namespace');
  vi.stubEnv('CLOUDFLARE_COLLECTOR_CREDS_NAMESPACE_ID', 'collector-namespace');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'GET') return new Response('');
      return Response.json({
        success: true,
        result: { successful_key_count: JSON.parse(String(init?.body)).length },
      });
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('Cloudflare live KV sync', () => {
  it('resyncs subscriptions and active collector credentials with their existing payloads', async () => {
    const t = initConvexTest();
    const tokenIdentifier = 'https://auth.example/|auth0|kv-admin';
    const orgId = await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', {
        tokenIdentifier,
        email: 'kv-admin@example.com',
        enabled: true,
        isAdmin: true,
      });
      const orgId = await ctx.db.insert('organizations', { name: 'KV org', ownerId: userId });
      await ctx.db.patch(userId, { orgId });
      await ctx.db.insert('subscriptions', {
        orgId,
        tier: 'pro',
        status: 'active',
        monthlyUnits: 50_000,
        addonUnits: 10_000,
        currentPeriodStart: 100,
        currentPeriodEnd: 200,
        currentPeriodOverageSpentCents: 0,
        addonPurchaseCount: 1,
        autoOverage: true,
        overageCapCents: 500,
        cancelAtPeriodEnd: true,
      });
      await ctx.db.insert('apiKeys', {
        analyticsKeyId: `sha256:${'a'.repeat(64)}`,
        keyPrefix: 'unread-m',
        userId,
        orgId,
        expiresAt: Date.now() + 60_000,
      });
      for (let i = 0; i <= KV_BATCH_SIZE; i++) {
        await ctx.db.insert('collectorCredentials', {
          orgId,
          userId,
          hashedSecret: `active-hash-${i}`,
          collectorId: 'collector',
          status: 'active',
        });
      }
      await ctx.db.insert('collectorCredentials', {
        orgId,
        userId,
        hashedSecret: 'revoked-hash',
        collectorId: 'collector',
        status: 'revoked',
      });
      return orgId;
    });

    await expect(
      t.withIdentity({ tokenIdentifier }).action(api.integrations.cloudflare.syncAll, {}),
    ).resolves.toEqual({
      subSynced: 1,
      collectorCredSynced: KV_BATCH_SIZE + 2,
      retryScheduled: false,
    });

    const calls = vi.mocked(fetch).mock.calls;
    expect(calls).toHaveLength(4);
    const subscription = calls.find(([url]) => String(url).includes('subscription-namespace'))!;
    expect(String(subscription[0])).toMatch(/\/bulk$/);
    expect(subscription[1]?.method).toBe('PUT');
    const [sub] = JSON.parse(String(subscription[1]?.body));
    expect(sub.key).toBe(`sub:${orgId}`);
    expect(JSON.parse(sub.value)).toEqual({
      tier: 'pro',
      status: 'active',
      monthlyUnits: 50_000,
      addonUnits: 10_000,
      currentPeriodStart: 100,
      currentPeriodEnd: 200,
      autoOverage: true,
      overageCapCents: 500,
      cancelAtPeriodEnd: true,
    });
    const collectorBatches = calls
      .filter(
        ([url, init]) => String(url).includes('collector-namespace') && init?.method === 'PUT',
      )
      .map(([url, init]) => {
        expect(String(url)).toMatch(/\/bulk$/);
        expect(init?.method).toBe('PUT');
        return JSON.parse(String(init?.body)) as { key: string; value: string }[];
      });
    expect(collectorBatches.map((batch) => batch.length)).toEqual([KV_BATCH_SIZE, 1]);
    const collectors = collectorBatches.flat();
    const removal = calls.find(([url]) => String(url).includes('collector-namespace/bulk/delete'));
    expect(removal?.[1]?.method).toBe('POST');
    expect(JSON.parse(String(removal?.[1]?.body))).toEqual(['collector:revoked-hash']);
    expect(new Set(collectors.map(({ key }) => key))).toEqual(
      new Set(Array.from({ length: KV_BATCH_SIZE + 1 }, (_, i) => `collector:active-hash-${i}`)),
    );
    expect(JSON.parse(collectors[0]!.value)).toMatchObject({
      orgId,
      collectorId: 'collector',
      status: 'active',
      createdAt: expect.any(Number),
      userId: expect.any(String),
    });
  });

  it.each(['PUT', 'POST'])(
    'reconciles mixed credentials independently when %s is throttled',
    async (throttledMethod) => {
      vi.useFakeTimers();
      const t = initConvexTest();
      const tokenIdentifier = 'retry-admin';
      const rotated = await t.run(async (ctx) => {
        const userId = await ctx.db.insert('users', {
          tokenIdentifier,
          email: 'retry@example.test',
          enabled: true,
          isAdmin: true,
        });
        const orgId = await ctx.db.insert('organizations', { name: 'Org', ownerId: userId });
        await ctx.db.patch(userId, { orgId });
        for (const status of ['active', 'revoked'] as const) {
          await ctx.db.insert('collectorCredentials', {
            orgId,
            userId,
            hashedSecret: status,
            collectorId: 'collector',
            status,
          });
        }
        return ctx.db.insert('collectorCredentials', {
          orgId,
          userId,
          hashedSecret: 'rotated',
          collectorId: 'collector',
          status: 'active',
        });
      });
      const kv = new Set(['collector:revoked']);
      let throttled = false;
      const mock = vi.mocked(fetch).mockImplementation(async (_url, init) => {
        if (!throttled && init?.method === throttledMethod) {
          throttled = true;
          return new Response(null, { status: 429 });
        }
        const entries = JSON.parse(String(init?.body));
        if (init?.method === 'POST') {
          for (const key of entries) kv.delete(key);
        } else {
          for (const { key } of entries) kv.add(key);
        }
        return Response.json({ success: true, result: { successful_key_count: entries.length } });
      });
      const admin = t.withIdentity({ tokenIdentifier });
      await expect(admin.action(api.integrations.cloudflare.syncAll, {})).resolves.toEqual({
        subSynced: 0,
        collectorCredSynced: 0,
        retryScheduled: true,
      });
      expect(kv).toEqual(
        throttledMethod === 'PUT'
          ? new Set()
          : new Set(['collector:active', 'collector:rotated', 'collector:revoked']),
      );
      await t.run((ctx) => ctx.db.patch(rotated, { status: 'revoked' }));
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(mock).toHaveBeenCalledTimes(4);
      expect(kv).toEqual(new Set(['collector:active']));
    },
  );

  it('reports a newly inactive credential when cleanup scheduling fails after confirmed deletes', async () => {
    const records = [
      { key: 'collector:original', value: null },
      { key: 'collector:racing', value: '{}' },
    ];
    const runQuery = vi
      .fn()
      .mockResolvedValueOnce({ records, isDone: true })
      .mockResolvedValueOnce(['racing']);
    const runAfter = vi.fn().mockRejectedValue(new Error('private scheduler details'));
    const ctx = { runQuery, scheduler: { runAfter } };
    const args = { keyKind: 'collector_credential', cursor: null, retryCount: 4 };
    const action = resumeSyncAll as unknown as {
      _handler: (context: typeof ctx, input: typeof args) => Promise<unknown>;
    };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(action._handler(ctx, args)).rejects.toThrow('Cloudflare KV');
      expect(runAfter).toHaveBeenCalledWith(0, expect.anything(), { hashes: ['racing'] });
      expect(errors).toHaveBeenCalledOnce();
      const logged = errors.mock.calls.flat().join(' ');
      expect(logged).toContain('convex.cloudflare_collector_revocation_failed');
      expect(logged).not.toMatch(/original|racing|private scheduler details/);
    } finally {
      errors.mockRestore();
    }
  });

  it('clears a Collector Credential revoked while a bulk write is in flight', async () => {
    vi.useFakeTimers();
    const t = initConvexTest();
    const tokenIdentifier = 'racing-admin';
    const hashedSecret = 'racing-credential-hash';
    const credentialId = await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', {
        tokenIdentifier,
        email: 'admin@example.test',
        enabled: true,
        isAdmin: true,
      });
      const orgId = await ctx.db.insert('organizations', { name: 'Org', ownerId: userId });
      await ctx.db.patch(userId, { orgId });
      return ctx.db.insert('collectorCredentials', {
        orgId,
        userId,
        hashedSecret,
        collectorId: 'collector',
        status: 'active',
      });
    });

    const kv = new Set<string>();
    const mock = vi.mocked(fetch);
    mock.mockImplementationOnce(async (input, init) => {
      expect(String(input)).toMatch(/\/bulk$/);
      await t.run((ctx) => ctx.db.patch(credentialId, { status: 'revoked' }));
      for (const { key } of JSON.parse(String(init?.body))) kv.add(key);
      return Response.json({ success: true, result: { successful_key_count: 1 } });
    });
    mock.mockImplementationOnce(async (input, init) => {
      expect(String(input)).toMatch(/\/bulk\/delete$/);
      expect(init?.method).toBe('POST');
      for (const key of JSON.parse(String(init?.body))) kv.delete(key);
      return Response.json({ success: true, result: { successful_key_count: 1 } });
    });

    await t.withIdentity({ tokenIdentifier }).action(api.integrations.cloudflare.syncAll, {});
    expect(kv.has(`collector:${hashedSecret}`)).toBe(true);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(kv.has(`collector:${hashedSecret}`)).toBe(false);
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it('restores a suspension that races with a bulk subscription write', async () => {
    vi.useFakeTimers();
    const t = initConvexTest();
    const tokenIdentifier = 'subscription-admin';
    const subId = await t.run(async (ctx) => {
      const ownerId = await ctx.db.insert('users', {
        tokenIdentifier,
        email: 'admin@example.test',
        enabled: true,
        isAdmin: true,
      });
      const orgId = await ctx.db.insert('organizations', { name: 'Org', ownerId });
      return ctx.db.insert('subscriptions', {
        orgId,
        tier: 'pro',
        status: 'active',
        monthlyUnits: 50_000,
        addonUnits: 0,
        currentPeriodStart: 100,
        currentPeriodEnd: 200,
        currentPeriodOverageSpentCents: 0,
        addonPurchaseCount: 0,
      });
    });

    const mock = vi.mocked(fetch);
    mock.mockImplementationOnce(async (input, init) => {
      expect(String(input)).toMatch(/\/bulk$/);
      expect(JSON.parse(JSON.parse(String(init?.body))[0].value).status).toBe('active');
      await t.run((ctx) => ctx.db.patch(subId, { status: 'suspended' }));
      return Response.json({ success: true, result: { successful_key_count: 1 } });
    });
    mock.mockImplementationOnce(async (input, init) => {
      expect(decodeURIComponent(String(input))).toContain('/values/sub:');
      expect(JSON.parse(String(init?.body)).status).toBe('suspended');
      return new Response(null);
    });

    await t.withIdentity({ tokenIdentifier }).action(api.integrations.cloudflare.syncAll, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it('checks the subscription key for admin activation and reports missing records', async () => {
    const t = initConvexTest();
    const orgId = await t.run(async (ctx) => {
      const ownerId = await ctx.db.insert('users', {
        tokenIdentifier: 'kv-owner',
        email: 'kv-owner@example.com',
        enabled: true,
      });
      return ctx.db.insert('organizations', { name: 'KV org', ownerId });
    });
    await expect(
      t.action(internal.integrations.cloudflare.checkSubscriptionInKV, { orgId }),
    ).resolves.toBe(true);
    const [url, request] = vi.mocked(fetch).mock.calls[0];
    expect(decodeURIComponent(String(url))).toContain(`/values/sub:${orgId}`);
    expect(request?.method).toBe('GET');
    vi.mocked(fetch).mockResolvedValueOnce(new Response('', { status: 404 }));
    await expect(
      t.action(internal.integrations.cloudflare.checkSubscriptionInKV, { orgId }),
    ).resolves.toBe(false);
  });
});
