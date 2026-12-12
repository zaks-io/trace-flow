import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, internal } from '../_generated/api';
import { initConvexTest } from './convexTest.setup';

const credential = {
  hashedSecret: 'test-credential-private-hash',
  orgId: 'old-org',
  userId: 'old-user',
  collectorId: 'collector',
  status: 'active' as const,
  createdAt: 100,
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'test-account');
  vi.stubEnv('CLOUDFLARE_API_TOKEN', 'test-kv-private-token');
  vi.stubEnv('CLOUDFLARE_KV_NAMESPACE_ID', 'subscriptions');
  vi.stubEnv('CLOUDFLARE_COLLECTOR_CREDS_NAMESPACE_ID', 'credentials');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Cloudflare KV retries', () => {
  it.each(['missing', 'revoked'] as const)(
    'retries deletion of a %s Collector Credential past the API lockout',
    async (state) => {
      const t = initConvexTest();
      if (state === 'revoked') {
        await t.run(async (ctx) => {
          const userId = await ctx.db.insert('users', {
            tokenIdentifier: 'owner',
            email: 'owner@example.test',
            enabled: true,
          });
          const orgId = await ctx.db.insert('organizations', { name: 'Org', ownerId: userId });
          await ctx.db.insert('collectorCredentials', {
            orgId,
            userId,
            hashedSecret: credential.hashedSecret,
            collectorId: credential.collectorId,
            status: 'revoked',
          });
        });
      }
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const times: number[] = [];
      const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        expect(init?.method).toBe('DELETE');
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        times.push(Date.now());
        return new Response(
          'private upstream details',
          times.length === 1 ? { status: 429, headers: { 'Retry-After': '90' } } : { status: 503 },
        );
      });
      vi.stubGlobal('fetch', fetchMock);
      await t.action(internal.integrations.cloudflare.syncCollectorCredToKV, credential);
      await t.finishAllScheduledFunctions(vi.runAllTimers);

      expect(times).toHaveLength(5);
      expect(times[1]! - times[0]!).toBe(93_000);
      expect(times[2]! - times[1]!).toBe(132_000);
      expect(times[4]! - times[0]!).toBeGreaterThan(300_000);
      const errors = vi
        .mocked(console.error)
        .mock.calls.flat()
        .filter(
          (item) =>
            typeof item === 'string' &&
            item.includes('convex.cloudflare_collector_revocation_failed'),
        );
      expect(errors).toHaveLength(1);
      expect(JSON.parse(String(errors[0]))).toMatchObject({
        level: 'error',
        data: {
          attempt: 5,
          keyKind: 'collector_credential',
          operation: 'delete',
          httpStatus: 503,
          cloudflareApiCalls: 1,
          retryExhausted: true,
        },
      });
      const diagnostics = JSON.stringify([...vi.mocked(console.warn).mock.calls, ...errors]);
      for (const value of [
        credential.hashedSecret,
        'test-kv-private-token',
        'private upstream details',
      ]) {
        expect(diagnostics).not.toContain(value);
      }
    },
  );

  it('retries a direct revocation after a timeout and accepts an already deleted key', async () => {
    const t = initConvexTest();
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    await t.action(internal.integrations.cloudflare.deleteCollectorCredFromKV, {
      hashedSecret: credential.hashedSecret,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(vi.mocked(console.error).mock.calls).toHaveLength(0);
  });

  it('publishes the current subscription status after repeated throttle responses', async () => {
    const t = initConvexTest();
    const { subId, orgId, ...subscription } = await t.run(async (ctx) => {
      const ownerId = await ctx.db.insert('users', {
        tokenIdentifier: 'owner',
        email: 'owner@example.test',
        enabled: true,
      });
      const orgId = await ctx.db.insert('organizations', { name: 'Org', ownerId });
      const subscription = {
        orgId,
        tier: 'pro' as const,
        monthlyUnits: 5,
        addonUnits: 0,
        status: 'active' as const,
        currentPeriodStart: 100,
        currentPeriodEnd: 200,
      };
      const subId = await ctx.db.insert('subscriptions', {
        ...subscription,
        currentPeriodOverageSpentCents: 0,
        addonPurchaseCount: 0,
      });
      return { subId, ...subscription };
    });

    const times: number[] = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      times.push(Date.now());
      if (times.length < 4) return new Response(null, { status: 429 });
      expect(JSON.parse(String(init?.body)).status).toBe('suspended');
      return new Response(null, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    await t.action(internal.integrations.cloudflare.syncSubscriptionToKV, {
      orgId,
      ...subscription,
    });
    await t.run((ctx) => ctx.db.patch(subId, { status: 'suspended' }));
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(times).toHaveLength(4);
    expect(times[3]! - times[0]!).toBeGreaterThan(300_000);
  });

  it('rejects a full sync requested by a non-admin', async () => {
    const t = initConvexTest();
    const tokenIdentifier = 'regular-user';
    await t.run((ctx) =>
      ctx.db.insert('users', {
        tokenIdentifier,
        email: 'user@example.test',
        enabled: true,
      }),
    );
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      t.withIdentity({ tokenIdentifier }).action(api.integrations.cloudflare.syncAll, {}),
    ).rejects.toThrow('Admin access required');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
