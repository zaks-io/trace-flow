import { openRouterPricingReader, type ModelPricing, type PricingStore } from '@trace-flow/pricing';

/** Capture never waits on a price, so an unreadable catalog leaves this batch's misses unpriced. */
export function captureFallbackPricing(kv: PricingStore) {
  const read = openRouterPricingReader(kv);
  return async (provider: string, model: string): Promise<ModelPricing | null> => {
    try {
      return await read(provider, model);
    } catch {
      console.warn('Could not read the OpenRouter fallback price catalog');
      return null;
    }
  };
}
