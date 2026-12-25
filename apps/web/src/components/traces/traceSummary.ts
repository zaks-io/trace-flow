import { isLLMRequestSpan, parseSpanAttributes, type TraceSpanRow } from '@trace-flow/spans';
import { GEN_AI, GEN_AI_COST, GEN_AI_USAGE } from '@trace-flow/otel-conventions';
import { formatModelDisplay } from '@/lib/format';
import { readRequestCost } from '@/components/requests/requestCost';
import {
  readStoredNumber,
  readTokenBuckets,
  readTotalTokens,
  type TokenBuckets,
} from '@/components/requests/requestUsage';

export type SummarySpan = Pick<
  TraceSpanRow,
  'SpanName' | 'SpanAttributes' | 'Duration' | 'Timestamp'
>;

type CostBuckets = Omit<TokenBuckets, 'unclassified'>;

export interface TraceSummary {
  requestCount: number;
  tokens: TokenBuckets;
  /** Null when no span recorded token usage. */
  totalTokens: number | null;
  cost: CostBuckets;
  /** Null when no span has a recorded estimate. */
  totalCost: number | null;
  notes: string[];
  ttftMs: number | null;
  totalDuration: number;
  tpsSpans: { tps: number; outputTokens: number }[];
  models: string[];
}

export function readCostBuckets(attrs: Record<string, string>): CostBuckets {
  const read = (key: string) => readStoredNumber(attrs, key) ?? 0;
  return {
    input: read(GEN_AI_COST.INPUT),
    cacheRead: read(GEN_AI_COST.CACHE_READ),
    cacheWrite: read(GEN_AI_COST.CACHE_CREATION),
    output: read(GEN_AI_COST.OUTPUT),
    reasoning: read(GEN_AI_COST.REASONING),
  };
}

export function sumBuckets(buckets: CostBuckets | TokenBuckets): number {
  return Object.values(buckets).reduce((sum, value) => sum + value, 0);
}

function addBuckets<K extends string>(total: Record<K, number>, addend: Record<K, number>): void {
  for (const key in total) total[key] = (total[key] + addend[key]) as Record<K, number>[typeof key];
}

/** A lone request states its reason; a larger trace says how many requests are affected. */
function gapNote(label: string, gap: string, reasons: string[], requestCount: number): string[] {
  if (reasons.length === 0) return [];
  if (requestCount === 1) return [`${label}: ${reasons[0]}`];
  const verb = reasons.length === 1 ? 'has' : 'have';
  return [`${label}: ${reasons.length} of ${requestCount} requests ${verb} ${gap}.`];
}

export function summarizeTrace(spans: SummarySpan[]): TraceSummary {
  const tokens = {
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
    unclassified: 0,
  };
  const cost = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 };
  const tpsSpans: TraceSummary['tpsSpans'] = [];
  const modelCosts = new Map<string, number>();
  const tokenGaps: string[] = [];
  const missingCosts: string[] = [];
  const partialCosts: string[] = [];
  let totalTokens: number | null = null;
  let totalCost: number | null = null;
  let ttftMs: number | null = null;
  let requestCount = 0;
  let start = Infinity;
  let end = 0;

  for (const span of spans) {
    const attrs = parseSpanAttributes(span.SpanAttributes);
    const buckets = readTokenBuckets(attrs);
    if (buckets) {
      addBuckets(tokens, buckets);
      totalTokens = (totalTokens ?? 0) + sumBuckets(buckets);
    }

    const costBuckets = readCostBuckets(attrs);
    addBuckets(cost, costBuckets);
    const requestCost = readRequestCost(attrs);
    // Other instrumentation can record cost parts without a total.
    const spanCost = requestCost.value ?? (sumBuckets(costBuckets) || null);
    if (spanCost !== null) totalCost = (totalCost ?? 0) + spanCost;

    if (isLLMRequestSpan(span)) {
      requestCount++;
      const tokenNote = readTotalTokens(attrs).note;
      if (tokenNote) tokenGaps.push(tokenNote);
      if (requestCost.note) {
        (requestCost.value === null ? missingCosts : partialCosts).push(requestCost.note);
      }
    }

    const tps = readStoredNumber(attrs, GEN_AI.TOKENS_PER_SECOND);
    if (tps) {
      tpsSpans.push({
        tps,
        outputTokens: readStoredNumber(attrs, GEN_AI_USAGE.OUTPUT_TOKENS) ?? 0,
      });
    }
    ttftMs ??= readStoredNumber(attrs, GEN_AI.SERVER_TTFT) || null;

    const requested = attrs[GEN_AI.REQUEST_MODEL];
    if (requested) {
      const display = formatModelDisplay(requested, attrs[GEN_AI.SYSTEM]);
      modelCosts.set(display, (modelCosts.get(display) ?? 0) + (spanCost ?? 0));
    }
    start = Math.min(start, span.Timestamp);
    end = Math.max(end, span.Timestamp + span.Duration);
  }

  return {
    requestCount,
    tokens,
    totalTokens,
    cost,
    totalCost,
    notes: [
      ...gapNote('Tokens', 'missing or incomplete token details', tokenGaps, requestCount),
      ...gapNote('Cost', 'no cost estimate', missingCosts, requestCount),
      ...gapNote('Cost', 'a partial cost estimate', partialCosts, requestCount),
    ],
    ttftMs,
    totalDuration: spans.length > 0 ? end - start : 0,
    tpsSpans,
    models: [...modelCosts].sort((a, b) => b[1] - a[1]).map(([model]) => model),
  };
}
