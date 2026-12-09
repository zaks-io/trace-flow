// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Preloaded } from 'convex/react';
import { api } from '@trace-flow/convex/_generated/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SidebarProvider } from '@/components/ui/sidebar';
import { useTinybirdQuery } from '@/hooks/useTinybirdQuery';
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
import { UsageAnalytics } from '../UsageAnalytics';

const convexMocks = vi.hoisted(() => ({
  apiKeys: [] as Array<{ identifier: string; name?: string | null }>,
  billingSummary: null as unknown,
}));

vi.mock('convex/react', () => ({
  usePreloadedQuery: () => convexMocks.apiKeys,
  useQuery: () => convexMocks.billingSummary,
}));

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
};

const BASE_METRICS = {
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

const CURRENT_SUMMARY: SummaryRow = {
  ...BASE_METRICS,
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

const PRIOR_SUMMARY: SummaryRow = {
  ...CURRENT_SUMMARY,
  request_count: 30,
  total_cost_usd: 3.1,
};

const REQUEST_STATS: RequestStatsRow = {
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

const TIMESERIES: TimeseriesRow[] = [
  {
    ...BASE_METRICS,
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
  },
];

const MODELS: ModelRow[] = [
  {
    ...BASE_METRICS,
    model: 'claude-sonnet-4-6',
    request_count: 32,
    input_tokens: 60_000,
    uncached_input_tokens: 40_000,
    output_tokens: 30_000,
    cache_read_input_tokens: 15_000,
    cache_creation_input_tokens: 5_000,
    reasoning_tokens: 800,
    total_cost_usd: 3.6,
    cost_per_1k_output_tokens: 0.12,
    total_tokens: 90_000,
  },
  {
    ...BASE_METRICS,
    model: 'gpt-4.1',
    request_count: 10,
    input_tokens: 20_000,
    uncached_input_tokens: 10_000,
    output_tokens: 10_000,
    cache_read_input_tokens: 5_000,
    cache_creation_input_tokens: 5_000,
    reasoning_tokens: 200,
    total_cost_usd: 1.0,
    cost_per_1k_output_tokens: 0.1,
    total_tokens: 30_000,
  },
];

const PROVIDERS: ProviderRow[] = [
  {
    ...BASE_METRICS,
    provider: 'anthropic',
    request_count: 32,
    input_tokens: 60_000,
    uncached_input_tokens: 40_000,
    output_tokens: 30_000,
    cache_read_input_tokens: 15_000,
    cache_creation_input_tokens: 5_000,
    reasoning_tokens: 800,
    total_cost_usd: 3.6,
    total_tokens: 90_000,
  },
  {
    ...BASE_METRICS,
    provider: 'openai',
    request_count: 10,
    input_tokens: 20_000,
    uncached_input_tokens: 10_000,
    output_tokens: 10_000,
    cache_read_input_tokens: 5_000,
    cache_creation_input_tokens: 5_000,
    reasoning_tokens: 200,
    total_cost_usd: 1.0,
    total_tokens: 30_000,
  },
];

const OPERATIONS: OperationLeaderboardRow[] = [
  {
    ...BASE_METRICS,
    operation: 'summarize',
    request_count: 25,
    input_tokens: 40_000,
    uncached_input_tokens: 25_000,
    output_tokens: 20_000,
    cache_read_input_tokens: 10_000,
    cache_creation_input_tokens: 5_000,
    reasoning_tokens: 500,
    total_cost_usd: 2.3,
    total_tokens: 60_000,
    unique_user_count: 4,
    cost_per_request_usd: 0.092,
    cost_per_user_usd: 0.575,
    cache_hit_rate: 0.25,
  },
];

const API_KEYS_DATA: ApiKeyRow[] = [
  {
    ...BASE_METRICS,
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
  },
];

const FORECAST: CostForecastRow = {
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

const TAIL_RISK: CostTailRiskRow[] = [
  {
    api_key: 'tf_prod_key',
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    operation_name: 'chat',
    baggage_operation: 'summarize',
    baggage_user_id: 'user-1',
    request_count: 25,
    input_tokens: 40_000,
    output_tokens: 20_000,
    cache_read_input_tokens: 10_000,
    cache_creation_input_tokens: 5_000,
    reasoning_tokens: 500,
    uncached_input_tokens: 25_000,
    total_cost_usd: 2.3,
    avg_cost_usd: 0.092,
    cost_p50_usd: 0.08,
    cost_p95_usd: 0.31,
    cost_p99_usd: 0.48,
    cost_max_usd: 0.65,
    max_cost_trace_id: '0123456789abcdef0123456789abcdef',
    max_cost_span_id: '0123456789abcdef',
    p99_p50_ratio: 6,
  },
];

const TOKEN_RATIO: TokenRatioDriftRow[] = [
  {
    api_key: 'tf_prod_key',
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    operation_name: 'chat',
    baggage_operation: 'summarize',
    baggage_user_id: 'user-1',
    request_count: 25,
    input_tokens: 40_000,
    output_tokens: 20_000,
    baseline_request_count: 15,
    baseline_input_tokens: 25_000,
    baseline_output_tokens: 12_500,
    current_output_input_ratio: 0.5,
    baseline_output_input_ratio: 0.5,
    output_input_ratio_delta: 0,
    output_input_ratio_percent_delta: 0,
    current_input_tokens_per_request: 1600,
    baseline_input_tokens_per_request: 1666.7,
    input_tokens_per_request_delta: -66.7,
    input_tokens_per_request_percent_delta: 20,
    state: 'ok',
  },
];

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

function mockPopulatedQueries() {
  vi.mocked(useTinybirdQuery).mockImplementation(({ pipe, params }) => {
    switch (pipe) {
      case 'llm_usage_summary':
        return makeQueryResult({
          data: {
            data: [params?.start_time_ns === NS.mar01 ? PRIOR_SUMMARY : CURRENT_SUMMARY],
          },
        });
      case 'llm_request_stats':
        return makeQueryResult({ data: { data: [REQUEST_STATS] } });
      case 'llm_usage_timeseries':
        return makeQueryResult({ data: { data: TIMESERIES } });
      case 'llm_usage_by_model':
        return makeQueryResult({
          data: {
            data: params?.provider
              ? MODELS.filter((m) =>
                  params.provider === 'anthropic'
                    ? m.model === 'claude-sonnet-4-6'
                    : m.model === 'gpt-4.1',
                )
              : MODELS,
          },
        });
      case 'llm_usage_by_provider':
        return makeQueryResult({
          data: {
            data: params?.provider
              ? PROVIDERS.filter((p) => p.provider === params.provider)
              : PROVIDERS,
          },
        });
      case 'operations_leaderboard':
        return makeQueryResult({ data: { data: OPERATIONS } });
      case 'llm_usage_by_api_key':
        return makeQueryResult({ data: { data: API_KEYS_DATA } });
      case 'llm_cost_forecast':
        return makeQueryResult({ data: { data: [FORECAST] } });
      case 'llm_cost_tail_risk':
        return makeQueryResult({ data: { data: TAIL_RISK } });
      case 'llm_token_ratio_drift':
        return makeQueryResult({ data: { data: TOKEN_RATIO } });
      case 'llm_usage_by_account':
        return makeQueryResult({ data: { data: [] } });
      default:
        throw new Error(`Unexpected pipe ${pipe}`);
    }
  });
}

let container: HTMLDivElement;
let root: Root;
const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(PINNED_NOW_MS);
  environment.IS_REACT_ACT_ENVIRONMENT = true;
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: 640,
    bottom: 320,
    width: 640,
    height: 320,
    toJSON: () => ({}),
  });
  convexMocks.apiKeys = [{ identifier: 'tf_prod_key', name: 'Production Key' }];
  convexMocks.billingSummary = null;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  vi.mocked(useTinybirdQuery).mockReset();
  mockPopulatedQueries();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  environment.IS_REACT_ACT_ENVIRONMENT = false;
  vi.useRealTimers();
});

async function renderUsageAnalytics() {
  await act(async () => {
    root.render(
      <SidebarProvider>
        <UsageAnalytics preloadedApiKeys={{} as Preloaded<typeof api.apiKeys.listAnalytics>} />
      </SidebarProvider>,
    );
  });
}

function findButton(label: string): HTMLButtonElement {
  const button = [...container.querySelectorAll('button')].find(
    (el) => el.textContent?.trim() === label,
  );
  if (!button) throw new Error(`Missing button "${label}"`);
  return button;
}

async function selectDropdownOption(triggerLabel: string, optionLabel: string) {
  const trigger = findButton(triggerLabel);
  await act(async () => {
    trigger.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        ctrlKey: false,
      }),
    );
  });
  const menuItems = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  const item = menuItems.find((el) => el.textContent?.trim() === optionLabel);
  if (!item) {
    throw new Error(
      `Missing menu item "${optionLabel}" in "${triggerLabel}" dropdown (found: ${menuItems
        .map((el) => el.textContent?.trim())
        .join(', ')})`,
    );
  }
  await act(async () => {
    item.click();
  });
}

function getRecordedCalls() {
  return vi.mocked(useTinybirdQuery).mock.calls.map(([options]) => options);
}

describe('UsageAnalytics rendered states and interactive controls', () => {
  it('renders populated summary, distribution, risk tables, and breakdown panels', async () => {
    await renderUsageAnalytics();

    const text = container.textContent ?? '';
    expect(text).not.toContain('Loading usage analytics...');
    expect(text).not.toContain('Failed to load usage data.');
    expect(text).toContain('42');
    expect(text).toContain('$4.60');
    expect(text).toContain('$9.20');
    expect(text).toContain('all requests');
    expect(text).toContain('0.38');
    expect(text).toContain('Request Cost Tail Risk');
    expect(text).toContain('6.00x');
    expect(text).toContain('Token Ratio Drift');
    expect(text).toContain('+20%');
    expect(text).toContain('summarize');
    expect(text).toContain('claude-sonnet-4-6');
    expect(text).toContain('Production Key');
  });

  it('renders the loading indicator while queries are loading', async () => {
    vi.mocked(useTinybirdQuery).mockImplementation(({ pipe }) =>
      makeQueryResult({
        data: pipe === 'llm_token_ratio_drift' ? null : { data: [] },
        isLoading: pipe === 'llm_token_ratio_drift',
      }),
    );

    await renderUsageAnalytics();

    const text = container.textContent ?? '';
    expect(text).toContain('Loading usage analytics...');
    expect(text).not.toContain('Request Cost Tail Risk');
    expect(text).not.toContain('Model Comparison');
  });

  it('renders empty panel states when all queries succeed with zero rows', async () => {
    vi.mocked(useTinybirdQuery).mockImplementation(() => makeQueryResult({ data: { data: [] } }));

    await renderUsageAnalytics();

    const text = container.textContent ?? '';
    expect(text).not.toContain('Loading usage analytics...');
    expect(text).not.toContain('Failed to load usage data.');
    expect(text).toContain('Not enough data');
    expect(text).toContain('No requests in this slice.');
    expect(text).toContain('No tail-risk data for this filter.');
    expect(text).toContain('No token-ratio drift data for this filter.');
    expect(text).toContain('No usage data available');
    expect(text).toContain('No cost data available');
  });

  it('renders the error banner when any usage query fails', async () => {
    vi.mocked(useTinybirdQuery).mockImplementation(({ pipe }) =>
      makeQueryResult({
        error: pipe === 'llm_cost_tail_risk' ? new Error('Tail risk unavailable') : null,
      }),
    );

    await renderUsageAnalytics();

    expect(container.textContent).toContain('Failed to load usage data. Please try refreshing.');
  });

  it('updates Tinybird query params and slice labels when filters change via rendered dropdowns', async () => {
    await renderUsageAnalytics();

    vi.mocked(useTinybirdQuery).mockClear();
    await selectDropdownOption('Provider', 'anthropic');

    const afterProviderCalls = getRecordedCalls();
    expect(afterProviderCalls.find((c) => c.pipe === 'llm_usage_summary')?.params).toEqual({
      start_time_ns: NS.apr01,
      end_time_ns: NS.apr15Snapped,
      provider: 'anthropic',
    });
    expect(
      afterProviderCalls.filter((c) => c.pipe === 'llm_usage_summary').map((c) => c.params),
    ).toEqual([
      { start_time_ns: NS.apr01, end_time_ns: NS.apr15Snapped, provider: 'anthropic' },
      { start_time_ns: NS.mar01, end_time_ns: NS.apr01, provider: 'anthropic' },
    ]);
    expect(afterProviderCalls.find((c) => c.pipe === 'llm_cost_forecast')?.params).toEqual({
      provider: 'anthropic',
    });
    expect(afterProviderCalls.find((c) => c.pipe === 'llm_cost_tail_risk')?.params).toEqual({
      start_time_ns: NS.apr01,
      end_time_ns: NS.apr15Snapped,
      provider: 'anthropic',
      limit: 25,
    });
    expect(afterProviderCalls.find((c) => c.pipe === 'llm_token_ratio_drift')?.params).toEqual({
      start_time_ns: NS.apr01,
      end_time_ns: NS.apr15Snapped,
      provider: 'anthropic',
      baseline_start_time_ns: NS.mar01,
      baseline_end_time_ns: NS.apr01,
      limit: 25,
    });
    expect(afterProviderCalls.find((c) => c.pipe === 'llm_usage_by_account')?.params).toEqual({
      start_time_ns: NS.apr01,
      end_time_ns: NS.apr15Snapped,
      provider: 'anthropic',
    });

    vi.mocked(useTinybirdQuery).mockClear();
    await selectDropdownOption('API Key', 'Production Key');

    expect(container.textContent).toContain('API key · Production Key');
    const afterKeyCalls = getRecordedCalls();
    expect(afterKeyCalls.find((c) => c.pipe === 'llm_cost_forecast')?.params).toEqual({
      provider: 'anthropic',
      api_key_filter: 'tf_prod_key',
    });
    expect(afterKeyCalls.find((c) => c.pipe === 'operations_leaderboard')?.params).toEqual({
      start_time_ns: NS.apr01,
      end_time_ns: NS.apr15Snapped,
      provider: 'anthropic',
      api_key_filter: 'tf_prod_key',
      limit: 100,
    });

    // Clearing Provider keeps previously accumulated options accessible and retains API key filter.
    vi.mocked(useTinybirdQuery).mockClear();
    await selectDropdownOption('anthropic', 'All Providers');

    const afterClearCalls = getRecordedCalls();
    expect(afterClearCalls.find((c) => c.pipe === 'llm_cost_forecast')?.params).toEqual({
      api_key_filter: 'tf_prod_key',
    });
    expect(afterClearCalls.find((c) => c.pipe === 'llm_usage_summary')?.params).toEqual({
      start_time_ns: NS.apr01,
      end_time_ns: NS.apr15Snapped,
      api_key_filter: 'tf_prod_key',
    });
  });

  it('updates current, prior, and baseline windows when navigating date ranges via toolbar buttons', async () => {
    await renderUsageAnalytics();
    await selectDropdownOption('Model', 'claude-sonnet-4-6');

    const navigations = [
      {
        label: 'Last Month',
        start: NS.mar01,
        end: NS.mar31Snapped,
        prevStart: NS.feb01,
        prevEnd: NS.mar01,
      },
      {
        label: '7d',
        start: NS.apr08Snapped,
        end: NS.apr15Snapped,
        prevStart: NS.apr01MiddaySnapped,
        prevEnd: NS.apr08Snapped,
      },
      {
        label: '30d',
        start: NS.mar16Snapped,
        end: NS.apr15Snapped,
        prevStart: NS.feb14Snapped,
        prevEnd: NS.mar16Snapped,
      },
    ];

    for (const step of navigations) {
      vi.mocked(useTinybirdQuery).mockClear();
      await act(async () => {
        findButton(step.label).click();
      });

      const calls = getRecordedCalls();
      expect(calls.filter((c) => c.pipe === 'llm_usage_summary').map((c) => c.params)).toEqual([
        { start_time_ns: step.start, end_time_ns: step.end, model: 'claude-sonnet-4-6' },
        { start_time_ns: step.prevStart, end_time_ns: step.prevEnd, model: 'claude-sonnet-4-6' },
      ]);
      expect(calls.find((c) => c.pipe === 'llm_cost_forecast')?.params).toEqual({
        model: 'claude-sonnet-4-6',
      });
      expect(calls.find((c) => c.pipe === 'llm_cost_tail_risk')?.params).toEqual({
        start_time_ns: step.start,
        end_time_ns: step.end,
        model: 'claude-sonnet-4-6',
        limit: 25,
      });
      expect(calls.find((c) => c.pipe === 'llm_token_ratio_drift')?.params).toEqual({
        start_time_ns: step.start,
        end_time_ns: step.end,
        model: 'claude-sonnet-4-6',
        baseline_start_time_ns: step.prevStart,
        baseline_end_time_ns: step.prevEnd,
        limit: 25,
      });
      expect(calls.find((c) => c.pipe === 'llm_usage_by_account')?.params).toEqual({
        start_time_ns: step.start,
        end_time_ns: step.end,
        model: 'claude-sonnet-4-6',
      });
    }
  });
});
