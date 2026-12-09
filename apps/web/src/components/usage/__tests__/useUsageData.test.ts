// @vitest-environment happy-dom

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTinybirdQuery } from '@/hooks/useTinybirdQuery';
import { tinybirdKeys } from '@/lib/tinybird';
import type {
  ApiKeyRow,
  CostForecastRow,
  CostTailRiskRow,
  ModelRow,
  OperationLeaderboardRow,
  ProviderRow,
  RequestStatsRow,
  SummaryRow,
  TimeseriesRow,
  TokenRatioDriftRow,
} from '../types';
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

const BASE_COST_AND_LATENCY = {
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
};

const CURRENT_SUMMARY_ROW: SummaryRow = {
  ...BASE_COST_AND_LATENCY,
  request_count: 42,
  cost_priced_count: 42,
  cost_partial_count: 0,
  cost_unpriced_count: 0,
  cost_priced_tokens: 120_000,
  cost_proxy_count: 0,
  cost_unassessed_count: 0,
  cost_coverage_ratio: 1,
  error_count: 2,
  input_tokens: 80_000,
  uncached_input_tokens: 50_000,
  output_tokens: 40_000,
  cache_read_input_tokens: 20_000,
  cache_creation_input_tokens: 10_000,
  reasoning_tokens: 1_000,
  total_cost_usd: 4.6,
  total_tokens: 120_000,
};

const PRIOR_SUMMARY_ROW: SummaryRow = {
  ...CURRENT_SUMMARY_ROW,
  request_count: 30,
  total_cost_usd: 3.1,
};

const REQUEST_STATS_ROW: RequestStatsRow = {
  request_count: 42,
  total_cost_usd: 4.6,
  cost_min: 0.01,
  cost_p25: 0.04,
  cost_p50: 0.09,
  cost_p75: 0.15,
  cost_p95: 0.35,
  cost_p99: 0.52,
  cost_max: 0.65,
  duration_min: 120,
  duration_p25: 400,
  duration_p50: 700,
  duration_p75: 1100,
  duration_p95: 2100,
  duration_p99: 2900,
  duration_max: 3400,
  gini: 0.38,
  half_spend_request_count: 11,
  lorenz_request_pct: [0, 0.5, 1],
  lorenz_cost_pct: [0, 0.25, 1],
  cost_bucket_lo: [0.01, 0.1],
  cost_bucket_hi: [0.1, 1],
  cost_bucket_count: [30, 12],
  cost_bucket_sum: [1.8, 2.8],
};

const TIMESERIES_ROW: TimeseriesRow = {
  ...BASE_COST_AND_LATENCY,
  bucket_start: '2026-04-15T12:00:00Z',
  request_count: 10,
  input_tokens: 20_000,
  uncached_input_tokens: 12_000,
  output_tokens: 8_000,
  cache_read_input_tokens: 5_000,
  cache_creation_input_tokens: 3_000,
  reasoning_tokens: 200,
  total_cost_usd: 1.2,
  total_tokens: 28_000,
};

const MODEL_ROW: ModelRow = {
  ...BASE_COST_AND_LATENCY,
  model: 'claude-sonnet-4-6',
  request_count: 42,
  input_tokens: 80_000,
  uncached_input_tokens: 50_000,
  output_tokens: 40_000,
  cache_read_input_tokens: 20_000,
  cache_creation_input_tokens: 10_000,
  reasoning_tokens: 1_000,
  total_cost_usd: 4.6,
  cost_per_1k_output_tokens: 0.115,
  total_tokens: 120_000,
};

const PROVIDER_ROW: ProviderRow = {
  ...BASE_COST_AND_LATENCY,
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

const OPERATION_ROW: OperationLeaderboardRow = {
  ...BASE_COST_AND_LATENCY,
  operation: 'summarize',
  request_count: 20,
  input_tokens: 40_000,
  uncached_input_tokens: 25_000,
  output_tokens: 20_000,
  cache_read_input_tokens: 10_000,
  cache_creation_input_tokens: 5_000,
  reasoning_tokens: 500,
  total_cost_usd: 2.3,
  total_tokens: 60_000,
  unique_user_count: 4,
  cost_per_request_usd: 0.115,
  cost_per_user_usd: 0.575,
  cache_hit_rate: 0.25,
};

const API_KEY_ROW: ApiKeyRow = {
  ...BASE_COST_AND_LATENCY,
  api_key: 'tf_prod_key',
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

const FORECAST_ROW: CostForecastRow = {
  projected_monthly_cost: 9.2,
  month_to_date_cost: 4.6,
  confidence_low: 8.1,
  confidence_high: 10.4,
  daily_average: 0.31,
  days_elapsed_in_month: 15,
  days_remaining_in_month: 15,
  trend: 'up',
  trend_percent: 12.5,
  anomaly_count: 0,
  anomalies: null,
  insufficient_data: 0,
};

const TAIL_RISK_ROW: CostTailRiskRow = {
  api_key: 'tf_prod_key',
  provider: 'anthropic',
  model: 'claude-sonnet-4-6',
  operation_name: 'chat',
  baggage_operation: 'summarize',
  baggage_user_id: 'user-1',
  request_count: 20,
  input_tokens: 40_000,
  output_tokens: 20_000,
  cache_read_input_tokens: 10_000,
  cache_creation_input_tokens: 5_000,
  reasoning_tokens: 500,
  uncached_input_tokens: 25_000,
  total_cost_usd: 2.3,
  avg_cost_usd: 0.115,
  cost_p50_usd: 0.08,
  cost_p95_usd: 0.31,
  cost_p99_usd: 0.48,
  cost_max_usd: 0.65,
  max_cost_trace_id: '0123456789abcdef0123456789abcdef',
  max_cost_span_id: '0123456789abcdef',
  p99_p50_ratio: 6,
};

const TOKEN_RATIO_ROW: TokenRatioDriftRow = {
  api_key: 'tf_prod_key',
  provider: 'anthropic',
  model: 'claude-sonnet-4-6',
  operation_name: 'chat',
  baggage_operation: 'summarize',
  baggage_user_id: 'user-1',
  request_count: 20,
  input_tokens: 40_000,
  output_tokens: 20_000,
  baseline_request_count: 15,
  baseline_input_tokens: 25_000,
  baseline_output_tokens: 12_500,
  current_output_input_ratio: 0.5,
  baseline_output_input_ratio: 0.5,
  output_input_ratio_delta: 0,
  output_input_ratio_percent_delta: 0,
  current_input_tokens_per_request: 2000,
  baseline_input_tokens_per_request: 1666.7,
  input_tokens_per_request_delta: 333.3,
  input_tokens_per_request_percent_delta: 20,
  state: 'ok',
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

describe('useUsageData query plan', () => {
  it('issues the exact 11 Tinybird queries with stable params, limits, query keys, and enabled defaults', async () => {
    const { result } = await mountUsageData(EMPTY_FILTERS);
    const calls = getRecordedCalls();

    const currentParams = { start_time_ns: NS.apr01, end_time_ns: NS.apr15Snapped };
    const priorParams = { start_time_ns: NS.mar01, end_time_ns: NS.apr01 };

    expect(calls).toEqual([
      { pipe: 'llm_usage_summary', params: currentParams },
      { pipe: 'llm_usage_summary', params: priorParams },
      { pipe: 'llm_request_stats', params: currentParams },
      { pipe: 'llm_usage_timeseries', params: currentParams },
      { pipe: 'llm_usage_by_model', params: currentParams },
      { pipe: 'llm_usage_by_provider', params: currentParams },
      { pipe: 'operations_leaderboard', params: { ...currentParams, limit: 100 } },
      { pipe: 'llm_usage_by_api_key', params: currentParams },
      { pipe: 'llm_cost_forecast', params: {} },
      { pipe: 'llm_cost_tail_risk', params: { ...currentParams, limit: 25 } },
      {
        pipe: 'llm_token_ratio_drift',
        params: {
          ...currentParams,
          baseline_start_time_ns: NS.mar01,
          baseline_end_time_ns: NS.apr01,
          limit: 25,
        },
      },
    ]);

    // Every query leaves enabled unset (useTinybirdQuery defaults enabled = true).
    expect(calls.every((call) => call.enabled === undefined)).toBe(true);
    expect(result.filterParams).toEqual(currentParams);

    // Query keys remain identical to the pre-extraction cache keys.
    expect(tinybirdKeys.pipeWithParams(calls[0].pipe, calls[0].params)).toEqual([
      'tinybird',
      'llm_usage_summary',
      currentParams,
    ]);
    expect(tinybirdKeys.pipeWithParams(calls[1].pipe, calls[1].params)).toEqual([
      'tinybird',
      'llm_usage_summary',
      priorParams,
    ]);
    expect(tinybirdKeys.pipeWithParams(calls[8].pipe, calls[8].params)).toEqual([
      'tinybird',
      'llm_cost_forecast',
      {},
    ]);
    expect(tinybirdKeys.pipeWithParams(calls[9].pipe, calls[9].params)).toEqual([
      'tinybird',
      'llm_cost_tail_risk',
      { ...currentParams, limit: 25 },
    ]);
    expect(tinybirdKeys.pipeWithParams(calls[10].pipe, calls[10].params)).toEqual([
      'tinybird',
      'llm_token_ratio_drift',
      {
        ...currentParams,
        baseline_start_time_ns: NS.mar01,
        baseline_end_time_ns: NS.apr01,
        limit: 25,
      },
    ]);
  });

  it('forwards all active filters to current, prior, forecast, tail-risk, and token-ratio queries', async () => {
    await mountUsageData({
      timeRange: '30d',
      providerFilter: 'anthropic',
      modelFilter: 'claude-sonnet-4-6',
      operationFilter: 'summarize',
      apiKeyFilter: 'tf_prod_key',
    });

    const calls = getRecordedCalls();
    const shared = {
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      baggage_operation: 'summarize',
      api_key_filter: 'tf_prod_key',
    };
    const currentParams = {
      start_time_ns: NS.mar16Snapped,
      end_time_ns: NS.apr15Snapped,
      ...shared,
    };
    const priorParams = {
      start_time_ns: NS.feb14Snapped,
      end_time_ns: NS.mar16Snapped,
      ...shared,
    };

    expect(calls).toEqual([
      { pipe: 'llm_usage_summary', params: currentParams },
      { pipe: 'llm_usage_summary', params: priorParams },
      { pipe: 'llm_request_stats', params: currentParams },
      { pipe: 'llm_usage_timeseries', params: currentParams },
      { pipe: 'llm_usage_by_model', params: currentParams },
      { pipe: 'llm_usage_by_provider', params: currentParams },
      { pipe: 'operations_leaderboard', params: { ...currentParams, limit: 100 } },
      { pipe: 'llm_usage_by_api_key', params: currentParams },
      { pipe: 'llm_cost_forecast', params: shared },
      { pipe: 'llm_cost_tail_risk', params: { ...currentParams, limit: 25 } },
      {
        pipe: 'llm_token_ratio_drift',
        params: {
          ...currentParams,
          baseline_start_time_ns: NS.feb14Snapped,
          baseline_end_time_ns: NS.mar16Snapped,
          limit: 25,
        },
      },
    ]);
  });
});

describe('useUsageData states', () => {
  it('returns populated data for all 11 queries with current and prior summaries separated', async () => {
    vi.mocked(useTinybirdQuery).mockImplementation(({ pipe, params }) => {
      switch (pipe) {
        case 'llm_usage_summary':
          return makeQueryResult({
            data: {
              data: [params?.start_time_ns === NS.mar01 ? PRIOR_SUMMARY_ROW : CURRENT_SUMMARY_ROW],
            },
          });
        case 'llm_request_stats':
          return makeQueryResult({ data: { data: [REQUEST_STATS_ROW] } });
        case 'llm_usage_timeseries':
          return makeQueryResult({ data: { data: [TIMESERIES_ROW] } });
        case 'llm_usage_by_model':
          return makeQueryResult({ data: { data: [MODEL_ROW] } });
        case 'llm_usage_by_provider':
          return makeQueryResult({ data: { data: [PROVIDER_ROW] } });
        case 'operations_leaderboard':
          return makeQueryResult({ data: { data: [OPERATION_ROW] } });
        case 'llm_usage_by_api_key':
          return makeQueryResult({ data: { data: [API_KEY_ROW] } });
        case 'llm_cost_forecast':
          return makeQueryResult({ data: { data: [FORECAST_ROW] } });
        case 'llm_cost_tail_risk':
          return makeQueryResult({ data: { data: [TAIL_RISK_ROW] } });
        case 'llm_token_ratio_drift':
          return makeQueryResult({ data: { data: [TOKEN_RATIO_ROW] } });
        default:
          throw new Error(`Unexpected pipe ${pipe}`);
      }
    });

    const { result } = await mountUsageData(EMPTY_FILTERS);

    expect(result).toEqual({
      filterParams: { start_time_ns: NS.apr01, end_time_ns: NS.apr15Snapped },
      summary: CURRENT_SUMMARY_ROW,
      prevSummary: PRIOR_SUMMARY_ROW,
      requestStats: REQUEST_STATS_ROW,
      timeseries: [TIMESERIES_ROW],
      models: [MODEL_ROW],
      providers: [PROVIDER_ROW],
      operations: [OPERATION_ROW],
      apiKeyRows: [API_KEY_ROW],
      forecast: FORECAST_ROW,
      tailRiskRows: [TAIL_RISK_ROW],
      tokenRatioRows: [TOKEN_RATIO_ROW],
      isLoading: false,
      hasError: null,
    });
  });

  it('returns empty defaults when all queries succeed with zero rows', async () => {
    const { result } = await mountUsageData(EMPTY_FILTERS);

    expect(result).toEqual({
      filterParams: { start_time_ns: NS.apr01, end_time_ns: NS.apr15Snapped },
      summary: undefined,
      prevSummary: undefined,
      requestStats: undefined,
      timeseries: [],
      models: [],
      providers: [],
      operations: [],
      apiKeyRows: [],
      forecast: null,
      tailRiskRows: [],
      tokenRatioRows: [],
      isLoading: false,
      hasError: null,
    });
  });

  it('reports loading while all queries are pending or when any single query is loading', async () => {
    vi.mocked(useTinybirdQuery).mockImplementation(() =>
      makeQueryResult({ data: null, isLoading: true }),
    );
    const { result: allLoading, rerender } = await mountUsageData(EMPTY_FILTERS);
    expect(allLoading.isLoading).toBe(true);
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
    expect(singleLoading.isLoading).toBe(true);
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

  it('recomputes current, prior, and baseline windows on date-range navigation while keeping forecast params stable', async () => {
    const baseFilters = {
      providerFilter: 'anthropic',
      modelFilter: 'claude-sonnet-4-6',
      operationFilter: '',
      apiKeyFilter: '',
    };

    const { rerender } = await mountUsageData({
      ...baseFilters,
      timeRange: 'this-month',
    });
    const initialForecastParams = getRecordedCalls().find(
      (call) => call.pipe === 'llm_cost_forecast',
    )?.params;
    expect(initialForecastParams).toEqual({
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
    });

    const steps = [
      {
        timeRange: 'last-month' as const,
        start: NS.mar01,
        end: NS.mar31Snapped,
        prevStart: NS.feb01,
        prevEnd: NS.mar01,
      },
      {
        timeRange: '7d' as const,
        start: NS.apr08Snapped,
        end: NS.apr15Snapped,
        prevStart: NS.apr01MiddaySnapped,
        prevEnd: NS.apr08Snapped,
      },
      {
        timeRange: '30d' as const,
        start: NS.mar16Snapped,
        end: NS.apr15Snapped,
        prevStart: NS.feb14Snapped,
        prevEnd: NS.mar16Snapped,
      },
      {
        timeRange: '90d' as const,
        start: NS.jan15Snapped,
        end: NS.apr15Snapped,
        prevStart: NS.oct17Snapped,
        prevEnd: NS.jan15Snapped,
      },
    ];

    for (const step of steps) {
      vi.mocked(useTinybirdQuery).mockClear();
      const next = await rerender({
        ...baseFilters,
        timeRange: step.timeRange,
      });

      const calls = getRecordedCalls();
      const summaryCalls = calls.filter((call) => call.pipe === 'llm_usage_summary');
      const forecastCall = calls.find((call) => call.pipe === 'llm_cost_forecast');
      const tailRiskCall = calls.find((call) => call.pipe === 'llm_cost_tail_risk');
      const tokenRatioCall = calls.find((call) => call.pipe === 'llm_token_ratio_drift');

      expect(next.filterParams).toEqual({
        start_time_ns: step.start,
        end_time_ns: step.end,
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
      });
      expect(summaryCalls.map((call) => call.params)).toEqual([
        {
          start_time_ns: step.start,
          end_time_ns: step.end,
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
        },
        {
          start_time_ns: step.prevStart,
          end_time_ns: step.prevEnd,
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
        },
      ]);
      // Forecast stays unscoped by timeRange and keeps referential stability across date navigation.
      expect(forecastCall?.params).toBe(initialForecastParams);
      expect(tailRiskCall?.params).toEqual({
        start_time_ns: step.start,
        end_time_ns: step.end,
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        limit: 25,
      });
      expect(tokenRatioCall?.params).toEqual({
        start_time_ns: step.start,
        end_time_ns: step.end,
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        baseline_start_time_ns: step.prevStart,
        baseline_end_time_ns: step.prevEnd,
        limit: 25,
      });
    }
  });
});
