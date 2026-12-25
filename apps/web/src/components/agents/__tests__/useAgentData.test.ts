import { createElement } from 'react';
import { useQuery } from 'convex/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TinybirdResponse } from '@/components/usage/types';
import { useTinybirdQuery } from '@/hooks/useTinybirdQuery';
import { AgentAnalytics } from '../AgentAnalytics';
import { agentWindow } from '../filters';
import { getFreshFirstRow, getFreshRows, useAgentData } from '../useAgentData';

vi.mock('convex/react', () => ({ useQuery: vi.fn() }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock('@/components/shared/PageToolbar', () => ({ PageToolbar: () => null }));
vi.mock('@/hooks/useTinybirdQuery', () => ({ useTinybirdQuery: vi.fn() }));

const period = agentWindow('90d', 366, new Date(2026, 4, 7, 16));
function readAgentData(window = period, overview = false) {
  let result: ReturnType<typeof useAgentData> | undefined;
  function Probe() {
    result = useAgentData({
      filterParams: {
        start_time_ms: window.start,
        end_time_ms: window.end,
        sources: 'codex',
        repos: 'example',
      },
      period: window,
      usageGroupBy: 'repo',
      models: ['gpt-5.5'],
      attentionThresholdTokens: 1000,
      spendDetailEnabled: true,
      overview,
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

  it('waits for session resolution before mounting any analytics query', () => {
    renderToStaticMarkup(createElement(AgentAnalytics));
    vi.mocked(useQuery).mockReturnValueOnce({ user: null, subscription: null });
    renderToStaticMarkup(createElement(AgentAnalytics, { overview: true }));
    expect(useTinybirdQuery).not.toHaveBeenCalled();
  });

  it('limits the overview to the visible charts and separates today from the completed week', () => {
    const now = new Date(2026, 11, 14, 10);
    const window = agentWindow('7d', 366, now, true);
    readAgentData(window, true);
    const queries = vi
      .mocked(useTinybirdQuery)
      .mock.calls.map(([q]) => q)
      .filter((q) => q.enabled !== false);
    expect(queries.map((q) => q.pipe).sort()).toEqual([
      'agent_context_health',
      'agent_session_cost_distribution',
      'agent_usage_summary',
      'agent_usage_summary',
      'agent_usage_summary',
      'agent_usage_timeseries',
      'agent_usage_timeseries',
    ]);
    expect(queries.filter((q) => q.params?.start_time_ms === window.end)).toMatchObject([
      {
        pipe: 'agent_usage_summary',
        params: {
          start_time_ms: new Date(2026, 11, 14).getTime(),
          end_time_ms: 0,
          models: 'gpt-5.5',
          sources: 'codex',
          repos: 'example',
        },
      },
    ]);
    expect(queries.filter((q) => q.pollInterval)).toMatchObject([
      { pipe: 'agent_usage_summary', params: { start_time_ms: window.end }, pollInterval: 60_000 },
    ]);
    expect(agentWindow('last-month', 366, now, true).includesToday).toBe(false);
  });

  it.each([1, 2])('keeps live usage separate on December %i at 09:00', (day) => {
    const now = new Date(2026, 11, day, 9);
    const w = agentWindow('this-month', 366, now);
    readAgentData(w);
    const queries = vi
      .mocked(useTinybirdQuery)
      .mock.calls.map(([q]) => q)
      .filter((q) => q.enabled !== false);
    const midnight = new Date(2026, 11, day).getTime();
    const live = queries.filter((q) => q.params?.start_time_ms === midnight);
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({
      pipe: 'agent_usage_summary',
      params: {
        start_time_ms: midnight,
        end_time_ms: 0,
        models: 'gpt-5.5',
        sources: 'codex',
        repos: 'example',
      },
    });
    if (day === 1) {
      expect(w.days).toBe(0);
      expect(queries).toHaveLength(1);
    } else {
      const summaries = queries.filter((q) => q.pipe === 'agent_usage_summary' && q !== live[0]);
      expect(summaries.map((q) => [q.params?.start_time_ms, q.params?.end_time_ms])).toEqual([
        [new Date(2026, 10, 30).getTime(), new Date(2026, 11, 1).getTime()],
        [new Date(2026, 11, 1).getTime(), midnight],
      ]);
    }
  });

  it('keeps ready totals and other charts independent from the group query', () => {
    const summary = { message_count: 12, session_count: 4 };
    vi.mocked(useTinybirdQuery).mockImplementation(({ pipe }) => ({
      data:
        pipe === 'agent_usage_timeseries'
          ? null
          : { data: pipe === 'agent_usage_summary' ? [summary] : [] },
      error: null,
      isLoading: pipe === 'agent_usage_timeseries',
      isFetching: pipe === 'agent_usage_timeseries',
      refetch: vi.fn(),
      dataUpdatedAt: 0,
    }));
    const result = readAgentData(period, true);
    expect(result.usage.loading).toBe(true);
    expect(result.summary).toEqual(summary);
    expect(result.isEmpty).toBe(false);
    expect(Object.values(result.loading).some(Boolean)).toBe(false);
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

  it('ignores cached failures on Agents sections absent from the overview', () => {
    vi.mocked(useTinybirdQuery).mockImplementation(({ enabled }) => ({
      data: null,
      error: enabled === false ? new Error('Previously failed') : null,
      isLoading: false,
      isFetching: false,
      refetch: vi.fn(),
      dataUpdatedAt: 0,
    }));
    expect(readAgentData(period, true).failedSurfaces).toEqual([]);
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
