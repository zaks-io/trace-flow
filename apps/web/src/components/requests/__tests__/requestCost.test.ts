import { describe, expect, it } from 'vitest';
import { GEN_AI, GEN_AI_COST, GEN_AI_USAGE, TRACE_FLOW } from '@trace-flow/otel-conventions';
import { formatRequestCost, readRequestCost } from '../requestCost';
import { requestAttributes as rows } from './requestFixtures';

function without(attrs: Record<string, string>, ...keys: string[]): Record<string, string> {
  return Object.fromEntries(Object.entries(attrs).filter(([key]) => !keys.includes(key)));
}

describe('request cost', () => {
  it('keeps microdollar estimates and sub-microdollar provider charges distinct from zero', () => {
    expect(formatRequestCost(0)).toBe('$0');
    expect(formatRequestCost(0.000025)).toBe('$0.000025');
    expect(formatRequestCost(0.000113)).toBe('$0.000113');
    expect(formatRequestCost(0.000000125)).toBe('<$0.000001');
  });

  it('returns complete estimates, including an exact zero', () => {
    expect(readRequestCost(rows.populated)).toEqual({ value: 0.004, status: null, note: null });
    expect(readRequestCost(rows.exactZero)).toEqual({ value: 0, status: null, note: null });
  });

  it('separates pricing that never ran from a model without a price', () => {
    expect(readRequestCost(rows.unknown)).toEqual({
      value: null,
      status: 'Not Assessed',
      note: 'Pricing never ran for this request.',
    });
    expect(readRequestCost(rows.unpriced)).toEqual({
      value: null,
      status: 'Unpriced',
      note: 'There is no price for this model.',
    });
    expect(readRequestCost(rows.totalOnly)).toMatchObject({ value: null, status: 'Unpriced' });
  });

  it('keeps a partial estimate and says what it leaves out', () => {
    const partial = {
      ...rows.exactZero,
      [GEN_AI_COST.TOTAL]: '0.01',
      [TRACE_FLOW.COST_STATUS]: 'partial',
      [TRACE_FLOW.COST_REASONS]: 'cache_read_rate_missing,unclassified_tokens',
    };
    expect(readRequestCost(partial)).toEqual({
      value: 0.01,
      status: 'Partial',
      note: 'There is no price for cache reads. Some tokens were recorded without a type.',
    });
  });

  it('does not expose or guess at a reason it does not know', () => {
    const { note } = readRequestCost({ ...rows.unpriced, [TRACE_FLOW.COST_REASONS]: 'new_reason' });
    expect(note).toBe('Pricing gave a reason this page cannot read.');
  });

  it('flags a priced request whose amount is missing', () => {
    expect(readRequestCost(without(rows.exactZero, GEN_AI_COST.TOTAL))).toEqual({
      value: null,
      status: 'Unavailable',
      note: 'The stored cost could not be read.',
    });
  });

  it('explains a missing proxy estimate without replacing it with the provider cost', () => {
    const unpriced = {
      ...without(rows.populated, GEN_AI_COST.TOTAL),
      [GEN_AI_COST.UPSTREAM]: '0.02',
    };
    expect(readRequestCost(unpriced)).toEqual({
      value: null,
      status: 'Unavailable',
      note: 'No price was recorded for this model.',
    });
    expect(
      readRequestCost(without(unpriced, GEN_AI_USAGE.INPUT_TOKENS, GEN_AI_USAGE.OUTPUT_TOKENS))
        .note,
    ).toBe('No token usage was recorded.');
    expect(
      readRequestCost({
        ...without(unpriced, GEN_AI_USAGE.OUTPUT_TOKENS),
        [GEN_AI.OPERATION_NAME]: 'decision',
      }).note,
    ).toBe('Token usage was incomplete.');
  });
});
