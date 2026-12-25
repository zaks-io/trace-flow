// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UsageTimeseriesPanel } from '../UsageTimeseriesPanel';
import type { TimeseriesRow } from '../types';

const ROW: TimeseriesRow = {
  bucket_start: '2026-12-01 00:00:00',
  request_count: 4,
  usage_missing_count: 0,
  input_tokens: 1_000,
  uncached_input_tokens: 1_000,
  output_tokens: 234,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
  reasoning_tokens: 0,
  total_tokens: 1_234,
  input_cost_usd: 0.000004,
  output_cost_usd: 0.25,
  cache_read_cost_usd: 0,
  cache_creation_cost_usd: 0,
  reasoning_cost_usd: 0,
  prompt_baseline_cost_usd: 0,
  cache_impact_cost_usd: 0,
  upstream_cost_usd: 0,
  total_cost_usd: 0.250004,
  avg_duration_ms: 820,
  max_duration_ms: 3_400,
  p95_duration_ms: 2_100,
};

const ROWS: TimeseriesRow[] = [
  ROW,
  {
    ...ROW,
    bucket_start: '2026-12-02 00:00:00',
    usage_missing_count: 4,
    total_tokens: 0,
    input_cost_usd: 0,
    output_cost_usd: 0,
    total_cost_usd: 0,
  },
  { ...ROW, bucket_start: '2026-12-05 00:00:00', total_tokens: 0 },
];

let container: HTMLDivElement;
let root: Root;
const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };

beforeEach(() => {
  environment.IS_REACT_ACT_ENVIRONMENT = true;
  const rect = { x: 0, y: 0, top: 0, left: 0, right: 640, bottom: 300, width: 640, height: 300 };
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    ...rect,
    toJSON: () => rect,
  });
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(640);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  environment.IS_REACT_ACT_ENVIRONMENT = false;
});

async function renderPanel(props: Partial<Parameters<typeof UsageTimeseriesPanel>[0]> = {}) {
  await act(async () => {
    root.render(
      <UsageTimeseriesPanel
        data={ROWS}
        granularity="day"
        loading={false}
        failed={false}
        {...props}
      />,
    );
  });
}

async function selectMetric(name: string) {
  const button = [...container.querySelectorAll('button')].find((el) => el.textContent === name);
  if (!button) throw new Error(`Missing metric "${name}"`);
  await act(async () => button.click());
}

async function focusChart(): Promise<HTMLElement> {
  const chart = container.querySelector<HTMLElement>('[role="application"]');
  if (!chart) throw new Error('Missing chart');
  await act(async () => chart.focus());
  return chart;
}

async function press(chart: HTMLElement, key: string) {
  await act(async () => {
    chart.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  });
}

const reading = () => container.querySelector('[role="status"]')?.textContent ?? '';

describe('UsageTimeseriesPanel', () => {
  it('reads each bucket and its value with the arrow keys', async () => {
    await renderPanel();
    await selectMetric('tokens');
    const chart = await focusChart();
    expect(reading()).toContain('Dec 1, 2026 (UTC)');
    expect(reading()).toContain('1,234 tokens');

    await press(chart, 'ArrowRight');
    expect(reading()).toContain('Dec 2, 2026 (UTC)');
    expect(reading()).toContain('Not reported');
    expect(reading()).not.toContain('0 tokens');

    await press(chart, 'ArrowRight');
    expect(reading()).toContain('Dec 5, 2026 (UTC)');
    expect(reading()).toContain('0 tokens');
  });

  it('reads exact costs in dollars', async () => {
    await renderPanel();
    await focusChart();
    expect(reading()).toContain('$0.000004');
    expect(reading()).toContain('$0.25');
    expect(reading()).not.toContain('tokens');
  });

  it('separates failed, loading and empty data', async () => {
    await renderPanel({ data: [], failed: true });
    expect(container.textContent).toContain('Could not load usage over time');
    expect(container.textContent).not.toContain('No usage data available');

    await renderPanel({ data: [], loading: true });
    expect(container.querySelector('[aria-label="Loading usage over time"]')).toBeTruthy();
    expect(container.textContent).not.toContain('No usage data available');

    await renderPanel({ data: [] });
    expect(container.textContent).toContain('No usage data available');
  });

  it('says usage was not reported when no bucket has a token value', async () => {
    await renderPanel({ data: [ROWS[1]] });
    await selectMetric('tokens');
    expect(container.textContent).toContain('No request in this range reported usage');
    await selectMetric('requests');
    await focusChart();
    expect(reading()).toContain('4 requests');
  });
});
