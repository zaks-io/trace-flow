import { describe, expect, it } from 'vitest';
import { GEN_AI, GEN_AI_COST, GEN_AI_USAGE, TRACE_FLOW } from '@trace-flow/otel-conventions';
import { requestAttributes as rows } from '@/components/requests/__tests__/requestFixtures';
import { getMetricScale, getSpanCost, getSpanModel, getSpanTokens } from '../agentGanttChartModel';
import { summarizeThroughput, summarizeTrace } from '../traceSummary';

function span(attributes: Record<string, string>) {
  return {
    SpanName: 'request',
    SpanAttributes: JSON.stringify(attributes),
    Duration: 1_000_000,
    Timestamp: 1_000_000,
  };
}

describe('trace summary', () => {
  it('keeps a sparse OTLP total without a breakdown or a request marker', () => {
    const attrs = { [GEN_AI_USAGE.TOTAL_TOKENS]: '17' };
    expect(summarizeTrace([span(attrs)])).toMatchObject({
      totalTokens: 17,
      tokens: { unclassified: 17 },
    });
    expect(getSpanTokens(attrs)).toBe(17);
  });

  it('retains zero timings and numeric JSON attributes from older spans', () => {
    const zero = {
      ...span({}),
      SpanAttributes: JSON.stringify({
        [GEN_AI.SERVER_TTFT]: 0,
        [GEN_AI.TOKENS_PER_SECOND]: 0,
        [GEN_AI_USAGE.OUTPUT_TOKENS]: 1,
      }),
    };
    expect(summarizeTrace([zero, span({ [GEN_AI.SERVER_TTFT]: '9' })])).toMatchObject({
      ttftMs: 0,
      tpsSpans: [{ tps: 0, outputTokens: 1 }],
    });
  });

  it('uses a stored request estimate only, even when component or provider costs exist', () => {
    const attrs = { ...rows.unpriced, [GEN_AI_COST.INPUT]: '0.01', [GEN_AI_COST.UPSTREAM]: '0.02' };
    expect(summarizeTrace([span(attrs)]).totalCost).toBeNull();
    expect(summarizeTrace([span({ [GEN_AI_COST.INPUT]: '0.01' })]).totalCost).toBe(0.01);
  });

  it('keeps the reported model namespace and counts Google proxy thoughts once', () => {
    const google = { ...rows.populated, [GEN_AI.SYSTEM]: 'google' };
    expect(summarizeTrace([span(google)]).totalTokens).toBe(1400);
    expect(
      summarizeTrace([span({ ...rows.exactZero, [GEN_AI.SYSTEM]: 'google' })]).totalTokens,
    ).toBe(120);
    const routed = {
      ...rows.populated,
      [GEN_AI.SYSTEM]: 'openrouter',
      [GEN_AI.REQUEST_MODEL]: 'openai/gpt-5',
    };
    expect(summarizeTrace([span(routed)]).models).toEqual(['openai/gpt-5']);
    expect(getSpanModel(routed)).toBe('openai/gpt-5');
  });

  it('explains that the estimate is partial even when a dollar amount is present', () => {
    const partial = {
      ...rows.exactZero,
      [GEN_AI_COST.TOTAL]: '0.000113',
      [TRACE_FLOW.COST_STATUS]: 'partial',
      [TRACE_FLOW.COST_REASONS]: 'cache_read_rate_missing',
    };
    expect(summarizeTrace([span(partial)])).toMatchObject({
      totalCost: 0.000113,
      notes: ['Cost: Partial. There is no price for cache reads.'],
    });
  });

  it('counts each token once', () => {
    const summary = summarizeTrace([span(rows.populated)]);
    expect(summary.totalTokens).toBe(1300);
    expect(summary.totalCost).toBe(0.004);
    expect(summary.notes).toEqual([]);
  });

  it('keeps an exact zero cost apart from an unknown one', () => {
    expect(summarizeTrace([span(rows.exactZero)]).totalCost).toBe(0);
    expect(summarizeTrace([span(rows.unknown)])).toMatchObject({
      totalTokens: null,
      totalCost: null,
      notes: ['Tokens: No token usage was recorded.', 'Cost: Pricing never ran for this request.'],
    });
  });

  it('includes a total that has no split', () => {
    const summary = summarizeTrace([span(rows.totalOnly)]);
    expect(summary.totalTokens).toBe(17);
    expect(summary.tokens.unclassified).toBe(17);
  });

  it('says how many requests a trace total leaves out', () => {
    const summary = summarizeTrace([span(rows.populated), span(rows.unknown), span(rows.unpriced)]);
    expect(summary.totalCost).toBe(0.004);
    expect(summary.notes).toEqual([
      'Tokens: 1 of 3 requests has missing or incomplete token details.',
      'Cost: 2 of 3 requests have no cost estimate.',
    ]);
  });
});

describe('timeline metrics', () => {
  it('does not present the provider as a model', () => {
    expect(getSpanModel({ [GEN_AI.SYSTEM]: 'openai' })).toBeNull();
    expect(getSpanModel(rows.exactZero)).toBe('openai/gpt-test');
  });

  it('keeps total-only and zero counts apart from missing usage', () => {
    expect(getSpanTokens(rows.totalOnly)).toBe(17);
    expect(getSpanTokens({ [GEN_AI_USAGE.INPUT_TOKENS]: '0' })).toBe(0);
    expect(getSpanTokens(rows.unknown)).toBeNull();
  });
});

describe('timeline scale', () => {
  it('shows only the origin when the only known cost is zero', () => {
    expect(getMetricScale([getSpanCost(rows.exactZero), null])).toEqual({ max: 0, positions: [0] });
  });

  it('omits the scale when all estimates are missing', () => {
    expect(getMetricScale([getSpanCost(rows.unpriced), getSpanCost(rows.unknown)])).toEqual({
      max: null,
      positions: [],
    });
  });

  it.each([0.000001, 0.0000002])('keeps the measured maximum of %s dollars', (cost) => {
    const value = getSpanCost({ [GEN_AI_COST.TOTAL]: String(cost) });
    expect(getMetricScale([0, null, value])).toEqual({ max: cost, positions: [0, 100] });
  });
});

describe('trace and subtree throughput', () => {
  function throughput(...rates: number[]) {
    const spans = rates.map((rate) =>
      span({ ...rows.exactZero, [GEN_AI.TOKENS_PER_SECOND]: String(rate) }),
    );
    return summarizeThroughput(summarizeTrace(spans).tpsSpans);
  }

  it('omits an average when zero and positive rates are mixed', () => {
    expect(throughput(0, 50)).toBeNull();
  });

  it('preserves measured zero and leaves absent rates unknown', () => {
    expect(throughput(0)?.avg).toBe(0);
    expect(throughput(0, 0)?.avg).toBe(0);
    expect(throughput()).toBeNull();
  });

  it('weights positive rates by elapsed generation time', () => {
    expect(throughput(25, 50)?.avg).toBeCloseTo(33.333);
  });
});
