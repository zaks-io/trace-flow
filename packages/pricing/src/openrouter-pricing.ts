import { parseModelPricing } from './catalog';
import type { ModelPricing } from './model-pricing';
import { OPENROUTER_CATALOG_KEY, type OpenRouterCatalog } from './openrouter';
import { catalogCandidates, type CatalogCandidate, type PricingStore } from './pricing';

function openRouterIds(provider: string, model: string): CatalogCandidate[] {
  // OpenRouter's own IDs are exact: a dated release can cost more or less than its family name.
  if (provider === 'openrouter') return [{ provider, model }];
  return catalogCandidates(provider, model).flatMap(firstPartyIds);
}

function firstPartyIds({ provider, model }: CatalogCandidate): CatalogCandidate[] {
  const names = [model];
  if (provider === 'anthropic') {
    // Anthropic names a release claude-opus-5-6; OpenRouter lists the same one as claude-opus-5.6.
    names.push(model.replace(/-(\d{1,2})-(\d{1,2})(?=-|$)/, '-$1.$2'));
  }
  return names.map((name) => ({ provider, model: `${provider}/${name}` }));
}

/**
 * Prices models that have no `pricing:` record yet from the catalog Convex publishes. All misses
 * from one reader share one KV read. A failed read rejects, so each caller decides whether to
 * retry or continue without a price. `providers` limits whose models OpenRouter may price.
 */
export function openRouterPricingReader(kv: PricingStore, providers?: readonly string[]) {
  let publication: Promise<OpenRouterCatalog | null> | undefined;
  return async (provider: string, model: string): Promise<ModelPricing | null> => {
    const ids = openRouterIds(provider, model)
      .filter((candidate) => !providers || providers.includes(candidate.provider))
      .map((candidate) => candidate.model);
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
