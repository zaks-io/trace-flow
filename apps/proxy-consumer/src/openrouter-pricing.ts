import {
  OPENROUTER_CATALOG_KEY,
  parseModelPricing,
  type ModelPricing,
  type OpenRouterCatalog,
  type PricingStore,
} from '@trace-flow/pricing';

/** A queue batch shares one publication across all of its model misses. */
export function openRouterPricingReader(kv: PricingStore) {
  let publication: Promise<OpenRouterCatalog | null> | undefined;
  return async (model: string): Promise<ModelPricing | null> => {
    publication ??= kv.get<OpenRouterCatalog>(OPENROUTER_CATALOG_KEY, 'json').catch(() => {
      console.warn('Could not read the OpenRouter fallback price catalog');
      return null;
    });
    const catalog = await publication;
    if (!catalog?.rates || !Object.hasOwn(catalog.rates, model)) return null;
    return parseModelPricing({
      ...catalog.rates[model],
      updatedAt: catalog.updatedAt,
      source: 'openrouter',
    });
  };
}
