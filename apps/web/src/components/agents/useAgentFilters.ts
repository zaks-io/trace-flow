import { useCallback, useMemo, useState } from 'react';
import type { TimeRange } from '@/components/usage/types';
import { agentWindow, toggleInList } from './filters';

export function useAgentFilters(visibilityDays: number) {
  const [timeRange, setTimeRange] = useState<TimeRange>('30d');
  const [sources, setSources] = useState<string[]>([]);
  const [models, setModels] = useState<string[]>([]);
  const [repos, setRepos] = useState<string[]>([]);
  const toggleSource = useCallback((v: string) => setSources((prev) => toggleInList(prev, v)), []);
  const toggleModel = useCallback((v: string) => setModels((prev) => toggleInList(prev, v)), []);
  const toggleRepo = useCallback((v: string) => setRepos((prev) => toggleInList(prev, v)), []);
  const clearFilters = useCallback(() => {
    setSources([]);
    setModels([]);
    setRepos([]);
  }, []);

  const period = useMemo(() => agentWindow(timeRange, visibilityDays), [timeRange, visibilityDays]);
  const filterParams = useMemo(() => {
    const params: Record<string, string | number> = {
      start_time_ms: period.start,
      end_time_ms: period.end,
    };
    if (sources.length > 0) params.sources = sources.join(',');
    if (repos.length > 0) params.repos = repos.join(',');
    return params;
  }, [period.start, period.end, sources, repos]);

  return {
    timeRange,
    setTimeRange,
    sources,
    toggleSource,
    models,
    toggleModel,
    repos,
    toggleRepo,
    period,
    hasFilters: sources.length > 0 || models.length > 0 || repos.length > 0,
    clearFilters,
    filterParams,
  };
}
