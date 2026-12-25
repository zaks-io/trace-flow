import { GEN_AI, GEN_AI_USAGE, SOURCE_PROXY, TRACE_FLOW } from '@trace-flow/otel-conventions';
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
  const raw: unknown = attrs[key];
  if (typeof raw !== 'number' && (typeof raw !== 'string' || raw.trim() === '')) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

export function sumKnown(a: number | null, b: number | null): number | null {
  return a === null ? b : a + (b ?? 0);
}

function readCounts(attrs: Attributes) {
  const input = readStoredNumber(attrs, GEN_AI_USAGE.INPUT_TOKENS);
  const output = readStoredNumber(attrs, GEN_AI_USAGE.OUTPUT_TOKENS);
  const reported = readStoredNumber(attrs, GEN_AI_USAGE.TOTAL_TOKENS);
  // Google proxy output excludes thoughts. Imported v2 output already includes them.
  const thoughts =
    attrs[TRACE_FLOW.SOURCE] === SOURCE_PROXY && attrs[GEN_AI.SYSTEM] === 'google'
      ? readStoredNumber(attrs, GEN_AI_USAGE.REASONING_TOKENS)
      : null;
  const total = reported ?? sumKnown(sumKnown(input, output), thoughts);
  return {
    input,
    output,
    total,
    unclassified:
      readStoredNumber(attrs, GEN_AI_USAGE.UNCLASSIFIED_TOKENS) ??
      (input === null && output === null ? reported : null) ??
      0,
  };
}

/** Why the input, output and cache split is unknown, or null when every token has a type. */
function splitGap({
  input,
  output,
  total,
  unclassified,
}: ReturnType<typeof readCounts>): string | null {
  if (total === null) return NO_USAGE;
  if (unclassified > 0 && unclassified === total) {
    return `Only a total token count was recorded (${formatNumber(total)}).`;
  }
  if (unclassified > 0) return UNTYPED_TOKENS;
  if (input === null) return 'Input tokens were not recorded.';
  if (output === null) return 'Output tokens were not recorded.';
  return null;
}

export function readTotalTokens(attrs: Attributes): StoredMetric {
  const counts = readCounts(attrs);
  return { value: counts.total, note: splitGap(counts) };
}

/** A zero beside tokens of unknown type is a gap in the split, not a measured zero. */
function readTypedCount(attrs: Attributes, key: 'input' | 'output'): StoredMetric {
  const counts = readCounts(attrs);
  const count = counts[key];
  if (counts.unclassified > 0 || count === null) {
    return { value: count === 0 ? null : count, note: splitGap(counts) };
  }
  return { value: count, note: null };
}

export function readInputTokens(attrs: Attributes): StoredMetric {
  return readTypedCount(attrs, 'input');
}

export function readOutputTokens(attrs: Attributes): StoredMetric {
  return readTypedCount(attrs, 'output');
}

/**
 * Percentage of input tokens served from cache. Unlike `calculateCacheHitRate`, which takes counts
 * already defaulted to zero, this reads the stored fields, so a reported zero is 0% and a missing
 * count is unknown.
 */
export function readCacheHitRate(attrs: Attributes): StoredMetric {
  const counts = readCounts(attrs);
  if (counts.unclassified > 0 || counts.total === null)
    return { value: null, note: splitGap(counts) };
  const { input } = counts;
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
