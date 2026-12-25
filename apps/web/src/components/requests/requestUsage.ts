import { GEN_AI, GEN_AI_USAGE } from '@trace-flow/otel-conventions';
import { formatNumber } from '@/lib/format';
import { calculateUncachedInputTokens } from '@/lib/cacheMetrics';

type Attributes = Record<string, string>;

/** A metric as stored: `value` is null when it is unknown, and `note` says why or what it omits. */
export interface StoredMetric {
  value: number | null;
  note: string | null;
}

export interface TokenBuckets {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  unclassified: number;
}

export const NO_USAGE = 'No token usage was recorded.';
export const UNTYPED_TOKENS = 'Some tokens were recorded without a type.';

/** Stored attributes are strings; anything that is not a nonnegative number counts as unknown. */
export function readStoredNumber(attrs: Attributes, key: string): number | null {
  const raw = attrs[key];
  if (raw === undefined || raw.trim() === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function readCounts(attrs: Attributes) {
  const input = readStoredNumber(attrs, GEN_AI_USAGE.INPUT_TOKENS);
  const output = readStoredNumber(attrs, GEN_AI_USAGE.OUTPUT_TOKENS);
  const reported = readStoredNumber(attrs, GEN_AI_USAGE.TOTAL_TOKENS);
  const total =
    reported ?? (input === null && output === null ? null : (input ?? 0) + (output ?? 0));
  return {
    input,
    output,
    total,
    unclassified: readStoredNumber(attrs, GEN_AI_USAGE.UNCLASSIFIED_TOKENS) ?? 0,
  };
}

/** Why the input, output and cache split is unknown, or null when every token has a type. */
function splitGap(attrs: Attributes): string | null {
  const { input, output, total, unclassified } = readCounts(attrs);
  if (total === null) return NO_USAGE;
  if (total > 0 && (input ?? 0) + (output ?? 0) === 0) {
    return `Only a total token count was recorded (${formatNumber(total)}).`;
  }
  return unclassified > 0 ? UNTYPED_TOKENS : null;
}

export function readTotalTokens(attrs: Attributes): StoredMetric {
  const { total } = readCounts(attrs);
  return { value: total, note: splitGap(attrs) };
}

/** A zero beside tokens of unknown type is a gap in the split, not a measured zero. */
function readTypedCount(attrs: Attributes, count: number | null, missing: string): StoredMetric {
  const gap = splitGap(attrs);
  if (count === null) return { value: null, note: gap ?? missing };
  return count === 0 && gap !== null ? { value: null, note: gap } : { value: count, note: gap };
}

export function readInputTokens(attrs: Attributes): StoredMetric {
  return readTypedCount(attrs, readCounts(attrs).input, 'Input tokens were not recorded.');
}

export function readOutputTokens(attrs: Attributes): StoredMetric {
  return readTypedCount(attrs, readCounts(attrs).output, 'Output tokens were not recorded.');
}

/**
 * Percentage of input tokens served from cache. Unlike `calculateCacheHitRate`, which takes counts
 * already defaulted to zero, this reads the stored fields, so a reported zero is 0% and a missing
 * count is unknown.
 */
export function readCacheHitRate(attrs: Attributes): StoredMetric {
  const gap = splitGap(attrs);
  if (gap !== null) return { value: null, note: gap };
  const { input } = readCounts(attrs);
  const cacheRead = readStoredNumber(attrs, GEN_AI_USAGE.CACHE_READ_INPUT_TOKENS);
  if (cacheRead === null) return { value: null, note: 'Cache usage was not recorded.' };
  if (input === null) return { value: null, note: 'Input tokens were not recorded.' };
  if (input === 0) return { value: null, note: 'This request had no input tokens.' };
  return { value: Math.min((cacheRead / input) * 100, 100), note: null };
}

/** Whole percent, except that a small nonzero rate never reads as a measured zero. */
export function formatRequestCacheHitRate(percent: number): string {
  return percent > 0 && percent < 1 ? '<1%' : `${Math.round(percent)}%`;
}

/** Splits usage into buckets that do not overlap, or null when no usage was reported. */
export function readTokenBuckets(attrs: Attributes): TokenBuckets | null {
  const { input, output, total, unclassified } = readCounts(attrs);
  if (total === null) return null;
  const cacheRead = readStoredNumber(attrs, GEN_AI_USAGE.CACHE_READ_INPUT_TOKENS) ?? 0;
  const cacheWrite = readStoredNumber(attrs, GEN_AI_USAGE.CACHE_CREATION_INPUT_TOKENS) ?? 0;
  const reasoning = readStoredNumber(attrs, GEN_AI_USAGE.REASONING_TOKENS) ?? 0;
  // Output includes reasoning for every provider except Google, as in `calculateCost`.
  const reasoningInOutput = attrs[GEN_AI.SYSTEM] === 'google' ? 0 : reasoning;
  return {
    input: calculateUncachedInputTokens(
      input ?? 0,
      cacheRead,
      cacheWrite,
      readStoredNumber(attrs, GEN_AI_USAGE.INPUT_TOKENS_UNCACHED) ?? undefined,
    ),
    cacheRead,
    cacheWrite,
    output:
      readStoredNumber(attrs, GEN_AI_USAGE.OUTPUT_TOKENS_NON_REASONING) ??
      Math.max(0, (output ?? 0) - reasoningInOutput),
    reasoning,
    unclassified,
  };
}
