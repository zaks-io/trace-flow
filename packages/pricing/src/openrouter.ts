import type { ContextTierPricing, ModelPricing, ModelRates } from './model-pricing';

const OPENROUTER_PRICE_MULTIPLIER = 1_000_000_000_000;
export const OPENROUTER_MODELS_URL =
  'https://openrouter.ai/api/v1/models?output_modalities=text,decisions';
export const OPENROUTER_PRICING_TTL_SECONDS = 24 * 60 * 60;

interface OpenRouterRates {
  prompt: string;
  completion: string;
  input_cache_read?: string;
  input_cache_write?: string;
  input_cache_write_1h?: string;
  internal_reasoning?: string;
}

export interface OpenRouterModel {
  id: string;
  canonical_slug?: string;
  alias_target?: { slug: string } | null;
  pricing: OpenRouterRates & {
    overrides?: (Partial<OpenRouterRates> & { min_prompt_tokens?: number })[];
  };
}

export function parseOpenRouterModelId(id: string): { provider: string; model: string } | null {
  const [provider, ...modelParts] = id.split('/');
  const model = modelParts.join('/');
  return provider && model ? { provider, model } : null;
}

function priceStringToMicrodollars(price: string | undefined): number | undefined {
  return price === undefined ? undefined : requiredPriceStringToMicrodollars(price);
}

function requiredPriceStringToMicrodollars(price: string): number {
  const numeric = typeof price === 'string' ? price.trim() : '';
  const value = /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(numeric) ? Number(numeric) : NaN;
  const rate = Math.round(value * OPENROUTER_PRICE_MULTIPLIER);
  if (!Number.isFinite(value) || value < 0 || !Number.isSafeInteger(rate)) {
    throw new Error('OpenRouter pricing rates must be finite, nonnegative numeric strings');
  }
  return rate;
}

function convertRates(pricing: OpenRouterRates): Omit<ModelRates, 'contextTier'> {
  return {
    promptCostPerMillion: requiredPriceStringToMicrodollars(pricing.prompt),
    completionCostPerMillion: requiredPriceStringToMicrodollars(pricing.completion),
    cacheReadCostPerMillion: priceStringToMicrodollars(pricing.input_cache_read),
    cacheWriteCostPerMillion: priceStringToMicrodollars(pricing.input_cache_write),
    cacheWrite1hCostPerMillion: priceStringToMicrodollars(pricing.input_cache_write_1h),
    reasoningCostPerMillion: priceStringToMicrodollars(pricing.internal_reasoning),
  };
}

/**
 * Long-context rates from `pricing.overrides`. An entry inherits every rate it omits from the base
 * price, applies strictly above `min_prompt_tokens`, and must be skipped when it carries any other
 * condition, such as a time of day. Our catalog holds one tier, so the lowest threshold wins.
 * https://openrouter.ai/docs/guides/overview/models#pricing-overrides
 */
function convertContextTier(pricing: OpenRouterModel['pricing']): ContextTierPricing | undefined {
  let lowest: ContextTierPricing | undefined;
  for (const { min_prompt_tokens: minPromptTokens, ...rates } of pricing.overrides ?? []) {
    if (minPromptTokens === undefined || !Object.keys(rates).every((key) => key in pricing)) {
      continue;
    }
    const thresholdTokens = minPromptTokens + 1;
    if (!Number.isSafeInteger(thresholdTokens) || thresholdTokens <= 0) {
      throw new Error('OpenRouter context thresholds must be nonnegative integers');
    }
    if (lowest && lowest.thresholdTokens <= thresholdTokens) continue;
    lowest = { thresholdTokens, ...convertRates({ ...pricing, ...rates }) };
  }
  return lowest;
}

export function convertOpenRouterModelRates(model: OpenRouterModel): ModelRates {
  return { ...convertRates(model.pricing), contextTier: convertContextTier(model.pricing) };
}

export function convertOpenRouterModelPricing(
  model: OpenRouterModel,
  updatedAt = Date.now(),
): ModelPricing {
  return {
    ...convertOpenRouterModelRates(model),
    updatedAt,
    source: 'openrouter',
  };
}

export function indexOpenRouterModels(models: OpenRouterModel[]): Map<string, OpenRouterModel> {
  const valid = new Map<string, OpenRouterModel>();
  const declaredIds = new Set<string>();
  for (const model of models) {
    try {
      if (!parseOpenRouterModelId(model.id)) continue;
      declaredIds.add(model.id);
      convertOpenRouterModelRates(model);
      valid.set(model.id, model);
    } catch {
      // A malformed catalog entry must not poison pricing for the remaining models.
    }
  }

  const index = new Map(valid);
  const canonicalModels = new Map<string, OpenRouterModel | null>();
  for (const model of valid.values()) {
    const target = model.alias_target?.slug;
    const resolved = target ? (valid.get(target) ?? model) : model;
    index.set(model.id, resolved);
    const canonical = model.canonical_slug;
    if (canonical && !declaredIds.has(canonical) && parseOpenRouterModelId(canonical)) {
      const existing = canonicalModels.get(canonical);
      canonicalModels.set(
        canonical,
        existing === undefined || existing?.id === resolved.id ? resolved : null,
      );
    }
  }
  // Batch variants can share a canonical slug with regular models. IDs take precedence,
  // and ambiguous secondary names must not select a rate based on catalog order.
  for (const [canonical, model] of canonicalModels) {
    if (model) index.set(canonical, model);
  }
  return index;
}

export function findOpenRouterModel(
  models: Map<string, OpenRouterModel>,
  model: string,
): OpenRouterModel | undefined {
  const exact = models.get(model);
  if (exact || model.includes('/')) return exact;

  // Native System One names omit the provider prefix; only a unique exact name is safe.
  let match: OpenRouterModel | undefined;
  for (const [id, entry] of models) {
    if (id.slice(id.lastIndexOf('/') + 1) !== model) continue;
    if (match && match.id !== entry.id) return undefined;
    match = entry;
  }
  return match;
}

// One publication makes newly discovered models available to every consumer on its first read.
export const OPENROUTER_CATALOG_KEY = 'catalog:openrouter:v1';

export interface OpenRouterCatalog {
  updatedAt: number;
  rates: Record<string, ModelRates>;
}

export function buildOpenRouterCatalog(
  models: OpenRouterModel[],
  updatedAt: number,
): OpenRouterCatalog {
  const index = indexOpenRouterModels(models);
  if (!index.size) throw new Error('OpenRouter returned no valid prices');
  const rates = new Map<string, ModelRates>();
  const bareNames = new Set<string>();
  for (const [id, entry] of index) {
    rates.set(id, convertOpenRouterModelRates(entry));
    bareNames.add(id.slice(id.lastIndexOf('/') + 1));
  }
  for (const name of bareNames) {
    const resolved = findOpenRouterModel(index, name);
    if (resolved) rates.set(name, convertOpenRouterModelRates(resolved));
  }
  return { updatedAt, rates: Object.fromEntries(rates) };
}
