import type { AgentMessageQueueFact, AgentSource, LLMTokenUsage } from '@trace-flow/types';
import {
  calculateCost,
  getPricingWithFallbacks,
  microdollarsToDollars,
  openRouterPricingReader,
  type ModelPricing,
} from '@trace-flow/pricing';

/**
 * Maps an agent `source` to the pricing namespace queried first. `antigravity` and `muse` keep
 * their own namespace so exact overrides win before `getPricingWithFallbacks` resolves to the
 * inferred first-party model-family catalog (`anthropic` / `openai` / `google` / `meta`) and
 * known effort/variant aliases. Cursor house models have no first-party fallback and resolve to
 * `null` unless explicitly cataloged.
 */
const SOURCE_PROVIDER: Record<AgentSource, string> = {
  claude: 'anthropic',
  codex: 'openai',
  cursor: 'cursor',
  antigravity: 'antigravity',
  muse: 'muse',
};

/**
 * Providers whose own list price OpenRouter repeats. Its Gemini listings carry discounts Google
 * does not offer, so a new Gemini model stays unpriced until models.dev lists it (ADR 0012).
 */
const OPENROUTER_LIST_PRICE_PROVIDERS = ['anthropic', 'openai', 'meta'];

/**
 * Resolves model pricing once per `(provider, model)` for the lifetime of one queue batch. A
 * backfill of thousands of messages across a handful of models makes O(distinct models) KV reads,
 * never one read per message. A resolved `null` is cached too, so unpriced models are not re-fetched.
 * A model without a record of its own is looked up in the published OpenRouter catalog. Either read
 * failing fails the delivery, because its retry can still price the message and a stored null cannot.
 */
export class PriceCache {
  private readonly cache = new Map<string, ModelPricing | null>();
  private readonly fallback: ReturnType<typeof openRouterPricingReader>;

  constructor(private readonly kv: KVNamespace) {
    this.fallback = openRouterPricingReader(kv, OPENROUTER_LIST_PRICE_PROVIDERS);
  }

  async resolve(provider: string, model: string): Promise<ModelPricing | null> {
    const key = `${provider}:${model}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const pricing =
      (await getPricingWithFallbacks(this.kv, provider, model)) ??
      (await this.fallback(provider, model));
    this.cache.set(key, pricing);
    return pricing;
  }
}

export const TOKEN_FIELDS = [
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_creation_tokens',
  'cache_creation_5m_tokens',
  'cache_creation_1h_tokens',
  'reasoning_tokens',
] as const;

/** A queued fact or a stored row. Both use the same names for token counts. */
export type MessageTokens = Pick<AgentMessageQueueFact, (typeof TOKEN_FIELDS)[number]>;

/** Agent Message token fields → the shared {@link LLMTokenUsage} pricing input. */
function toTokenUsage(fact: MessageTokens): LLMTokenUsage {
  return {
    // Full input context drives the context-tier threshold (e.g. gpt-5.5 above 200k); the billed
    // input is the explicit uncached + cache components below, so this never double-counts.
    promptTokens: fact.input_tokens + fact.cache_read_tokens + fact.cache_creation_tokens,
    uncachedInputTokens: fact.input_tokens,
    completionTokens: fact.output_tokens,
    cacheReadTokens: fact.cache_read_tokens,
    cacheCreationTokens: fact.cache_creation_tokens,
    cacheCreation5mTokens: fact.cache_creation_5m_tokens,
    cacheCreation1hTokens: fact.cache_creation_1h_tokens,
    reasoningTokens: fact.reasoning_tokens,
  };
}

export function messageCostUsd(tokens: MessageTokens, pricing: ModelPricing): number {
  return microdollarsToDollars(calculateCost(toTokenUsage(tokens), pricing).totalCostMicrodollars);
}

/**
 * Server-side cost for one Agent Message in dollars, or `null` when it cannot be priced honestly:
 * the source had no usable token data (`token_coverage === 'missing'`) or the model has no catalog
 * rate. `cost_usd` is the only Nullable column; a null here becomes a null at rest, not a `0`.
 */
export async function priceMessage(
  fact: AgentMessageQueueFact,
  source: AgentSource,
  cache: PriceCache,
): Promise<number | null> {
  if (fact.token_coverage === 'missing') {
    return null;
  }
  const provider = SOURCE_PROVIDER[source];
  const pricing = await cache.resolve(provider, fact.model);
  return pricing && messageCostUsd(fact, pricing);
}
