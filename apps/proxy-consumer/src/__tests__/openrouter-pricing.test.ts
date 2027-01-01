import { afterEach, describe, it, expect, vi } from 'vitest';
import { buildOpenRouterCatalog } from '@trace-flow/pricing';
import { captureFallbackPricing } from '../openrouter-pricing';

const model = 'typesafe/jev-1.13';
const catalog = buildOpenRouterCatalog(
  [{ id: model, pricing: { prompt: '0.000000042', completion: '0' } }],
  123,
);

afterEach(() => vi.restoreAllMocks());

describe('fallback prices during capture', () => {
  it('keeps capture available through a fallback outage and retries on the next batch', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const kv = {
      get: vi.fn().mockRejectedValueOnce(new Error('KV unavailable')).mockResolvedValue(catalog),
    };
    const read = captureFallbackPricing(kv);
    await expect(
      Promise.all([read('openrouter', model), read('openrouter', 'jev-1.13')]),
    ).resolves.toEqual([null, null]);
    expect(kv.get).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('Could not read the OpenRouter fallback price catalog');
    await expect(captureFallbackPricing(kv)('openrouter', model)).resolves.toMatchObject({
      source: 'openrouter',
    });
  });
});
