import { describe, expect, it } from 'vitest';
import { GEN_AI, GEN_AI_USAGE } from '@trace-flow/otel-conventions';
import { requestAttributes as rows } from '@/components/requests/__tests__/requestFixtures';
import { getSpanModel, getSpanTokens } from '../agentGanttChartModel';
import { summarizeTrace } from '../traceSummary';

function span(attributes: Record<string, string>) {
  return {
    SpanName: 'request',
    SpanAttributes: JSON.stringify(attributes),
    Duration: 1_000_000,
    Timestamp: 1_000_000,
  };
}

describe('trace summary', () => {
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
