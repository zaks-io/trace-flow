import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OPENROUTER_CATALOG_KEY,
  OPENROUTER_MODELS_URL,
  OPENROUTER_PRICING_TTL_SECONDS,
} from '@trace-flow/pricing';
import { internal } from '../_generated/api';
import { initConvexTest } from './convexTest.setup';

const jev = {
  id: 'typesafe/jev-1.13',
  canonical_slug: 'typesafe/jev-1.13-20260917',
  pricing: { prompt: '0.000000042', completion: '0' },
};
const alias = {
  id: '~typesafe/jev-latest',
  alias_target: { slug: jev.id },
  pricing: { prompt: '0.0001', completion: '0' },
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'test-account');
  vi.stubEnv('CLOUDFLARE_API_TOKEN', 'test-token');
  vi.stubEnv('CLOUDFLARE_PRICING_KV_NAMESPACE_ID', 'test-namespace');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === OPENROUTER_MODELS_URL) {
        return Response.json({ data: [alias, jev] });
      }
      if (String(input).endsWith('/bulk')) {
        return Response.json({
          success: true,
          result: {
            successful_key_count: JSON.parse(String(init?.body)).length,
            unsuccessful_keys: [],
          },
        });
      }
      return new Response(null, { status: init?.method === 'GET' ? 404 : 200 });
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('OpenRouter catalog refresh', () => {
  it('refreshes decision model ids, canonical slugs, and aliases in both storage and KV', async () => {
    const t = initConvexTest();
    await expect(
      t.action(internal.billing.modelPricing.importFromOpenRouterInternal, {}),
    ).resolves.toEqual({ imported: 3 });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const rows = await t.query(internal.billing.modelPricing.listAll, {});
    expect(rows.map((row) => row.model).sort()).toEqual(
      [jev.id, jev.canonical_slug, alias.id].sort(),
    );
    expect(rows.every((row) => row.promptCostPerMillion === 42_000)).toBe(true);
    expect(rows.every((row) => row.completionCostPerMillion === 0)).toBe(true);
    const writes = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'PUT');
    expect(writes).toHaveLength(1);
    const [url, init] = writes[0]!;
    expect(new URL(String(url)).pathname).toMatch(/\/bulk$/);
    expect(JSON.parse(String(init?.body))).toEqual(
      expect.arrayContaining(
        [jev.id, jev.canonical_slug, alias.id].map((model) => ({
          key: `pricing:openrouter:${model}`,
          value: expect.stringContaining('"promptCostPerMillion":42000'),
          expiration_ttl: OPENROUTER_PRICING_TTL_SECONDS,
        })),
      ),
    );
  });

  it('stores and publishes long-context rates', async () => {
    const t = initConvexTest();
    const model = {
      id: 'openai/gpt-7',
      pricing: {
        prompt: '0.000005',
        completion: '0.00003',
        overrides: [{ min_prompt_tokens: 272_000, prompt: '0.00001', completion: '0.000045' }],
      },
    };
    const contextTier = {
      thresholdTokens: 272_001,
      promptCostPerMillion: 10_000_000,
      completionCostPerMillion: 45_000_000,
    };
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ data: [model] }));
    await t.action(internal.billing.modelPricing.importFromOpenRouterInternal, {});
    expect(await t.query(internal.billing.modelPricing.listAll, {})).toMatchObject([
      { provider: 'openrouter', model: model.id, contextTier },
    ]);

    vi.mocked(fetch)
      .mockClear()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ data: [model] }));
    await t.action(internal.billing.pricingSync.publishOpenRouterCatalog, {});
    const put = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(String(put?.[1]?.body)).rates[model.id]).toMatchObject({ contextTier });
  });

  it('publishes fallback prices in one write and preserves them on an empty refresh', async () => {
    const t = initConvexTest();
    await t.action(internal.billing.pricingSync.publishOpenRouterCatalog, {});
    const writes = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'PUT');
    expect(writes).toHaveLength(1);
    expect(decodeURIComponent(String(writes[0]![0]))).toContain(OPENROUTER_CATALOG_KEY);
    expect(JSON.parse(String(writes[0]![1]?.body)).rates['jev-latest']).toMatchObject({
      promptCostPerMillion: 42_000,
      completionCostPerMillion: 0,
    });
    vi.mocked(fetch)
      .mockClear()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ data: [] }));
    await expect(
      t.action(internal.billing.pricingSync.publishOpenRouterCatalog, {}),
    ).rejects.toThrow('no valid prices');
    expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  });

  it('skips identical rates in a reordered catalog and renews before expiry', async () => {
    const t = initConvexTest();
    await t.action(internal.billing.pricingSync.publishOpenRouterCatalog, {});
    const put = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(put).toBeDefined();
    const publication = String(put?.[1]?.body);

    vi.setSystemTime(Date.now() + 5 * 60_000);
    vi.mocked(fetch)
      .mockClear()
      .mockResolvedValueOnce(new Response(publication))
      .mockResolvedValueOnce(Response.json({ data: [jev, alias] }));
    await t.action(internal.billing.pricingSync.publishOpenRouterCatalog, {});
    expect(vi.mocked(fetch).mock.calls.map(([, init]) => init?.method)).toEqual(['GET', undefined]);

    vi.setSystemTime(Date.now() + 23 * 60 * 60_000);
    vi.mocked(fetch).mockClear().mockResolvedValueOnce(new Response(publication));
    await t.action(internal.billing.pricingSync.publishOpenRouterCatalog, {});
    const renewal = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(new URL(String(renewal?.[0])).searchParams.get('expiration_ttl')).toBe(
      String(OPENROUTER_PRICING_TTL_SECONDS),
    );
  });

  it('can deploy readers during an upstream outage when a prior publication exists', async () => {
    const t = initConvexTest();
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ updatedAt: 123, rates: {} }));
    await t.action(internal.billing.pricingSync.publishOpenRouterCatalog, { onlyIfMissing: true });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetch).mock.calls[0]![1]?.method).toBe('GET');
  });

  it('fails the deployment seed if the catalog is missing and the write is throttled', async () => {
    const t = initConvexTest();
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ data: [jev] }))
      .mockResolvedValueOnce(new Response(null, { status: 429 }));
    await expect(
      t.action(internal.billing.pricingSync.publishOpenRouterCatalog, { onlyIfMissing: true }),
    ).rejects.toThrow('HTTP 429');
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('preserves manual native rates when an importer attempts a concurrent replacement', async () => {
    const t = initConvexTest();
    const pricing = {
      provider: 'openai',
      model: 'manual',
      promptCostPerMillion: 42,
      completionCostPerMillion: 0,
    };
    await t.mutation(internal.billing.modelPricing.upsertInternal, {
      ...pricing,
      source: 'manual',
    });
    await t.mutation(internal.billing.modelPricing.upsertInternal, {
      ...pricing,
      promptCostPerMillion: 1,
      source: 'models.dev',
    });
    expect(
      await t.query(internal.billing.modelPricing.getInternal, {
        provider: pricing.provider,
        model: pricing.model,
      }),
    ).toMatchObject({ ...pricing, source: 'manual' });
  });

  it('preserves a manual override during refresh, republishing existing manual content once if unconfirmed', async () => {
    const t = initConvexTest();
    await t.mutation(internal.billing.modelPricing.upsertInternal, {
      provider: 'openrouter',
      model: alias.id,
      promptCostPerMillion: 21_000,
      completionCostPerMillion: 0,
      source: 'manual',
    });
    vi.setSystemTime(Date.now() + 30 * 60_000);
    await t.action(internal.billing.modelPricing.importFromOpenRouterInternal, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const manualRow = await t.query(internal.billing.modelPricing.getInternal, {
      provider: 'openrouter',
      model: alias.id,
    });
    expect(manualRow).toMatchObject({
      promptCostPerMillion: 21_000,
      source: 'manual',
      kvPublishedUpdatedAt: manualRow?.updatedAt,
    });
    const batch = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === 'PUT');
    const entries = JSON.parse(String(batch?.[1]?.body)) as {
      key: string;
      value: string;
      expiration_ttl?: number;
    }[];
    const manualEntry = entries.find((entry) => entry.key === `pricing:openrouter:${alias.id}`);
    expect(manualEntry).toBeDefined();
    expect(manualEntry?.expiration_ttl).toBeUndefined();
    expect(JSON.parse(manualEntry!.value)).toMatchObject({
      promptCostPerMillion: 21_000,
      completionCostPerMillion: 0,
      source: 'manual',
    });

    // Once confirmed, subsequent catalog refreshes (even OpenRouter TTL renewals) must not rewrite the manual override.
    vi.mocked(fetch).mockClear();
    vi.setSystemTime(Date.now() + 22 * 60 * 60_000);
    await t.action(internal.billing.modelPricing.importFromOpenRouterInternal, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const renewalBatch = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(
      JSON.parse(String(renewalBatch?.[1]?.body)).map((entry: { key: string }) => entry.key),
    ).not.toContain(`pricing:openrouter:${alias.id}`);
  });
});
