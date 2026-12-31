import { createServer } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  calculateCost,
  parseModelPricing,
  OPENROUTER_MODELS_URL,
  OPENROUTER_PRICING_TTL_SECONDS,
} from '@trace-flow/pricing';
import { api, internal } from '../_generated/api';
import { KV_BATCH_SIZE } from '../integrations/cloudflareApi';
import { initConvexTest } from './convexTest.setup';

const key = { provider: 'openrouter', model: 'example/model' };
const pricing = {
  ...key,
  promptCostPerMillion: 2,
  completionCostPerMillion: 4,
  source: 'openrouter' as const,
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'test-account');
  vi.stubEnv('CLOUDFLARE_API_TOKEN', 'test-token');
  vi.stubEnv('CLOUDFLARE_PRICING_KV_NAMESPACE_ID', 'test-namespace');
  vi.stubEnv('CLOUDFLARE_API_BASE_URL', 'https://cloudflare.test');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function setup() {
  const t = initConvexTest();
  await t.mutation(internal.billing.modelPricing.upsertInternal, pricing);
  return t;
}

describe('pricing KV synchronization', () => {
  it.each(['network', 'timeout', 429, 503] as const)(
    'recovers from a transient %s failure',
    async (failure) => {
      const t = await setup();
      const fetchMock = vi.fn().mockResolvedValue(new Response(''));
      if (failure === 'network') fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
      else if (failure === 'timeout')
        fetchMock.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'));
      else fetchMock.mockResolvedValueOnce(new Response('', { status: failure }));
      vi.stubGlobal('fetch', fetchMock);

      await expect(t.action(internal.billing.pricingSync.syncToKV, key)).resolves.toBeNull();
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const [url, request] = fetchMock.mock.calls[1]!;
      expect(decodeURIComponent(new URL(String(url)).pathname)).toContain(
        'pricing:openrouter:example/model',
      );
      expect(new URL(String(url)).searchParams.get('expiration_ttl')).toBe(
        String(OPENROUTER_PRICING_TTL_SECONDS),
      );
      expect(request.method).toBe('PUT');
      expect(JSON.parse(request.body)).toMatchObject({
        promptCostPerMillion: 2,
        completionCostPerMillion: 4,
        source: 'openrouter',
      });
      expect(request.signal).toBeInstanceOf(AbortSignal);
    },
  );

  it('fails after a bounded number of attempts', async () => {
    const t = await setup();
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    vi.stubGlobal('fetch', fetchMock);
    await t.action(internal.billing.pricingSync.syncToKV, key);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('"retryExhausted":true'));
  });

  it.each([400, 401, 403])('does not retry a permanent HTTP %s rejection', async (status) => {
    const t = await setup();
    const fetchMock = vi.fn().mockResolvedValue(new Response('rejected', { status }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(t.action(internal.billing.pricingSync.syncToKV, key)).rejects.toThrow(
      String(status),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fails immediately for missing configuration', async () => {
    const t = await setup();
    vi.stubEnv('CLOUDFLARE_PRICING_KV_NAMESPACE_ID', undefined);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(t.action(internal.billing.pricingSync.syncToKV, key)).rejects.toThrow(
      'Cloudflare pricing KV environment variables not set',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('re-reads current pricing after a failure', async () => {
    const t = await setup();
    const fetchMock = vi.fn().mockResolvedValue(new Response(''));
    fetchMock.mockImplementationOnce(async () => {
      await t.mutation(internal.billing.modelPricing.upsertInternal, {
        ...pricing,
        promptCostPerMillion: 9,
        source: 'manual',
      });
      throw new TypeError('fetch failed');
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(t.action(internal.billing.pricingSync.syncToKV, key)).resolves.toBeNull();
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const [url, request] = fetchMock.mock.calls[1]!;
    expect(JSON.parse(request.body)).toMatchObject({ promptCostPerMillion: 9, source: 'manual' });
    expect(new URL(String(url)).searchParams.has('expiration_ttl')).toBe(false);
  });

  it('stops retrying if pricing was removed before retry runs', async () => {
    const t = await setup();
    const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed'));
    vi.stubGlobal('fetch', fetchMock);
    await expect(t.action(internal.billing.pricingSync.syncToKV, key)).resolves.toBeNull();
    await t.run(async (ctx) => {
      const row = await ctx.db.query('modelPricing').first();
      await ctx.db.delete(row!._id);
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('bounds guarded delete retries when an ambiguously failed PUT races with row deletion', async () => {
    const t = await setup();
    let deleted = false;
    const methods: string[] = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      methods.push(init?.method ?? 'GET');
      if (!deleted) {
        deleted = true;
        await t.run(async (ctx) => {
          const row = await ctx.db.query('modelPricing').first();
          await ctx.db.delete(row!._id);
        });
      }
      throw new TypeError('fetch failed');
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(t.action(internal.billing.pricingSync.syncToKV, key)).resolves.toBeNull();
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(methods).toEqual(['PUT', 'DELETE', 'DELETE', 'DELETE', 'DELETE', 'DELETE']);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('"retryExhausted":true'));
  });

  it('writes pricing through a real HTTP endpoint after a transient failure', async () => {
    const t = await setup();
    const writes: unknown[] = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        writes.push(JSON.parse(Buffer.concat(chunks).toString()));
        response.writeHead(writes.length === 1 ? 503 : 200);
        response.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing HTTP test address');
    vi.stubEnv('CLOUDFLARE_API_BASE_URL', `http://127.0.0.1:${address.port}`);
    try {
      await expect(t.action(internal.billing.pricingSync.syncToKV, key)).resolves.toBeNull();
      // Advancing fake timers during the retry's real request fires the HTTP client's
      // connect timeout, so start the retry once and let its socket work use the real clock.
      vi.runAllTimers();
      vi.useRealTimers();
      await t.finishInProgressScheduledFunctions();
      expect(writes).toHaveLength(2);
      expect(writes[1]).toMatchObject({
        promptCostPerMillion: 2,
        completionCostPerMillion: 4,
        source: 'openrouter',
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});

describe('pricing import KV batches', () => {
  function result(count: number, unsuccessfulKeys: string[] = []) {
    return Response.json({
      success: true,
      result: { successful_key_count: count, unsuccessful_keys: unsuccessfulKeys },
    });
  }

  it.each(['OpenRouter', 'models.dev'] as const)(
    'batches changed %s models and makes zero KV writes for unchanged rates',
    async (source) => {
      const t = initConvexTest({ databaseQueries: KV_BATCH_SIZE });
      const models = Array.from({ length: KV_BATCH_SIZE + 1 }, (_, i) => `model-${i}`);
      const isOpenRouter = source === 'OpenRouter';
      const importPrices = isOpenRouter
        ? internal.billing.modelPricing.importFromOpenRouterInternal
        : internal.billing.modelPricing.importFromModelsDevInternal;
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === OPENROUTER_MODELS_URL) {
          return Response.json({
            data: models.map((model) => ({
              id: `test/${model}`,
              pricing: { prompt: '0.000001', completion: '0.000002' },
            })),
          });
        }
        if (String(input) === 'https://models.dev/api.json') {
          return Response.json({
            openai: {
              models: Object.fromEntries(
                models.map((model) => [model, { cost: { input: 1, output: 2, cache_read: 0.1 } }]),
              ),
            },
          });
        }
        expect(String(input)).toMatch(/\/bulk$/);
        expect(init?.method).toBe('PUT');
        return result(JSON.parse(String(init?.body)).length);
      });
      vi.stubGlobal('fetch', fetchMock);

      await expect(t.action(importPrices, {})).resolves.toMatchObject({ imported: models.length });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      const writes = fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT');
      expect(
        writes.map(([, init]) => JSON.parse(String(init?.body)).length).sort((a, b) => a - b),
      ).toEqual([1, KV_BATCH_SIZE]);
      const before = await t.query(internal.billing.modelPricing.listAll, {});

      fetchMock.mockClear();
      vi.setSystemTime(Date.now() + 60_000);
      await expect(t.action(importPrices, {})).resolves.toMatchObject({ imported: 0 });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(
        fetchMock.mock.calls.filter(([url]) => String(url).startsWith('https://cloudflare.test')),
      ).toHaveLength(0);
      expect(await t.query(internal.billing.modelPricing.listAll, {})).toEqual(before);

      // Renew expiring OpenRouter keys on subsequent imports (including off-schedule writes < 23h old)
      // while keeping non-expiring rows write-free.
      fetchMock.mockClear();
      vi.setSystemTime(Date.now() + 22 * 60 * 60_000);
      await expect(t.action(importPrices, {})).resolves.toMatchObject({ imported: 0 });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      const renewalWrites = fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT');
      if (isOpenRouter) {
        expect(
          renewalWrites
            .map(([, init]) => JSON.parse(String(init?.body)).length)
            .sort((a, b) => a - b),
        ).toEqual([1, KV_BATCH_SIZE]);
        fetchMock.mockClear();
        vi.setSystemTime(Date.now() + 60_000);
        await expect(t.action(importPrices, {})).resolves.toMatchObject({ imported: 0 });
        await t.finishAllScheduledFunctions(vi.runAllTimers);
        expect(
          fetchMock.mock.calls.filter(([url]) => String(url).startsWith('https://cloudflare.test')),
        ).toHaveLength(0);
      } else {
        expect(renewalWrites).toHaveLength(0);
        expect(await t.query(internal.billing.modelPricing.listAll, {})).toEqual(before);
      }
    },
  );

  it('republishes existing Opus prices with the one-hour rate and prices mixed writes', async () => {
    const t = initConvexTest();
    const opus = { provider: 'anthropic', model: 'claude-opus-5-6' };
    await t.run((ctx) =>
      ctx.db.insert('modelPricing', {
        ...opus,
        source: 'models.dev',
        promptCostPerMillion: 4_000_000,
        completionCostPerMillion: 20_000_000,
        cacheReadCostPerMillion: 200_000,
        cacheWriteCostPerMillion: 5_000_000,
        updatedAt: 1,
        kvPublishedUpdatedAt: 1,
      }),
    );
    const catalog = {
      anthropic: {
        models: {
          [opus.model]: { cost: { input: 4, output: 20, cache_read: 0.2, cache_write: 5 } },
        },
      },
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === 'https://models.dev/api.json') return Response.json(catalog);
      expect(String(input)).toMatch(/\/bulk$/);
      expect(init?.method).toBe('PUT');
      return result(1);
    });
    vi.stubGlobal('fetch', fetchMock);

    const refresh = internal.billing.modelPricing.importFromModelsDevInternal;
    await expect(t.action(refresh, {})).resolves.toEqual({ imported: 1, skipped: 0 });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const [, request] = fetchMock.mock.calls[1]!;
    const [entry] = JSON.parse(String(request?.body));
    expect(entry.key).toBe('pricing:anthropic:claude-opus-5-6');
    const rates = parseModelPricing(JSON.parse(entry.value));
    expect(rates.cacheWrite1hCostPerMillion).toBe(8_000_000);
    const mixed = { cacheCreation5mTokens: 1_000, cacheCreation1hTokens: 2_000 };
    expect(calculateCost(mixed, rates).totalCostMicrodollars).toBe(21_000);

    vi.setSystemTime(Date.now() + 60 * 60_000);
    await expect(t.action(refresh, {})).resolves.toEqual({ imported: 0, skipped: 1 });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);
  });

  it('retries a partially applied 429 and a partial bulk envelope without deleting prices', async () => {
    const t = await setup();
    const other = { provider: 'openai', model: 'example-other' };
    await t.mutation(internal.billing.modelPricing.upsertInternal, {
      ...pricing,
      ...other,
      source: 'models.dev',
    });
    const keyA = 'pricing:openrouter:example/model';
    const keyB = 'pricing:openai:example-other';
    const mirror = new Map([
      [keyA, 'old A'],
      [keyB, 'old B'],
      ['unrelated', 'keep'],
    ]);
    vi.stubEnv('AXIOM_TOKEN', 'test-axiom-private-token');
    vi.stubEnv('AXIOM_DOMAIN', 'https://axiom.test');
    const axiomEvents: unknown[] = [];
    let calls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith('https://axiom.test/')) {
        axiomEvents.push(...JSON.parse(String(init?.body)));
        return new Response(null);
      }
      expect(String(input)).toMatch(/\/bulk$/);
      expect(init?.method).toBe('PUT');
      calls++;
      const batch = JSON.parse(String(init?.body)) as { key: string; value: string }[];
      if (calls <= 2) {
        const applied = batch.find(({ key }) => key === keyA)!;
        mirror.set(applied.key, applied.value);
        return calls === 1
          ? new Response('test-kv-private-token', { status: 429 })
          : result(1, [keyB]);
      }
      for (const entry of batch) mirror.set(entry.key, entry.value);
      return result(batch.length);
    });
    vi.stubGlobal('fetch', fetchMock);
    await t.action(internal.billing.pricingSync.syncBatchToKV, { keys: [key, other] });
    expect(mirror.get(keyB)).toBe('old B');
    expect(mirror.get('unrelated')).toBe('keep');

    await t.mutation(internal.billing.modelPricing.upsertInternal, {
      ...pricing,
      ...other,
      promptCostPerMillion: 99,
      source: 'models.dev',
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(calls).toBe(3);
    expect(JSON.parse(mirror.get(keyB)!)).toMatchObject({ promptCostPerMillion: 99 });
    expect(mirror.get('unrelated')).toBe('keep');
    expect(axiomEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: 'convex.cloudflare_kv_sync_retry',
          data: expect.objectContaining({
            httpStatus: 429,
            attempt: 1,
            keyKind: 'pricing',
            cloudflareApiCalls: 1,
          }),
        }),
      ]),
    );
    expect(JSON.stringify(axiomEvents)).not.toMatch(
      /test-kv-private-token|test-axiom-private-token|test-token|example-other/,
    );
  });

  it('publishes changed default rows through bulk writes', async () => {
    const t = initConvexTest();
    const tokenIdentifier = 'pricing-admin';
    await t.run((ctx) =>
      ctx.db.insert('users', {
        tokenIdentifier,
        email: 'admin@example.test',
        enabled: true,
        isAdmin: true,
      }),
    );
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toMatch(/\/bulk$/);
      expect(init?.method).toBe('PUT');
      return result(JSON.parse(String(init?.body)).length);
    });
    vi.stubGlobal('fetch', fetchMock);
    const admin = t.withIdentity({ tokenIdentifier });
    const { synced } = await admin.action(api.billing.modelPricing.syncDefaults, {});
    expect(synced).toBeGreaterThan(0);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock).toHaveBeenCalledTimes(Math.ceil(synced / KV_BATCH_SIZE));

    fetchMock.mockClear();
    await expect(admin.action(api.billing.modelPricing.syncDefaults, {})).resolves.toEqual({
      synced: 0,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports throttled pages as pending rather than synced in syncAllToKV', async () => {
    const t = initConvexTest();
    const tokenIdentifier = 'pricing-admin-sync-all';
    await t.run(async (ctx) => {
      await ctx.db.insert('users', {
        tokenIdentifier,
        email: 'admin@example.test',
        enabled: true,
        isAdmin: true,
      });
      for (let i = 0; i < KV_BATCH_SIZE + 1; i++) {
        await ctx.db.insert('modelPricing', {
          provider: 'openai',
          model: `model-${i}`,
          promptCostPerMillion: 1_000,
          completionCostPerMillion: 2_000,
          source: 'models.dev',
          updatedAt: Date.now(),
        });
      }
    });

    let calls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toMatch(/\/bulk$/);
      expect(init?.method).toBe('PUT');
      calls++;
      if (calls === 2) return new Response('throttled', { status: 429 });
      return result(JSON.parse(String(init?.body)).length);
    });
    vi.stubGlobal('fetch', fetchMock);

    const admin = t.withIdentity({ tokenIdentifier });
    await expect(admin.action(api.billing.modelPricing.syncAllToKV, {})).resolves.toEqual({
      synced: KV_BATCH_SIZE,
      pending: 1,
    });

    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(calls).toBe(3);
  });

  it('repairs non-OpenRouter rows on the next unchanged catalog import after five failed KV writes, then makes zero writes', async () => {
    const t = initConvexTest();
    const models = ['model-a', 'model-b'];
    const payload = {
      openai: {
        models: Object.fromEntries(
          models.map((model) => [model, { cost: { input: 2, output: 6, cache_read: 0.2 } }]),
        ),
      },
    };
    let failKv = true;
    const published = new Map<string, string>();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === 'https://models.dev/api.json') {
        return Response.json(payload);
      }
      expect(String(input)).toMatch(/\/bulk$/);
      expect(init?.method).toBe('PUT');
      if (failKv) return new Response('unavailable', { status: 503 });
      const batch = JSON.parse(String(init?.body)) as { key: string; value: string }[];
      for (const entry of batch) published.set(entry.key, entry.value);
      return result(batch.length);
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      t.action(internal.billing.modelPricing.importFromModelsDevInternal, {}),
    ).resolves.toEqual({ imported: 2, skipped: 0 });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const failedWrites = fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT');
    expect(failedWrites).toHaveLength(5);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('"retryExhausted":true'));
    expect(published.size).toBe(0);

    const beforeRecovery = await t.query(internal.billing.modelPricing.listAll, {});
    expect(beforeRecovery.every((row) => row.kvPublishedUpdatedAt === undefined)).toBe(true);

    failKv = false;
    fetchMock.mockClear();
    vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
    await expect(
      t.action(internal.billing.modelPricing.importFromModelsDevInternal, {}),
    ).resolves.toEqual({ imported: 0, skipped: 2 });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const repairWrites = fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT');
    expect(repairWrites).toHaveLength(1);
    expect(Array.from(published.keys()).sort()).toEqual([
      'pricing:openai:model-a',
      'pricing:openai:model-b',
    ]);
    for (const rawValue of published.values()) {
      const parsed = JSON.parse(rawValue) as Record<string, unknown>;
      expect(parsed).toMatchObject({
        promptCostPerMillion: 2_000_000,
        completionCostPerMillion: 6_000_000,
        cacheReadCostPerMillion: 200_000,
        source: 'models.dev',
      });
      expect(parsed).not.toHaveProperty('kvPublishedUpdatedAt');
    }

    const afterRecovery = await t.query(internal.billing.modelPricing.listAll, {});
    expect(
      afterRecovery.every(
        (row) =>
          row.kvPublishedUpdatedAt !== undefined && row.kvPublishedUpdatedAt === row.updatedAt,
      ),
    ).toBe(true);

    fetchMock.mockClear();
    vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
    await expect(
      t.action(internal.billing.modelPricing.importFromModelsDevInternal, {}),
    ).resolves.toEqual({ imported: 0, skipped: 2 });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).startsWith('https://cloudflare.test')),
    ).toHaveLength(0);
    expect(await t.query(internal.billing.modelPricing.listAll, {})).toEqual(afterRecovery);
  });

  it('leaves an unconfirmed price to its pending retry when the next import runs', async () => {
    const t = initConvexTest();
    let throttled = true;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === 'https://models.dev/api.json') {
        return Response.json({
          openai: { models: { 'new-model': { cost: { input: 2, output: 6 } } } },
        });
      }
      if (throttled) {
        return new Response(null, { status: 429, headers: { 'Retry-After': '600' } });
      }
      return result((JSON.parse(String(init?.body)) as unknown[]).length);
    });
    vi.stubGlobal('fetch', fetchMock);
    const writes = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT');

    await t.action(internal.billing.modelPricing.importFromModelsDevInternal, {});
    await vi.advanceTimersByTimeAsync(0);
    await t.finishInProgressScheduledFunctions();
    expect(writes()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await t.action(internal.billing.modelPricing.importFromModelsDevInternal, {});
    await vi.advanceTimersByTimeAsync(0);
    await t.finishInProgressScheduledFunctions();
    expect(writes()).toHaveLength(1);

    throttled = false;
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(writes()).toHaveLength(2);
    const [row] = await t.query(internal.billing.modelPricing.listAll, {});
    expect(row?.kvPublishedUpdatedAt).toBe(row?.updatedAt);
  });

  it('republishes existing manual content during catalog import if unconfirmed, and repairs unconfirmed manual rows on unchanged admin re-save', async () => {
    const t = initConvexTest();
    const tokenIdentifier = 'pricing-admin-resave';
    await t.run((ctx) =>
      ctx.db.insert('users', {
        tokenIdentifier,
        email: 'admin@example.test',
        enabled: true,
        isAdmin: true,
      }),
    );
    const admin = t.withIdentity({ tokenIdentifier });
    const catalogManualRow = {
      provider: 'openai',
      model: 'manual-recovery-model',
      promptCostPerMillion: 7_000_000,
      completionCostPerMillion: 14_000_000,
      source: 'manual' as const,
    };
    const customManualRow = {
      provider: 'openai',
      model: 'custom-manual-only-model',
      promptCostPerMillion: 8_000_000,
      completionCostPerMillion: 16_000_000,
      source: 'manual' as const,
    };

    let failKv = true;
    const published = new Map<string, Record<string, unknown>>();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === 'https://models.dev/api.json') {
        return Response.json({
          openai: {
            models: {
              'manual-recovery-model': { cost: { input: 1, output: 2 } },
            },
          },
        });
      }
      if (failKv) return new Response('unavailable', { status: 503 });
      if (String(input).endsWith('/bulk')) {
        const batch = JSON.parse(String(init?.body)) as { key: string; value: string }[];
        for (const entry of batch) published.set(entry.key, JSON.parse(entry.value));
        return result(batch.length);
      }
      const kvKey = decodeURIComponent(new URL(String(input)).pathname.split('/values/')[1]!);
      published.set(kvKey, JSON.parse(String(init?.body)));
      return new Response('');
    });
    vi.stubGlobal('fetch', fetchMock);

    await admin.mutation(api.billing.modelPricing.upsert, catalogManualRow);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(5);

    failKv = false;
    fetchMock.mockClear();
    vi.setSystemTime(Date.now() + 30 * 60_000);
    await expect(
      t.action(internal.billing.modelPricing.importFromModelsDevInternal, {}),
    ).resolves.toEqual({ imported: 0, skipped: 1 });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);
    expect(published.get('pricing:openai:manual-recovery-model')).toMatchObject({
      promptCostPerMillion: 7_000_000,
      completionCostPerMillion: 14_000_000,
      source: 'manual',
    });
    const confirmedCatalogManual = await t.query(internal.billing.modelPricing.getInternal, {
      provider: 'openai',
      model: 'manual-recovery-model',
    });
    expect(confirmedCatalogManual?.kvPublishedUpdatedAt).toBe(confirmedCatalogManual?.updatedAt);

    // Once confirmed, neither subsequent catalog imports nor unchanged admin re-saves write to KV.
    fetchMock.mockClear();
    await expect(
      t.action(internal.billing.modelPricing.importFromModelsDevInternal, {}),
    ).resolves.toEqual({ imported: 0, skipped: 1 });
    await admin.mutation(api.billing.modelPricing.upsert, catalogManualRow);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);

    // A manual model absent from catalogs still repairs on unchanged admin re-save.
    failKv = true;
    await admin.mutation(api.billing.modelPricing.upsert, customManualRow);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    failKv = false;
    fetchMock.mockClear();
    await admin.mutation(api.billing.modelPricing.upsert, customManualRow);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const resavePuts = fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT');
    expect(resavePuts).toHaveLength(1);
    expect(published.get('pricing:openai:custom-manual-only-model')).toMatchObject({
      promptCostPerMillion: 8_000_000,
      completionCostPerMillion: 16_000_000,
      source: 'manual',
    });

    fetchMock.mockClear();
    await admin.mutation(api.billing.modelPricing.upsert, customManualRow);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
  });

  it('does not confirm a concurrent rate update when an older in-flight KV write finishes and repairs immediately', async () => {
    const t = initConvexTest();
    const target = { provider: 'openai', model: 'concurrent-model' };
    await t.mutation(internal.billing.modelPricing.upsertInternal, {
      ...target,
      promptCostPerMillion: 2_000_000,
      completionCostPerMillion: 4_000_000,
      source: 'models.dev',
    });

    let updatedConcurrently = false;
    const mirror = new Map<string, Record<string, unknown>>();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === 'https://models.dev/api.json') {
        return Response.json({
          openai: {
            models: {
              'concurrent-model': { cost: { input: 9, output: 4 } },
            },
          },
        });
      }
      if (!updatedConcurrently) {
        updatedConcurrently = true;
        // Same frozen timestamp as the first write: updatedAt must still advance so stale confirmation is ignored.
        await t.mutation(internal.billing.modelPricing.upsertInternal, {
          ...target,
          promptCostPerMillion: 9_000_000,
          completionCostPerMillion: 4_000_000,
          source: 'models.dev',
        });
        mirror.set('pricing:openai:concurrent-model', JSON.parse(String(init?.body)));
        return new Response('');
      }
      if (String(input).endsWith('/bulk')) {
        const batch = JSON.parse(String(init?.body)) as { key: string; value: string }[];
        for (const entry of batch) mirror.set(entry.key, JSON.parse(entry.value));
        return result(batch.length);
      }
      const kvKey = decodeURIComponent(new URL(String(input)).pathname.split('/values/')[1]!);
      mirror.set(kvKey, JSON.parse(String(init?.body)));
      return new Response('');
    });
    vi.stubGlobal('fetch', fetchMock);

    await t.action(internal.billing.pricingSync.syncToKV, target);
    const afterStaleWrite = await t.query(internal.billing.modelPricing.getInternal, target);
    expect(afterStaleWrite?.promptCostPerMillion).toBe(9_000_000);
    expect(afterStaleWrite?.kvPublishedUpdatedAt).toBeUndefined();

    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(mirror.get('pricing:openai:concurrent-model')).toMatchObject({
      promptCostPerMillion: 9_000_000,
      completionCostPerMillion: 4_000_000,
    });
    const repaired = await t.query(internal.billing.modelPricing.getInternal, target);
    expect(repaired?.kvPublishedUpdatedAt).toBe(repaired?.updatedAt);

    fetchMock.mockClear();
    await expect(
      t.action(internal.billing.modelPricing.importFromModelsDevInternal, {}),
    ).resolves.toEqual({ imported: 0, skipped: 1 });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
  });

  it('confirms legacy rows without kvPublishedUpdatedAt once on unchanged import and makes zero writes thereafter', async () => {
    const t = initConvexTest();
    const legacyUpdatedAt = Date.now() - 60 * 60_000;
    await t.run((ctx) =>
      ctx.db.insert('modelPricing', {
        provider: 'openai',
        model: 'legacy-model',
        promptCostPerMillion: 3_000_000,
        completionCostPerMillion: 9_000_000,
        source: 'models.dev',
        updatedAt: legacyUpdatedAt,
      }),
    );

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === 'https://models.dev/api.json') {
        return Response.json({
          openai: {
            models: {
              'legacy-model': { cost: { input: 3, output: 9 } },
            },
          },
        });
      }
      return result(JSON.parse(String(init?.body)).length);
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      t.action(internal.billing.modelPricing.importFromModelsDevInternal, {}),
    ).resolves.toEqual({ imported: 0, skipped: 1 });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);
    const confirmed = await t.query(internal.billing.modelPricing.getInternal, {
      provider: 'openai',
      model: 'legacy-model',
    });
    expect(confirmed?.updatedAt).toBe(legacyUpdatedAt);
    expect(confirmed?.kvPublishedUpdatedAt).toBe(legacyUpdatedAt);

    fetchMock.mockClear();
    await expect(
      t.action(internal.billing.modelPricing.importFromModelsDevInternal, {}),
    ).resolves.toEqual({ imported: 0, skipped: 1 });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
  });

  it('isolates malformed models.dev entries (including size 0 context thresholds) so valid models persist', async () => {
    const t = initConvexTest();
    const published = new Map<string, Record<string, unknown>>();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === 'https://models.dev/api.json') {
        return Response.json({
          anthropic: {
            models: {
              'claude-valid': { cost: { input: 3, output: 15, cache_read: 0.3 } },
              'claude-null-entry': null,
            },
          },
          openai: {
            models: {
              'gpt-zero-threshold': {
                cost: {
                  input: 5,
                  output: 25,
                  tiers: [{ input: 10, output: 45, tier: { type: 'context', size: 0 } }],
                },
              },
              'gpt-valid-tiered': {
                cost: {
                  input: 5,
                  output: 30,
                  tiers: [{ input: 10, output: 45, tier: { type: 'context', size: 272_000 } }],
                },
              },
              'gpt-negative-rate': { cost: { input: -1, output: 10 } },
              ['é'.repeat(249)]: { cost: { input: 1, output: 10 } },
              'gpt-malformed-tiers': {
                cost: { input: 2, output: 8, tiers: [null, { input: 4, output: 16 }] },
              },
            },
          },
        });
      }
      const batch = JSON.parse(String(init?.body)) as { key: string; value: string }[];
      for (const entry of batch) published.set(entry.key, JSON.parse(entry.value));
      return result(batch.length);
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      t.action(internal.billing.modelPricing.importFromModelsDevInternal, {}),
    ).resolves.toEqual({ imported: 4, skipped: 3 });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const rows = await t.query(internal.billing.modelPricing.listAll, {});
    expect(rows.map((row) => `${row.provider}:${row.model}`).sort()).toEqual([
      'anthropic:claude-valid',
      'openai:gpt-malformed-tiers',
      'openai:gpt-valid-tiered',
      'openai:gpt-zero-threshold',
    ]);
    const zeroThreshold = rows.find((row) => row.model === 'gpt-zero-threshold');
    expect(zeroThreshold).toMatchObject({
      promptCostPerMillion: 5_000_000,
      completionCostPerMillion: 25_000_000,
    });
    expect(zeroThreshold?.contextTier).toBeUndefined();

    const validTiered = rows.find((row) => row.model === 'gpt-valid-tiered');
    expect(validTiered?.contextTier).toMatchObject({
      thresholdTokens: 272_000,
      promptCostPerMillion: 10_000_000,
      completionCostPerMillion: 45_000_000,
    });

    expect(Array.from(published.keys()).sort()).toEqual([
      'pricing:anthropic:claude-valid',
      'pricing:openai:gpt-malformed-tiers',
      'pricing:openai:gpt-valid-tiered',
      'pricing:openai:gpt-zero-threshold',
    ]);
  });
});
