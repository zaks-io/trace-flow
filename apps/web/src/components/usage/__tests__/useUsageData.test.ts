// @vitest-environment happy-dom

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTinybirdQuery } from '@/hooks/useTinybirdQuery';
import type { ProviderRow } from '../types';
import {
  buildUsageForecastParams,
  buildUsageTimeWindowNs,
  buildUsageWindowQueryParams,
  useUsageData,
  type UseUsageDataParams,
} from '../useUsageData';

vi.mock('@/hooks/useTinybirdQuery', () => ({ useTinybirdQuery: vi.fn() }));

const PINNED_NOW_MS = Date.UTC(2026, 3, 15, 12, 34, 56, 789); // 2026-04-15T12:34:56.789Z

const NS = {
  apr01: Date.UTC(2026, 3, 1, 0, 0, 0) * 1_000_000,
  apr15Snapped: Date.UTC(2026, 3, 15, 12, 34, 0) * 1_000_000,
  mar01: Date.UTC(2026, 2, 1, 0, 0, 0) * 1_000_000,
  mar31Snapped: Date.UTC(2026, 2, 31, 23, 59, 0) * 1_000_000,
  feb01: Date.UTC(2026, 1, 1, 0, 0, 0) * 1_000_000,
  apr08Snapped: Date.UTC(2026, 3, 8, 12, 34, 0) * 1_000_000,
  apr01MiddaySnapped: Date.UTC(2026, 3, 1, 12, 34, 0) * 1_000_000,
  mar16Snapped: Date.UTC(2026, 2, 16, 12, 34, 0) * 1_000_000,
  feb14Snapped: Date.UTC(2026, 1, 14, 12, 34, 0) * 1_000_000,
  jan15Snapped: Date.UTC(2026, 0, 15, 12, 34, 0) * 1_000_000,
  oct17Snapped: Date.UTC(2025, 9, 17, 12, 34, 0) * 1_000_000,
};

const EMPTY_FILTERS: UseUsageDataParams = {
  timeRange: 'this-month',
  providerFilter: '',
  modelFilter: '',
  operationFilter: '',
  apiKeyFilter: '',
};

const PROVIDER_ROW: ProviderRow = {
  input_cost_usd: 1.5,
  output_cost_usd: 2.25,
  cache_read_cost_usd: 0.25,
  cache_creation_cost_usd: 0.5,
  reasoning_cost_usd: 0.1,
  prompt_baseline_cost_usd: 2.1,
  cache_impact_cost_usd: 0.35,
  upstream_cost_usd: 4.4,
  avg_duration_ms: 820,
  max_duration_ms: 3400,
  p95_duration_ms: 2100,
  provider: 'anthropic',
  request_count: 42,
  input_tokens: 80_000,
  uncached_input_tokens: 50_000,
  output_tokens: 40_000,
  cache_read_input_tokens: 20_000,
  cache_creation_input_tokens: 10_000,
  reasoning_tokens: 1_000,
  total_cost_usd: 4.6,
  total_tokens: 120_000,
};

function makeQueryResult<T>(
  overrides: Partial<{
    data: { data: T[] } | null;
    isLoading: boolean;
    isFetching: boolean;
    error: Error | null;
  }> = {},
) {
  return {
    data: { data: [] as T[] },
    isLoading: false,
    isFetching: false,
    error: null,
    refetch: vi.fn(),
    dataUpdatedAt: 0,
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;
const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(PINNED_NOW_MS);
  environment.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  vi.mocked(useTinybirdQuery).mockReset();
  vi.mocked(useTinybirdQuery).mockImplementation(() => makeQueryResult());
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  environment.IS_REACT_ACT_ENVIRONMENT = false;
  vi.useRealTimers();
});

async function mountUsageData(initialProps: UseUsageDataParams) {
  let latest: ReturnType<typeof useUsageData> | undefined;

  function Harness({ props }: { props: UseUsageDataParams }) {
    latest = useUsageData(props);
    return null;
  }

  async function renderProps(props: UseUsageDataParams) {
    await act(async () => {
      root.render(createElement(Harness, { props }));
    });
    if (!latest) throw new Error('useUsageData harness did not render');
    return latest;
  }

  const initial = await renderProps(initialProps);
  return {
    result: initial,
    rerender: renderProps,
  };
}

function getRecordedCalls() {
  return vi.mocked(useTinybirdQuery).mock.calls.map(([options]) => options);
}

describe('usage query parameter builders', () => {
  it('computes calendar-month current and prior ranges snapped to the minute', () => {
    expect(buildUsageTimeWindowNs('this-month')).toEqual({
      startTimeNs: NS.apr01,
      endTimeNs: NS.apr15Snapped,
      prevStartTimeNs: NS.mar01,
      prevEndTimeNs: NS.apr01,
    });

    expect(buildUsageTimeWindowNs('last-month')).toEqual({
      startTimeNs: NS.mar01,
      endTimeNs: NS.mar31Snapped,
      prevStartTimeNs: NS.feb01,
      prevEndTimeNs: NS.mar01,
    });
  });

  it('computes rolling 7d, 30d, and 90d current and prior ranges snapped to the minute', () => {
    expect(buildUsageTimeWindowNs('7d')).toEqual({
      startTimeNs: NS.apr08Snapped,
      endTimeNs: NS.apr15Snapped,
      prevStartTimeNs: NS.apr01MiddaySnapped,
      prevEndTimeNs: NS.apr08Snapped,
    });

    expect(buildUsageTimeWindowNs('30d')).toEqual({
      startTimeNs: NS.mar16Snapped,
      endTimeNs: NS.apr15Snapped,
      prevStartTimeNs: NS.feb14Snapped,
      prevEndTimeNs: NS.mar16Snapped,
    });

    expect(buildUsageTimeWindowNs('90d')).toEqual({
      startTimeNs: NS.jan15Snapped,
      endTimeNs: NS.apr15Snapped,
      prevStartTimeNs: NS.oct17Snapped,
      prevEndTimeNs: NS.jan15Snapped,
    });
  });

  it('omits empty filters and propagates active filters across current, prior, forecast, and risk panels', () => {
    const emptyForecast = buildUsageForecastParams(EMPTY_FILTERS);
    expect(emptyForecast).toEqual({});

    const window = buildUsageTimeWindowNs('7d');
    const unfiltered = buildUsageWindowQueryParams(window, emptyForecast);
    expect(unfiltered).toEqual({
      filterParams: {
        start_time_ns: NS.apr08Snapped,
        end_time_ns: NS.apr15Snapped,
      },
      prevFilterParams: {
        start_time_ns: NS.apr01MiddaySnapped,
        end_time_ns: NS.apr08Snapped,
      },
      operationsParams: {
        start_time_ns: NS.apr08Snapped,
        end_time_ns: NS.apr15Snapped,
        limit: 100,
      },
      tailRiskParams: {
        start_time_ns: NS.apr08Snapped,
        end_time_ns: NS.apr15Snapped,
        limit: 25,
      },
      tokenRatioParams: {
        start_time_ns: NS.apr08Snapped,
        end_time_ns: NS.apr15Snapped,
        baseline_start_time_ns: NS.apr01MiddaySnapped,
        baseline_end_time_ns: NS.apr08Snapped,
        limit: 25,
      },
    });

    const activeForecast = buildUsageForecastParams({
      providerFilter: 'anthropic',
      modelFilter: 'claude-sonnet-4-6',
      operationFilter: 'summarize',
      apiKeyFilter: 'tf_prod_key',
    });
    expect(activeForecast).toEqual({
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      baggage_operation: 'summarize',
      api_key_filter: 'tf_prod_key',
    });

    const filtered = buildUsageWindowQueryParams(window, activeForecast);
    expect(filtered.prevFilterParams).toEqual({
      start_time_ns: NS.apr01MiddaySnapped,
      end_time_ns: NS.apr08Snapped,
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      baggage_operation: 'summarize',
      api_key_filter: 'tf_prod_key',
    });
    expect(filtered.tailRiskParams).toEqual({
      start_time_ns: NS.apr08Snapped,
      end_time_ns: NS.apr15Snapped,
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      baggage_operation: 'summarize',
      api_key_filter: 'tf_prod_key',
      limit: 25,
    });
    expect(filtered.tokenRatioParams).toEqual({
      start_time_ns: NS.apr08Snapped,
      end_time_ns: NS.apr15Snapped,
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      baggage_operation: 'summarize',
      api_key_filter: 'tf_prod_key',
      baseline_start_time_ns: NS.apr01MiddaySnapped,
      baseline_end_time_ns: NS.apr08Snapped,
      limit: 25,
    });
  });
});

describe('useUsageData states', () => {
  it('tracks pending panels independently', async () => {
    vi.mocked(useTinybirdQuery).mockImplementation(() =>
      makeQueryResult({ data: null, isLoading: true }),
    );
    const { result: allLoading, rerender } = await mountUsageData(EMPTY_FILTERS);
    expect(Object.values(allLoading.loading).every(Boolean)).toBe(true);
    expect(allLoading.summary).toBeUndefined();
    expect(allLoading.forecast).toBeNull();
    expect(allLoading.tailRiskRows).toEqual([]);

    vi.mocked(useTinybirdQuery).mockImplementation(({ pipe }) =>
      makeQueryResult({
        data: pipe === 'llm_token_ratio_drift' ? null : { data: [] },
        isLoading: pipe === 'llm_token_ratio_drift',
      }),
    );
    const singleLoading = await rerender(EMPTY_FILTERS);
    expect(singleLoading.loading).toMatchObject({
      tokenRatio: true,
      tailRisk: false,
      summary: false,
    });
  });

  it('surfaces single-query errors and preserves error precedence across all 11 queries', async () => {
    const priorError = new Error('Prior summary failed');
    vi.mocked(useTinybirdQuery).mockImplementation(({ pipe, params }) =>
      makeQueryResult({
        error:
          pipe === 'llm_usage_summary' && params?.start_time_ns === NS.mar01 ? priorError : null,
      }),
    );
    const { result: priorFailed, rerender } = await mountUsageData(EMPTY_FILTERS);
    expect(priorFailed.hasError).toBe(priorError);

    const tokenRatioError = new Error('Token ratio drift failed');
    vi.mocked(useTinybirdQuery).mockImplementation(({ pipe }) =>
      makeQueryResult({
        error: pipe === 'llm_token_ratio_drift' ? tokenRatioError : null,
      }),
    );
    const driftFailed = await rerender(EMPTY_FILTERS);
    expect(driftFailed.hasError).toBe(tokenRatioError);

    const requestStatsError = new Error('Request stats failed');
    const forecastError = new Error('Forecast failed');
    vi.mocked(useTinybirdQuery).mockImplementation(({ pipe }) => {
      if (pipe === 'llm_request_stats') return makeQueryResult({ error: requestStatsError });
      if (pipe === 'llm_cost_forecast') return makeQueryResult({ error: forecastError });
      if (pipe === 'llm_token_ratio_drift') return makeQueryResult({ error: tokenRatioError });
      return makeQueryResult();
    });
    const multiFailed = await rerender(EMPTY_FILTERS);
    expect(multiFailed.hasError).toBe(requestStatsError);
  });
});

describe('useUsageData timeseries', () => {
  it('fails only when there is no data to show', async () => {
    const error = new Error('Timeseries failed');
    vi.mocked(useTinybirdQuery).mockImplementation(({ pipe }) =>
      makeQueryResult(pipe === 'llm_usage_timeseries' ? { data: null, error } : {}),
    );
    const { result, rerender } = await mountUsageData(EMPTY_FILTERS);
    expect(result.timeseriesFailed).toBe(true);

    vi.mocked(useTinybirdQuery).mockImplementation(({ pipe }) =>
      makeQueryResult(pipe === 'llm_usage_timeseries' ? { error } : {}),
    );
    expect((await rerender(EMPTY_FILTERS)).timeseriesFailed).toBe(false);
  });

  it('reports the bucket size of the selected range', async () => {
    vi.mocked(useTinybirdQuery).mockImplementation(() => makeQueryResult());
    const { result, rerender } = await mountUsageData({ ...EMPTY_FILTERS, timeRange: '30d' });
    expect(result.granularity).toBe('hour');
    expect((await rerender({ ...EMPTY_FILTERS, timeRange: '90d' })).granularity).toBe('day');
  });
});

describe('useUsageData filter changes and date-range navigation', () => {
  it('updates query params on filter changes without shifting the memoized time window', async () => {
    vi.mocked(useTinybirdQuery).mockImplementation(({ pipe, params }) => {
      if (pipe === 'llm_usage_by_provider') {
        return makeQueryResult({
          data: {
            data:
              params?.provider === 'anthropic'
                ? [PROVIDER_ROW]
                : [PROVIDER_ROW, { ...PROVIDER_ROW, provider: 'openai', request_count: 8 }],
          },
        });
      }
      return makeQueryResult();
    });

    const { result: initial, rerender } = await mountUsageData({
      ...EMPTY_FILTERS,
      timeRange: '7d',
    });
    expect(initial.providers).toHaveLength(2);
    expect(initial.filterParams).toEqual({
      start_time_ns: NS.apr08Snapped,
      end_time_ns: NS.apr15Snapped,
    });

    // Advance wall clock by 5 minutes; changing filters alone must not shift the range bounds.
    vi.advanceTimersByTime(5 * 60 * 1000);
    vi.mocked(useTinybirdQuery).mockClear();

    const filtered = await rerender({
      timeRange: '7d',
      providerFilter: 'anthropic',
      modelFilter: '',
      operationFilter: 'summarize',
      apiKeyFilter: 'tf_prod_key',
    });

    expect(filtered.providers).toEqual([PROVIDER_ROW]);
    expect(filtered.filterParams).toEqual({
      start_time_ns: NS.apr08Snapped,
      end_time_ns: NS.apr15Snapped,
      provider: 'anthropic',
      baggage_operation: 'summarize',
      api_key_filter: 'tf_prod_key',
    });

    const filteredCalls = getRecordedCalls();
    expect(filteredCalls).toHaveLength(11);
    expect(filteredCalls.find((call) => call.pipe === 'llm_cost_forecast')?.params).toEqual({
      provider: 'anthropic',
      baggage_operation: 'summarize',
      api_key_filter: 'tf_prod_key',
    });
    expect(filteredCalls.find((call) => call.pipe === 'llm_token_ratio_drift')?.params).toEqual({
      start_time_ns: NS.apr08Snapped,
      end_time_ns: NS.apr15Snapped,
      provider: 'anthropic',
      baggage_operation: 'summarize',
      api_key_filter: 'tf_prod_key',
      baseline_start_time_ns: NS.apr01MiddaySnapped,
      baseline_end_time_ns: NS.apr08Snapped,
      limit: 25,
    });

    // Clearing filters removes all filter keys instead of sending empty strings.
    vi.mocked(useTinybirdQuery).mockClear();
    const cleared = await rerender({
      ...EMPTY_FILTERS,
      timeRange: '7d',
    });
    expect(cleared.providers).toHaveLength(2);
    expect(cleared.filterParams).toEqual({
      start_time_ns: NS.apr08Snapped,
      end_time_ns: NS.apr15Snapped,
    });
    expect(getRecordedCalls().find((call) => call.pipe === 'llm_cost_forecast')?.params).toEqual(
      {},
    );
  });

  it('keeps forecast params referentially stable across timeRange changes', async () => {
    const baseFilters = {
      providerFilter: 'anthropic',
      modelFilter: 'claude-sonnet-4-6',
      operationFilter: '',
      apiKeyFilter: '',
    };

    const { rerender } = await mountUsageData({ ...baseFilters, timeRange: 'this-month' });
    const initialForecastParams = getRecordedCalls().find(
      (call) => call.pipe === 'llm_cost_forecast',
    )?.params;

    for (const timeRange of ['last-month', '7d', '30d', '90d'] as const) {
      vi.mocked(useTinybirdQuery).mockClear();
      await rerender({ ...baseFilters, timeRange });
      expect(getRecordedCalls().find((call) => call.pipe === 'llm_cost_forecast')?.params).toBe(
        initialForecastParams,
      );
    }
  });
});
