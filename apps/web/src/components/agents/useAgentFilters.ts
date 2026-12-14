import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { TIME_RANGES, type TimeRange } from '@/components/usage/types';
import { agentWindow, localDay, toggleInList } from './filters';
import { AGENT_SOURCES, type AgentMetric, type AgentUsageGroupBy } from './types';

export function readAgentFilters(params: Pick<URLSearchParams, 'get'>, overview: boolean) {
  const timeRange =
    TIME_RANGES.find((range) => range.value === params.get('range'))?.value ??
    (overview ? '7d' : '30d');
  const metric = params.get('metric');
  const group = params.get('group');
  const list = (key: string) => [...new Set(params.get(key)?.split(',').filter(Boolean))];
  return {
    timeRange,
    metric: metric === 'total_tokens' || metric === 'message_count' ? metric : 'cost_usd',
    usageGroupBy: group === 'model' || group === 'repo' ? group : 'source',
    sources: list('sources').filter((value) => AGENT_SOURCES.some((source) => source === value)),
    models: list('models'),
    repos: list('repos'),
  } as const;
}

type FilterState = ReturnType<typeof readAgentFilters>;

export function agentsHref(state: FilterState) {
  const params = new URLSearchParams({
    range: state.timeRange,
    metric: state.metric,
    group: state.usageGroupBy,
  });
  for (const key of ['sources', 'models', 'repos'] as const) {
    if (state[key].length) params.set(key, state[key].join(','));
  }
  return '/app/agents?' + params.toString();
}

// Native history keeps the chart interactive without re-running the dashboard server page.
// https://nextjs.org/docs/app/getting-started/linking-and-navigating#native-history-api
function updateFilters(changes: Record<string, string>) {
  const url = new URL(window.location.href);
  for (const [key, value] of Object.entries(changes)) {
    if (value) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
  }
  window.history.replaceState(null, '', url);
}

export function useAgentFilters(visibilityDays: number, overview: boolean) {
  const params = useSearchParams();
  const state = useMemo(() => readAgentFilters(params, overview), [params, overview]);
  const { timeRange, sources, models, repos, usageGroupBy } = state;
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const refresh = () => setNow(new Date());
    // Resuming a hidden dashboard after midnight must also advance the completed days.
    const delay = localDay(now, 1).getTime() - Date.now();
    const timeout = window.setTimeout(refresh, Math.max(0, delay) + 1);
    const onVisibility = () => {
      if (!document.hidden) refresh();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearTimeout(timeout);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [now]);
  const period = useMemo(
    () => agentWindow(timeRange, visibilityDays, now, overview),
    [timeRange, visibilityDays, now, overview],
  );
  const filterParams = useMemo(() => {
    const result: Record<string, string | number> = {
      start_time_ms: period.start,
      end_time_ms: period.end,
    };
    if (sources.length > 0) result.sources = sources.join(',');
    if (repos.length > 0) result.repos = repos.join(',');
    return result;
  }, [period.start, period.end, sources, repos]);

  const toggle = (key: 'sources' | 'models' | 'repos') => (value: string) => {
    // A second selection can arrive before Next renders the first history update.
    const selected = readAgentFilters(new URLSearchParams(window.location.search), overview)[key];
    updateFilters({ [key]: toggleInList(selected, value).join(',') });
  };
  return {
    ...state,
    setTimeRange: (range: TimeRange) => updateFilters({ range }),
    setMetric: (metric: AgentMetric) => updateFilters({ metric }),
    setUsageGroupBy: (group: AgentUsageGroupBy) => updateFilters({ group }),
    toggleSource: toggle('sources'),
    toggleModel: toggle('models'),
    toggleRepo: toggle('repos'),
    toggleUsageGroup: toggle(
      usageGroupBy === 'source' ? 'sources' : usageGroupBy === 'model' ? 'models' : 'repos',
    ),
    period,
    hasFilters: sources.length > 0 || models.length > 0 || repos.length > 0,
    clearFilters: () => updateFilters({ sources: '', models: '', repos: '' }),
    clearSources: () => updateFilters({ sources: '' }),
    clearModels: () => updateFilters({ models: '' }),
    clearRepos: () => updateFilters({ repos: '' }),
    filterParams,
  };
}

export function groupHref(state: FilterState, value: string) {
  switch (state.usageGroupBy) {
    case 'source':
      return agentsHref({ ...state, sources: [value], usageGroupBy: 'model' });
    case 'model':
      return agentsHref({ ...state, models: [value], usageGroupBy: 'repo' });
    case 'repo':
      return agentsHref({ ...state, repos: [value], usageGroupBy: 'model' });
  }
}
