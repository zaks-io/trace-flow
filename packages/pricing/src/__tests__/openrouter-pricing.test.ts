import { describe, it, expect, vi } from 'vitest';
import { buildOpenRouterCatalog, OPENROUTER_CATALOG_KEY } from '../openrouter';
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
    { id: 'anthropic/claude-opus-5.6', pricing: { prompt: '0.000004', completion: '0.00002' } },
    { id: 'anthropic/claude-opus-5', pricing: { prompt: '0.000005', completion: '0.000025' } },
    { id: 'anthropic/claude-3.5-haiku', pricing: { prompt: '0.0000008', completion: '0.000004' } },
    { id: 'deepseek/flash', pricing: { prompt: '0.00000005', completion: '0.0000002' } },
    {
      id: 'deepseek/flash-1017',
      canonical_slug: 'deepseek/flash-20261017',
      pricing: { prompt: '0.00000004', completion: '0.0000002' },
    },
    {
      id: 'deepseek/flash-1017:batch',
      canonical_slug: 'deepseek/flash-20261017',
      pricing: { prompt: '0.00000003', completion: '0.0000001' },
    },
    { id: 'openai/gpt-6-1', pricing: { prompt: '0.000001', completion: '0.000002' } },
    { id: 'openai/gpt-7.1', pricing: { prompt: '0.000003', completion: '0.000006' } },
    { id: 'google/gemini-5-flash', pricing: { prompt: '0.00000075', completion: '0.000003' } },
  ],
  123,
);
const published = () => ({ get: vi.fn().mockResolvedValue(JSON.parse(JSON.stringify(catalog))) });

describe('published OpenRouter prices', () => {
  it.each([jev.id, jev.canonical_slug, '~typesafe/jev-latest', 'jev-latest', 'jev-1.13'])(
    'prices %s on first capture from the published snapshot',
    async (model) => {
      const kv = published();
      await expect(openRouterPricingReader(kv)('openrouter', model)).resolves.toMatchObject({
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
      await expect(openRouterPricingReader(published())('openrouter', model)).resolves.toBeNull();
    },
  );

  it.each([
    ['anthropic', 'claude-opus-5-6', 4_000_000],
    ['anthropic', 'claude-opus-5-6-20261221', 4_000_000],
    ['anthropic', 'claude-opus-5-20260723', 5_000_000],
    ['anthropic', 'claude-3-5-haiku-20241022', 800_000],
    ['claude', 'claude-opus-5-6', 4_000_000],
    ['antigravity', 'claude-opus-5-6', 4_000_000],
    ['antigravity', 'gemini-5-flash-high', 750_000],
    ['codex', 'gpt-6-1', 1_000_000],
  ])('prices a %s request for %s', async (provider, model, promptCostPerMillion) => {
    await expect(openRouterPricingReader(published())(provider, model)).resolves.toMatchObject({
      promptCostPerMillion,
    });
  });

  it.each([
    ['anthropic', 'claude-opus-5-7'],
    ['anthropic', 'claude-opus-5-6-preview'],
    ['openai', 'gpt-7-1'],
    ['cursor', 'gpt-6-1'],
    ['openai', ''],
    ['openrouter', 'deepseek/flash-20261017'],
  ])('does not borrow a price for %s %s', async (provider, model) => {
    await expect(openRouterPricingReader(published())(provider, model)).resolves.toBeNull();
  });

  it('prices only the providers a caller accepts, without reading the catalog for others', async () => {
    const kv = published();
    const read = openRouterPricingReader(kv, ['anthropic']);
    await expect(read('google', 'gemini-5-flash')).resolves.toBeNull();
    await expect(read('antigravity', 'gemini-5-flash')).resolves.toBeNull();
    expect(kv.get).not.toHaveBeenCalled();
    await expect(read('antigravity', 'claude-opus-5-6')).resolves.not.toBeNull();
  });

  it('reads one publication for concurrent misses and refreshes with the next reader', async () => {
    const kv = { get: vi.fn().mockResolvedValueOnce(catalog).mockResolvedValueOnce(null) };
    const read = openRouterPricingReader(kv);
    const prices = await Promise.all([
      read('openrouter', jev.id),
      read('openrouter', 'jev-latest'),
    ]);
    expect(prices.every((price) => price?.promptCostPerMillion === 42_000)).toBe(true);
    expect(kv.get).toHaveBeenCalledTimes(1);
    await expect(openRouterPricingReader(kv)('openrouter', jev.id)).resolves.toBeNull();
  });

  it('leaves unknown prices unset when the publication expires', async () => {
    await expect(
      openRouterPricingReader({ get: async () => null })('openrouter', jev.id),
    ).resolves.toBeNull();
  });

  it('reports a failed read instead of answering that the model has no price', async () => {
    const kv = { get: vi.fn().mockRejectedValue(new Error('KV unavailable')) };
    await expect(openRouterPricingReader(kv)('openrouter', jev.id)).rejects.toThrow(
      'KV unavailable',
    );
  });
});
