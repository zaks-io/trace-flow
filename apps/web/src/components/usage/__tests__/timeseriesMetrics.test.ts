import { describe, expect, it } from 'vitest';
import type { TimeseriesRow } from '../types';
import {
  isIsolatedPoint,
  timeseriesCaption,
  timeseriesPoints,
  TIMESERIES_METRICS,
} from '../timeseriesMetrics';

const ROW: TimeseriesRow = {
  bucket_start: '2026-12-01 00:00:00',
  request_count: 4,
  usage_missing_count: 0,
  input_tokens: 1_000,
  uncached_input_tokens: 700,
  output_tokens: 234,
  cache_read_input_tokens: 200,
  cache_creation_input_tokens: 100,
  reasoning_tokens: 34,
  total_tokens: 1_234,
  input_cost_usd: 0.5,
  output_cost_usd: 0.25,
  cache_read_cost_usd: 0,
  cache_creation_cost_usd: 0.1,
  reasoning_cost_usd: 0.05,
  prompt_baseline_cost_usd: 0.6,
  cache_impact_cost_usd: 0,
  upstream_cost_usd: 0,
  total_cost_usd: 0.9,
  avg_duration_ms: 820,
  max_duration_ms: 3_400,
  p95_duration_ms: 2_100,
};

const ZERO_COST = {
  input_cost_usd: 0,
  output_cost_usd: 0,
  cache_creation_cost_usd: 0,
  reasoning_cost_usd: 0,
  total_cost_usd: 0,
};

const UNREPORTED: TimeseriesRow = {
  ...ROW,
  ...ZERO_COST,
  usage_missing_count: 4,
  total_tokens: 0,
};

describe('point values', () => {
  it('states every metric in its own unit without abbreviating', () => {
    const { cost, tokens, requests, duration } = TIMESERIES_METRICS;
    expect(tokens.formatValue(1_234_567)).toBe('1,234,567 tokens');
    expect(requests.formatValue(1)).toBe('1 request');
    expect(requests.formatValue(0)).toBe('0 requests');
    expect(duration.formatValue(820)).toBe('820ms');
    expect(duration.formatValue(2_100)).toBe('2,100ms');
    expect(duration.formatValue(1_234.567891)).toBe('1,234.567891ms');
    expect(duration.formatValue(2.4)).toBe('2.4ms');
    expect(cost.formatValue(12_345.67)).toBe('$12,345.67');
  });

  it('keeps distinct ticks on microdollar and short duration scales', () => {
    const { cost, duration } = TIMESERIES_METRICS;
    const ticks = [0, 0.25, 0.5, 0.75, 1];
    expect(new Set(ticks.map((n) => cost.formatAxis(n / 1_000_000))).size).toBe(5);
    expect(new Set(ticks.map((n) => duration.formatAxis(n * 2))).size).toBe(5);
    expect(new Set(ticks.map((n) => duration.formatAxis(n / 1_000))).size).toBe(5);
  });

  it('never rounds a nonzero cost to zero', () => {
    expect(TIMESERIES_METRICS.cost.formatValue(0.000001)).toBe('$0.000001');
    expect(TIMESERIES_METRICS.cost.formatValue(0)).toBe('$0.00');
  });
});

describe('timeseriesCaption', () => {
  it('only calls the cost metric dollars', () => {
    expect(timeseriesCaption('cost', 'hour')).toMatch(/^US dollars by hour, in your local time\./);
    for (const metric of ['tokens', 'requests', 'duration'] as const) {
      expect(timeseriesCaption(metric, 'day')).not.toMatch(/dollar|cost|\$/i);
    }
  });

  it('states UTC for day and month buckets', () => {
    expect(timeseriesCaption('tokens', 'day')).toMatch(/^Tokens by day, in UTC\./);
    expect(timeseriesCaption('requests', 'month')).toMatch(/^Requests by month, in UTC\./);
  });
});

describe('timeseriesPoints', () => {
  it('keeps observed zeros and exact values', () => {
    const [point] = timeseriesPoints([ROW], 'cost');
    expect(point).toMatchObject({
      bucket_start: ROW.bucket_start,
      cache_read_cost_usd: 0,
      input_cost_usd: 0.5,
      total_tokens: 1_234,
      usageNote: null,
    });
  });

  it('leaves tokens and cost unknown when no request reported usage', () => {
    const [point] = timeseriesPoints([UNREPORTED], 'tokens');
    expect(point).toMatchObject({
      total_tokens: null,
      input_cost_usd: null,
      output_cost_usd: null,
      request_count: 4,
      avg_duration_ms: 820,
    });
  });

  it('keeps a known cost even when tokens are unknown', () => {
    const [point] = timeseriesPoints([{ ...ROW, usage_missing_count: 4, total_tokens: 0 }], 'cost');
    expect(point).toMatchObject({ total_tokens: null, input_cost_usd: 0.5 });
  });

  it('notes partial usage only on the metrics it affects', () => {
    const rows = [{ ...ROW, usage_missing_count: 1 }];
    expect(timeseriesPoints(rows, 'tokens')[0].usageNote).toBe('1 without usage');
    expect(timeseriesPoints(rows, 'cost')[0].usageNote).toBe('1 without usage');
    expect(timeseriesPoints(rows, 'requests')[0].usageNote).toBeNull();
    expect(timeseriesPoints(rows, 'duration')[0].usageNote).toBeNull();
  });
});

describe('isIsolatedPoint', () => {
  it('marks only a known value with no known neighbor', () => {
    const points = timeseriesPoints([ROW, UNREPORTED, ROW, UNREPORTED, ROW, ROW], 'tokens');
    const isolated = points.map((_, index) => isIsolatedPoint(points, index, 'total_tokens'));
    expect(isolated).toEqual([true, false, true, false, false, false]);
    expect(isIsolatedPoint(points, 1, 'request_count')).toBe(false);
  });
});
