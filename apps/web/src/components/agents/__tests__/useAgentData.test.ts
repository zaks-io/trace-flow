import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TinybirdResponse } from '@/components/usage/types';
import { useTinybirdQuery } from '@/hooks/useTinybirdQuery';
import { agentWindow } from '../filters';
import { getFreshFirstRow, getFreshRows, useAgentData } from '../useAgentData';

vi.mock('@/hooks/useTinybirdQuery', () => ({ useTinybirdQuery: vi.fn() }));

const period = agentWindow('90d', 366, new Date(2026, 4, 7, 16));
function readAgentData() {
  let result: ReturnType<typeof useAgentData> | undefined;
  function Probe() {
    result = useAgentData({
      filterParams: {
        start_time_ms: period.start,
        end_time_ms: period.end,
        sources: 'codex',
        repos: 'example',
      },
      period,
      usageGroupBy: 'repo',
      models: ['gpt-5.5'],
      attentionThresholdTokens: 1000,
      spendDetailEnabled: true,
    });
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  if (!result) throw new Error('Agent data probe did not render');
  return result;
}

type Row = { value: number };

function snapshot(data: Row[] | null, error: Error | null) {
  return {
    data: data ? ({ data } satisfies TinybirdResponse<Row>) : null,
    error,
  };
}

describe('useAgentData helpers', () => {
  it('suppresses stale rows when the latest query failed', () => {
    const query = snapshot([{ value: 1 }], new Error('Tinybird unavailable'));

    expect(getFreshRows(query)).toEqual([]);
    expect(getFreshFirstRow(query)).toBeNull();
  });

  it('returns rows from the latest successful query', () => {
    const query = snapshot([{ value: 1 }], null);

    expect(getFreshRows(query)).toEqual([{ value: 1 }]);
    expect(getFreshFirstRow(query)).toEqual({ value: 1 });
  });
});

describe('useAgentData query failures', () => {
  beforeEach(() => {
    vi.mocked(useTinybirdQuery).mockReset();
    vi.mocked(useTinybirdQuery).mockReturnValue({
      data: { data: [] },
      error: null,
      isLoading: false,
      isFetching: false,
      refetch: vi.fn(),
      dataUpdatedAt: 0,
    });
  });

  it('reports a priciest-conversations-only failure as the banner error', () => {
    const error = new Error('Priciest conversations unavailable');
    vi.mocked(useTinybirdQuery).mockImplementation(({ pipe }) => ({
      data: { data: [] },
      error: pipe === 'agent_sessions_browser' ? error : null,
      isLoading: false,
      isFetching: false,
      refetch: vi.fn(),
      dataUpdatedAt: 0,
    }));

    const result = readAgentData();

    expect(result.hasError).toBe(error);
    expect(result.failedSurfaces).toEqual([
      { id: 'topSessions', label: 'priciest conversations', error },
    ]);
    expect(result.topSessions).toEqual([]);
  });

  it('returns the first failed-surface Error when several queries fail', () => {
    const error = new Error('Analytics unavailable');
    vi.mocked(useTinybirdQuery).mockReturnValue({
      data: null,
      error,
      isLoading: false,
      isFetching: false,
      refetch: vi.fn(),
      dataUpdatedAt: 0,
    });

    const result = readAgentData();

    expect(result.failedSurfaces.length).toBeGreaterThan(1);
    expect(result.failedSurfaces.map((surface) => surface.id)).toContain('topSessions');
    expect(result.hasError).toBe(result.failedSurfaces[0].error);
  });

  it('returns null when no queries fail and requests local day burn buckets for long ranges', () => {
    const result = readAgentData();

    expect(result.hasError).toBeNull();
    expect(result.failedSurfaces).toEqual([]);
    const timeseriesCalls = vi
      .mocked(useTinybirdQuery)
      .mock.calls.map(([options]) => options)
      .filter(({ pipe }) => pipe === 'agent_usage_timeseries');
    const scope = {
      timezone: result.timezone,
      granularity: 'day',
      group_by: 'repo',
      models: 'gpt-5.5',
      sources: 'codex',
      repos: 'example',
    };
    expect(timeseriesCalls.map(({ params }) => params)).toEqual([
      { ...scope, start_time_ms: period.start, end_time_ms: period.end },
      { ...scope, start_time_ms: period.priorStart, end_time_ms: period.start },
    ]);
  });
  it('keeps a failed comparison distinct from a prior window with no turns', () => {
    vi.mocked(useTinybirdQuery).mockImplementation(({ pipe, params }) => ({
      data: { data: [] },
      error:
        pipe === 'agent_usage_timeseries' && params?.end_time_ms === period.start
          ? new Error('History failed')
          : null,
      isLoading: false,
      isFetching: false,
      refetch: vi.fn(),
      dataUpdatedAt: 0,
    }));
    const { usage } = readAgentData();
    expect(usage.failed).toBe(false);
    expect(usage.historyFailed).toBe(true);
  });
});
