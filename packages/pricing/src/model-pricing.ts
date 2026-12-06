/** Rates that replace the base rates once a message's input context reaches `thresholdTokens`. */
export interface ContextTierPricing {
  /** Input-token context size at or above which the tier rates apply (inclusive). */
  thresholdTokens: number;
  promptCostPerMillion: number;
  completionCostPerMillion: number;
  cacheReadCostPerMillion?: number;
  cacheWriteCostPerMillion?: number;
  cacheWrite1hCostPerMillion?: number;
  reasoningCostPerMillion?: number;
}

export interface ModelRates {
  promptCostPerMillion: number;
  completionCostPerMillion: number;
  cacheReadCostPerMillion?: number;
  cacheWriteCostPerMillion?: number;
  cacheWrite1hCostPerMillion?: number;
  reasoningCostPerMillion?: number;
  /**
   * Context-tier override. `gpt-5.5` prices roughly 2x above a 200k-token context, and Codex runs
   * near a 258k window, so a flat rate would undercount those messages. When the message's input
   * context reaches `contextTier.thresholdTokens`, the tier rates replace the base rates for that
   * one message (any tier rate left unset falls back to the matching base rate).
   */
  contextTier?: ContextTierPricing;
}

export interface ServiceTierPricing extends ModelRates {
  /** Provider documentation for this explicit rate set. No inferred multipliers. */
  referenceUrl: string;
}

export interface ModelPricing extends ModelRates {
  serviceTiers?: Partial<Record<'flex' | 'priority' | 'batch', ServiceTierPricing>>;
  updatedAt: number;
  source: 'manual' | 'openrouter' | 'default' | 'models.dev';
}
