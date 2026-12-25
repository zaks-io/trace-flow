import { describe, expect, it } from 'vitest';
import { formatRatio, formatSignedPercentDelta, tailRiskTraceHref } from '../usageRisk';

describe('tailRiskTraceHref', () => {
  it('builds trace drilldown hrefs only when a trace id is present', () => {
    expect(
      tailRiskTraceHref({
        max_cost_trace_id: '0123456789abcdef0123456789abcdef',
      }),
    ).toBe('/app/trace/0123456789abcdef0123456789abcdef');
    expect(tailRiskTraceHref({ max_cost_trace_id: '' })).toBeNull();
    expect(tailRiskTraceHref({ max_cost_trace_id: null })).toBeNull();
    expect(tailRiskTraceHref({ max_cost_trace_id: 'not-a-trace-id' })).toBeNull();
  });
});

describe('ratio formatting', () => {
  it('formats ratios and nulls for compact table cells', () => {
    expect(formatRatio(1)).toBe('1.00x');
    expect(formatRatio(12.345)).toBe('12.3x');
    expect(formatRatio(null)).toBe('-');
  });

  it('keeps signed percent deltas explicit', () => {
    expect(formatSignedPercentDelta(100)).toBe('+100%');
    expect(formatSignedPercentDelta(-20.4)).toBe('-20%');
    expect(formatSignedPercentDelta(0.25)).toBe('+0.3%');
    expect(formatSignedPercentDelta(null)).toBe('-');
  });
});
