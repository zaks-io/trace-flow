import { parseModelPricing } from './catalog';
import type { ModelPricing } from './model-pricing';
import { OPENROUTER_CATALOG_KEY, type OpenRouterCatalog } from './openrouter';
import { catalogCandidates, type CatalogCandidate, type PricingStore } from './pricing';

function openRouterIds({ provider, model }: CatalogCandidate): string[] {
  if (provider === 'openrouter') return [model];
  const names = [model];
  if (provider === 'anthropic') {
    // Anthropic names a release claude-opus-5-6; OpenRouter lists the same one as claude-opus-5.6.
    names.push(model.replace(/-(\d{1,2})-(\d{1,2})(?=-|$)/, '-$1.$2'));
  }
  return names.map((name) => `${provider}/${name}`);
}

/**
 * Prices models that have no `pricing:` record yet from the catalog Convex publishes. All misses
 * from one reader share one KV read. A failed read rejects, so each caller decides whether to
 * retry or continue without a price. `providers` limits whose models OpenRouter may price.
 */
export function openRouterPricingReader(kv: PricingStore, providers?: readonly string[]) {
  let publication: Promise<OpenRouterCatalog | null> | undefined;
  return async (provider: string, model: string): Promise<ModelPricing | null> => {
    const ids = catalogCandidates(provider, model)
      .filter((candidate) => !providers || providers.includes(candidate.provider))
      .flatMap(openRouterIds);
    if (!ids.length) return null;

    publication ??= kv.get<OpenRouterCatalog>(OPENROUTER_CATALOG_KEY, 'json');
    const catalog = await publication;
    if (!catalog?.rates) return null;
    const { rates, updatedAt } = catalog;
    const id = ids.find((candidate) => Object.prototype.hasOwnProperty.call(rates, candidate));
    return id === undefined
      ? null
      : parseModelPricing({ ...rates[id], updatedAt, source: 'openrouter' });
  };
}
