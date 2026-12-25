import {
  DEFAULT_ATTENTION_THRESHOLD_TOKENS,
  MAX_ATTENTION_THRESHOLD_TOKENS,
  MIN_ATTENTION_THRESHOLD_TOKENS,
} from '@trace-flow/types';
import type { AgentContextBreakdownDimension } from './types';

export { DEFAULT_ATTENTION_THRESHOLD_TOKENS, MAX_ATTENTION_THRESHOLD_TOKENS };

export function resolveAttentionThreshold(value: string | null | undefined): number {
  if (!value) return DEFAULT_ATTENTION_THRESHOLD_TOKENS;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_ATTENTION_THRESHOLD_TOKENS;
  return Math.max(
    MIN_ATTENTION_THRESHOLD_TOKENS,
    Math.min(Math.floor(parsed), MAX_ATTENTION_THRESHOLD_TOKENS),
  );
}

/** First 1,000-token bin strictly above the threshold used by the context-health pipe. */
export function highContextMinimum(threshold: number): number {
  return (Math.floor(threshold / 1000) + 1) * 1000;
}

export function buildContextHealthParams({
  filterParams,
  models,
  attentionThresholdTokens,
  dimension,
  limit,
}: {
  filterParams: Record<string, string | number>;
  models: string[];
  attentionThresholdTokens: number;
  dimension?: AgentContextBreakdownDimension;
  limit?: number;
}): Record<string, string | number> {
  const params: Record<string, string | number> = {
    ...filterParams,
    attention_threshold_tokens: attentionThresholdTokens,
  };
  if (models.length > 0) params.models = models.join(',');
  if (dimension) params.dimension = dimension;
  if (limit !== undefined) params.limit = limit;
  return params;
}
