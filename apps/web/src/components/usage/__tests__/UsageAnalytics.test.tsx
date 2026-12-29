// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SidebarProvider } from '@/components/ui/sidebar';
import { useTinybirdQuery } from '@/hooks/useTinybirdQuery';
import type { ModelRow, OperationLeaderboardRow, ProviderRow, SummaryRow } from '../types';
import { UsageAnalytics } from '../UsageAnalytics';

const convexMocks = vi.hoisted(() => ({
  apiKeys: [] as Array<{ identifier: string; name?: string | null }>,
  billingSummary: null as unknown,
}));

vi.mock('convex/react', () => ({
  useQuery: (query: FunctionReference<'query'>) =>
    getFunctionName(query) === 'apiKeys:listAnalytics'
      ? convexMocks.apiKeys
      : convexMocks.billingSummary,
}));

vi.mock('@/hooks/useTinybirdQuery', () => ({ useTinybirdQuery: vi.fn() }));

const BASE_USAGE_ROW = {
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

const CURRENT_SUMMARY: SummaryRow = {
  ...BASE_USAGE_ROW,
  cost_priced_count: 42,
  cost_partial_count: 0,
  cost_unpriced_count: 0,
  cost_priced_tokens: 120_000,
  cost_proxy_count: 0,
  cost_unassessed_count: 0,
  cost_coverage_ratio: 1,
  error_count: 2,
};

const MODELS: ModelRow[] = [
  { ...BASE_USAGE_ROW, model: 'claude-sonnet-4-6', cost_per_1k_output_tokens: 0.12 },
  { ...BASE_USAGE_ROW, model: 'gpt-4.1', cost_per_1k_output_tokens: 0.1 },
];

const PROVIDERS: ProviderRow[] = [
  { ...BASE_USAGE_ROW, provider: 'anthropic' },
  { ...BASE_USAGE_ROW, provider: 'openai' },
];

const OPERATIONS: OperationLeaderboardRow[] = [
  {
    ...BASE_USAGE_ROW,
    operation: 'summarize',
    unique_user_count: 4,
    cost_per_request_usd: 0.092,
    cost_per_user_usd: 0.575,
    cache_hit_rate: 0.25,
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
        return makeQueryResult({ data: { data: [CURRENT_SUMMARY] } });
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
      default:
        return makeQueryResult();
    }
  });
}

let container: HTMLDivElement;
let root: Root;
const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };

beforeEach(() => {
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
});

async function renderUsageAnalytics() {
  await act(async () => {
    root.render(
      <SidebarProvider>
        <UsageAnalytics />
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

async function openDropdown(triggerLabel: string): Promise<HTMLElement[]> {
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
  return [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
}

async function selectDropdownOption(triggerLabel: string, optionLabel: string) {
  const menuItems = await openDropdown(triggerLabel);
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
  it('keeps other panels and controls mounted while one report loads or fails', async () => {
    await renderUsageAnalytics();
    const populatedText = container.textContent ?? '';
    const metric = findButton('tokens');
    metric.focus();
    expect(populatedText).not.toContain('Failed to load usage data.');
    expect(populatedText).toContain('$4.60');
    expect(populatedText).toContain('all requests');

    vi.mocked(useTinybirdQuery).mockImplementation(({ pipe }) =>
      makeQueryResult({
        data: pipe === 'llm_token_ratio_drift' ? null : { data: [] },
        isLoading: pipe === 'llm_token_ratio_drift',
      }),
    );
    await renderUsageAnalytics();
    const loadingText = container.textContent ?? '';
    expect(
      container.querySelector('[role="status"][aria-label="Loading token ratio drift"]'),
    ).toBeTruthy();
    expect(loadingText).toContain('Request Cost Tail Risk');
    expect(document.activeElement).toBe(metric);

    vi.mocked(useTinybirdQuery).mockImplementation(({ pipe }) =>
      makeQueryResult({
        error: pipe === 'llm_cost_tail_risk' ? new Error('Tail risk unavailable') : null,
      }),
    );
    await renderUsageAnalytics();
    expect(container.textContent).toContain('Failed to load usage data. Please try refreshing.');
  });

  it('shows ready totals with placeholders for pending comparisons and percentiles', async () => {
    const original = vi.mocked(useTinybirdQuery).getMockImplementation()!;
    let latestEnd = 0;
    vi.mocked(useTinybirdQuery).mockImplementation((query) => {
      if (query.pipe === 'llm_usage_summary') {
        latestEnd = Math.max(latestEnd, Number(query.params?.end_time_ns));
      }
      if (
        query.pipe === 'llm_request_stats' ||
        (query.pipe === 'llm_usage_summary' && Number(query.params?.end_time_ns) < latestEnd)
      )
        return makeQueryResult({ data: null, isLoading: true });
      return original(query);
    });
    await renderUsageAnalytics();
    expect(container.textContent).toContain('$4.60');
    expect(container.querySelector('[aria-label="Loading Requests comparison"]')).toBeTruthy();
    expect(container.querySelector('[aria-label="Loading Duration percentiles"]')).toBeTruthy();
    mockPopulatedQueries();
    await renderUsageAnalytics();
    expect(container.querySelector('[aria-label="Loading Requests comparison"]')).toBeNull();
    expect(container.querySelector('[aria-label="Loading Duration percentiles"]')).toBeNull();
  });

  it.each([
    ['Provider', 'openai', true],
    ['Model', 'gpt-4.1', true],
    ['Operation', 'summarize', false],
    ['API Key', 'Production Key', false],
  ] as const)(
    'keeps %s option names accessible with decorative marks only for providers and models',
    async (label, name, marked) => {
      await renderUsageAnalytics();
      const options = await openDropdown(label);
      const option = options.find((item) => item.textContent?.trim() === name);
      expect(option).toBeDefined();
      expect(Boolean(option?.querySelector('svg[aria-hidden="true"]'))).toBe(marked);
    },
  );

  it('persists seen provider options across filter narrowing and preserves other filters when clearing', async () => {
    await renderUsageAnalytics();

    vi.mocked(useTinybirdQuery).mockClear();
    await selectDropdownOption('Provider', 'anthropic');
    expect(getRecordedCalls().find((c) => c.pipe === 'llm_cost_forecast')?.params).toEqual({
      provider: 'anthropic',
    });

    await selectDropdownOption('API Key', 'Production Key');

    // Narrowing to anthropic dropped openai from query rows, but seenProviders keeps it selectable.
    const menuItems = await openDropdown('anthropic');
    expect(menuItems.map((el) => el.textContent?.trim())).toEqual(
      expect.arrayContaining(['All Providers', 'anthropic', 'openai']),
    );

    vi.mocked(useTinybirdQuery).mockClear();
    const clearItem = menuItems.find((el) => el.textContent?.trim() === 'All Providers');
    await act(async () => {
      clearItem?.click();
    });

    expect(getRecordedCalls().find((c) => c.pipe === 'llm_cost_forecast')?.params).toEqual({
      api_key_filter: 'tf_prod_key',
    });
  });

  it('prioritizes API key > operation > model > all requests in the distribution slice label', async () => {
    await renderUsageAnalytics();
    expect(container.textContent).toContain('all requests');

    await selectDropdownOption('Model', 'claude-sonnet-4-6');
    expect(container.textContent).toContain('model · claude-sonnet-4-6');

    await selectDropdownOption('Operation', 'summarize');
    expect(container.textContent).toContain('operation · summarize');

    await selectDropdownOption('API Key', 'Production Key');
    expect(container.textContent).toContain('API key · Production Key');
  });
});
