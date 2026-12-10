import { parseModelPricing } from './catalog';
import type { ModelPricing } from './model-pricing';
import type { LLMTokenUsage } from '@trace-flow/types';

/**
 * Per-message server-side cost calculation, shared by the proxy consumer and the agent consumer.
 * This package prices ONE message from its tokens + a resolved {@link ModelPricing} record and
 * nothing else — it does not own subagent dedup. The canonical Agent Session Authoring Cost rule
 * (count nested/sidechain usage, count tool-result subagent usage only when no matching sidechain
 * exists) lives once in SQL as `agent_priced_usage.pipe`, the sole runtime path for aggregation.
 */

export interface CostBreakdown {
  inputCostMicrodollars: number;
  outputCostMicrodollars: number;
  cacheReadCostMicrodollars: number;
  cacheWriteCostMicrodollars: number;
  reasoningCostMicrodollars: number;
  promptBaselineCostMicrodollars: number;
  cacheImpactCostMicrodollars: number;
  totalCostMicrodollars: number;
}

export interface PricingStore {
  get<T = unknown>(key: string, type: 'json'): Promise<T | null>;
}

/**
 * Extracts the model prefix by removing date suffixes (e.g., -20250929).
 * This allows pricing to be stored by model family rather than specific snapshots.
 */
function extractModelPrefix(model: string): string | null {
  // Jev snapshots are catalog identities; an unknown release must not inherit an older price.
  if (/^(?:~?typesafe\/)?jev-(?:\d|latest)/.test(model)) return null;
  const match = /^(.+)-\d{8}$/.exec(model);
  return match?.[1] ?? null;
}

export interface ResolvedPricing {
  key: string;
  pricing: ModelPricing;
}

async function lookupPricing(
  kv: PricingStore,
  provider: string,
  model: string,
): Promise<ResolvedPricing | null> {
  // Try exact match first
  const exactKey = `pricing:${provider}:${model}`;
  const exactMatch = await kv.get<ModelPricing>(exactKey, 'json');
  if (exactMatch) {
    return { key: exactKey, pricing: exactMatch };
  }

  // Fall back to prefix match (without date suffix)
  const prefix = extractModelPrefix(model);
  if (prefix) {
    const prefixKey = `pricing:${provider}:${prefix}`;
    const prefixMatch = await kv.get<ModelPricing>(prefixKey, 'json');
    if (prefixMatch) {
      return { key: prefixKey, pricing: prefixMatch };
    }
  }

  return null;
}

export async function resolvePricing(
  kv: PricingStore,
  provider: string,
  model: string,
): Promise<ResolvedPricing | null> {
  const resolved = await lookupPricing(kv, provider, model);
  return resolved ? { key: resolved.key, pricing: parseModelPricing(resolved.pricing) } : null;
}

const CANONICAL_CATALOG_PROVIDERS: Readonly<Record<string, string>> = {
  codex: 'openai',
  claude: 'anthropic',
  antigravity: 'google',
  muse: 'meta',
};

const ANTIGRAVITY_EFFORT_SUFFIX = /^(gemini-.+)-(?:low|medium|high|xhigh)$/;

/**
 * Returns the catalog base-model alias for a known provider/model variant, or null when the model
 * has no alias fallback. Exact catalog entries always win before this alias is consulted.
 */
export function resolveCatalogModelAlias(provider: string, model: string): string | null {
  if (provider === 'antigravity' || provider === 'google') {
    const match = ANTIGRAVITY_EFFORT_SUFFIX.exec(model);
    return match?.[1] ?? null;
  }
  if ((provider === 'meta' || provider === 'muse') && model === 'muse-wonder-full-1.0') {
    return 'muse-wonder-1.0';
  }
  return null;
}

/**
 * Infers the first-party model catalog provider for well-known model families when a multi-model
 * agent executor (`antigravity`, `muse`) runs a model outside its default catalog (for example,
 * a Muse session using `claude-opus-4-7` or `gpt-5.5`, or Antigravity using Claude).
 */
function inferModelCatalogProvider(model: string): string | undefined {
  const lower = model.toLowerCase();
  if (lower.startsWith('claude-')) return 'anthropic';
  if (lower.startsWith('gemini-')) return 'google';
  if (lower.startsWith('muse-') || lower.startsWith('llama-')) return 'meta';
  if (lower.startsWith('gpt-') || lower.startsWith('codex-') || /^o[134](?:$|[-.])/.test(lower)) {
    return 'openai';
  }
  return undefined;
}

function canonicalCatalogProviders(provider: string, model: string): string[] {
  const providers: string[] = [];
  const pushUnique = (candidate: string | undefined) => {
    if (candidate && candidate !== provider && !providers.includes(candidate)) {
      providers.push(candidate);
    }
  };
  if (provider === 'muse' || provider === 'antigravity') {
    pushUnique(inferModelCatalogProvider(model));
  }
  if (Object.prototype.hasOwnProperty.call(CANONICAL_CATALOG_PROVIDERS, provider)) {
    pushUnique(CANONICAL_CATALOG_PROVIDERS[provider]);
  }
  return providers;
}

/**
 * Resolves pricing with exact-match-before-alias precedence:
 *  1. Exact / date-stripped match under `provider`.
 *  2. If `provider` is a native executor/agent namespace (`codex`, `claude`, `antigravity`,
 *     `muse`), exact / date-stripped match under its canonical first-party catalog provider(s)
 *     (including inferred first-party family catalogs for multi-provider executors `muse` and
 *     `antigravity`, e.g. `claude-*` → `anthropic`).
 *  3. Known variant alias under `provider`.
 *  4. Known variant alias under the canonical first-party catalog provider(s).
 *
 * Checking canonical exact entries before executor base-model aliases ensures an exact variant
 * price (e.g. `pricing:google:gemini-4-neon-high`) is never shadowed by a base-model override on
 * the executor namespace (`pricing:antigravity:gemini-4-neon`).
 *
 * Invalid present catalog entries throw through {@link parseModelPricing} rather than falling
 * through to a lower-precedence key.
 */
export async function resolvePricingWithFallbacks(
  kv: PricingStore,
  provider: string,
  model: string,
): Promise<ResolvedPricing | null> {
  const canonicals = canonicalCatalogProviders(provider, model);

  const direct = await resolvePricing(kv, provider, model);
  if (direct) return direct;

  for (const canonical of canonicals) {
    const canonicalDirect = await resolvePricing(kv, canonical, model);
    if (canonicalDirect) return canonicalDirect;
  }

  const alias = resolveCatalogModelAlias(provider, model);
  if (alias) {
    const aliasDirect = await resolvePricing(kv, provider, alias);
    if (aliasDirect) return aliasDirect;
  }

  for (const canonical of canonicals) {
    const canonicalAlias = resolveCatalogModelAlias(canonical, model);
    if (canonicalAlias) {
      const resolved = await resolvePricing(kv, canonical, canonicalAlias);
      if (resolved) return resolved;
    }
  }

  return null;
}

export async function getPricing(
  kv: PricingStore,
  provider: string,
  model: string,
): Promise<ModelPricing | null> {
  return (await lookupPricing(kv, provider, model))?.pricing ?? null;
}

/**
 * Non-strict counterpart to {@link resolvePricingWithFallbacks} for callers that read legacy KV
 * rows without requiring full canonical provenance fields (`source`/`updatedAt`).
 */
export async function getPricingWithFallbacks(
  kv: PricingStore,
  provider: string,
  model: string,
): Promise<ModelPricing | null> {
  const canonicals = canonicalCatalogProviders(provider, model);

  const direct = await getPricing(kv, provider, model);
  if (direct) return direct;

  for (const canonical of canonicals) {
    const canonicalDirect = await getPricing(kv, canonical, model);
    if (canonicalDirect) return canonicalDirect;
  }

  const alias = resolveCatalogModelAlias(provider, model);
  if (alias) {
    const aliasDirect = await getPricing(kv, provider, alias);
    if (aliasDirect) return aliasDirect;
  }

  for (const canonical of canonicals) {
    const canonicalAlias = resolveCatalogModelAlias(canonical, model);
    if (canonicalAlias) {
      const resolved = await getPricing(kv, canonical, canonicalAlias);
      if (resolved) return resolved;
    }
  }

  return null;
}

/**
 * Resolves the rates to charge for this message. With no `contextTier`, or with an input context
 * below the tier threshold, the base rates apply unchanged. At or above the threshold, the tier
 * rates replace the base rates (each tier rate falling back to its base counterpart when unset).
 */
function resolveTierPricing(tokens: LLMTokenUsage, pricing: ModelPricing): ModelPricing {
  const tier = pricing.contextTier;
  if (!tier) {
    return pricing;
  }

  const contextTokens = tokens.promptTokens ?? 0;
  if (contextTokens < tier.thresholdTokens) {
    return pricing;
  }

  return {
    ...pricing,
    promptCostPerMillion: tier.promptCostPerMillion,
    completionCostPerMillion: tier.completionCostPerMillion,
    cacheReadCostPerMillion: tier.cacheReadCostPerMillion ?? pricing.cacheReadCostPerMillion,
    cacheWriteCostPerMillion: tier.cacheWriteCostPerMillion ?? pricing.cacheWriteCostPerMillion,
    cacheWrite1hCostPerMillion:
      tier.cacheWrite1hCostPerMillion ?? pricing.cacheWrite1hCostPerMillion,
    reasoningCostPerMillion: tier.reasoningCostPerMillion ?? pricing.reasoningCostPerMillion,
  };
}

export function calculateCost(
  tokens: LLMTokenUsage,
  pricing: ModelPricing,
  requestProvider?: string,
): CostBreakdown {
  const effective = resolveTierPricing(tokens, pricing);

  const promptTokens = tokens.promptTokens ?? 0;
  const uncachedInputTokens =
    tokens.uncachedInputTokens ??
    Math.max(0, promptTokens - (tokens.cacheReadTokens ?? 0) - (tokens.cacheCreationTokens ?? 0));
  const completionTokens = tokens.completionTokens ?? 0;
  const cacheReadTokens = tokens.cacheReadTokens ?? 0;
  const cacheCreationTokens = tokens.cacheCreationTokens ?? 0;
  const reasoningTokens = tokens.reasoningTokens ?? 0;

  const cacheReadCostPerMillion =
    effective.cacheReadCostPerMillion ?? effective.promptCostPerMillion;
  const cacheWriteCostPerMillion =
    effective.cacheWriteCostPerMillion ?? effective.promptCostPerMillion;
  const reasoningCostPerMillion =
    effective.reasoningCostPerMillion ?? effective.completionCostPerMillion;
  // Gemini's candidatesTokenCount excludes thoughtsTokenCount, so its buckets are disjoint and each
  // is priced in full. Every other provider (and the agent consumer, which passes none) counts
  // reasoning inside completion, so only the remainder is output. Clamping at zero keeps the full
  // Anthropic thinking estimate when a thinking-only or interrupted stream still reports
  // message_start's output of 0 or 1. Keyed on the request provider, not pricing.source, because
  // source records catalog provenance and may be overridden manually.
  const nonReasoningCompletionTokens =
    requestProvider === 'google'
      ? completionTokens
      : Math.max(0, completionTokens - reasoningTokens);

  // Calculate costs in microdollars
  // Formula: (tokens * pricePerMillion) / 1_000_000
  const inputCostMicrodollars = Math.round(
    (uncachedInputTokens * effective.promptCostPerMillion) / 1_000_000,
  );
  const outputCostMicrodollars = Math.round(
    (nonReasoningCompletionTokens * effective.completionCostPerMillion) / 1_000_000,
  );
  const cacheReadCostMicrodollars = Math.round(
    (cacheReadTokens * cacheReadCostPerMillion) / 1_000_000,
  );

  // Tiered cache write pricing: if a non-zero 5m/1h breakdown is available, price each tier
  // separately. Older Claude transcripts report the split as 0/0 while the aggregate is non-zero
  // (and the agent consumer always sets the split fields to 0), so gate on a positive split rather
  // than mere presence — otherwise a real cacheCreationTokens total would be priced at $0.
  const tokens5m = tokens.cacheCreation5mTokens ?? 0;
  const tokens1h = tokens.cacheCreation1hTokens ?? 0;
  let cacheWriteCostMicrodollars: number;
  if (tokens5m + tokens1h > 0) {
    // Falls back: 1h tier rate → 5m tier rate → prompt rate
    const cost1h = effective.cacheWrite1hCostPerMillion ?? cacheWriteCostPerMillion;
    cacheWriteCostMicrodollars =
      Math.round((tokens5m * cacheWriteCostPerMillion) / 1_000_000) +
      Math.round((tokens1h * cost1h) / 1_000_000);
  } else {
    cacheWriteCostMicrodollars = Math.round(
      (cacheCreationTokens * cacheWriteCostPerMillion) / 1_000_000,
    );
  }

  const reasoningCostMicrodollars = Math.round(
    (reasoningTokens * reasoningCostPerMillion) / 1_000_000,
  );

  const promptBaselineCostMicrodollars = Math.round(
    (promptTokens * effective.promptCostPerMillion) / 1_000_000,
  );
  // Positive values mean caching reduced prompt-side spend; negative values mean warmup writes
  // cost more than the no-cache baseline for this request.
  const cacheImpactCostMicrodollars =
    promptBaselineCostMicrodollars -
    (inputCostMicrodollars + cacheReadCostMicrodollars + cacheWriteCostMicrodollars);

  const totalCostMicrodollars =
    inputCostMicrodollars +
    outputCostMicrodollars +
    cacheReadCostMicrodollars +
    cacheWriteCostMicrodollars +
    reasoningCostMicrodollars;

  return {
    inputCostMicrodollars,
    outputCostMicrodollars,
    cacheReadCostMicrodollars,
    cacheWriteCostMicrodollars,
    reasoningCostMicrodollars,
    promptBaselineCostMicrodollars,
    cacheImpactCostMicrodollars,
    totalCostMicrodollars,
  };
}

export function microdollarsToDollars(microdollars: number): number {
  return microdollars / 1_000_000;
}

export function formatCostAsString(microdollars: number): string {
  // Format with up to 8 decimal places, stripping trailing zeros
  return parseFloat(microdollarsToDollars(microdollars).toFixed(8)).toString();
}
