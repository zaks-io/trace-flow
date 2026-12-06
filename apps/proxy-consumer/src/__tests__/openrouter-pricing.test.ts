import { describe, it, expect, vi } from 'vitest';
import { buildOpenRouterCatalog, OPENROUTER_CATALOG_KEY } from '@trace-flow/pricing';
import { openRouterPricingReader } from '../openrouter-pricing';

const jev = {
  id: 'typesafe/jev-1.13',
  canonical_slug: 'typesafe/jev-1.13-20260917',
  pricing: { prompt: '0.000000042', completion: '0' },
};
const catalog = buildOpenRouterCatalog(
  [
    jev,
    { ...jev, id: '~typesafe/jev-latest', alias_target: { slug: jev.id } },
    { pricing: jev.pricing, id: 'a/shared' },
    { pricing: jev.pricing, id: 'b/shared' },
    { ...jev, id: 'bad/rate', pricing: { prompt: '-1', completion: '1' } },
  ],
  123,
);

describe('published OpenRouter prices', () => {
  it.each([jev.id, jev.canonical_slug, '~typesafe/jev-latest', 'jev-latest', 'jev-1.13'])(
    'prices %s on first capture from the published snapshot',
    async (model) => {
      const kv = { get: vi.fn().mockResolvedValue(catalog) };
      await expect(openRouterPricingReader(kv)(model)).resolves.toMatchObject({
        promptCostPerMillion: 42_000,
        completionCostPerMillion: 0,
        updatedAt: 123,
        source: 'openrouter',
      });
      expect(kv.get).toHaveBeenCalledWith(OPENROUTER_CATALOG_KEY, 'json');
    },
  );
  it.each(['shared', 'other/jev-1.13', 'jev-1.14', 'bad/rate', 'constructor', '__proto__'])(
    'leaves %s unpriced',
    async (model) => {
      const kv = { get: vi.fn().mockResolvedValue(JSON.parse(JSON.stringify(catalog))) };
      await expect(openRouterPricingReader(kv)(model)).resolves.toBeNull();
    },
  );
  it('reads one publication for concurrent misses and refreshes on the next batch', async () => {
    const kv = { get: vi.fn().mockResolvedValueOnce(catalog).mockResolvedValueOnce(null) };
    const read = openRouterPricingReader(kv);
    const prices = await Promise.all([read(jev.id), read('jev-latest')]);
    expect(prices.every((price) => price?.promptCostPerMillion === 42_000)).toBe(true);
    expect(kv.get).toHaveBeenCalledTimes(1);
    await expect(openRouterPricingReader(kv)(jev.id)).resolves.toBeNull();
  });
  it('leaves unknown prices unset when the publication expires', async () => {
    await expect(openRouterPricingReader({ get: async () => null })(jev.id)).resolves.toBeNull();
  });
  it('keeps capture available through a fallback outage and retries on the next batch', async () => {
    const kv = {
      get: vi.fn().mockRejectedValueOnce(new Error('KV unavailable')).mockResolvedValue(catalog),
    };
    const read = openRouterPricingReader(kv);
    await expect(Promise.all([read(jev.id), read('jev-latest')])).resolves.toEqual([null, null]);
    expect(kv.get).toHaveBeenCalledTimes(1);
    await expect(openRouterPricingReader(kv)(jev.id)).resolves.toMatchObject({
      source: 'openrouter',
    });
  });
});
