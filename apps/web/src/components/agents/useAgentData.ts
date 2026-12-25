import { useMemo } from 'react';
import { useTinybirdQuery } from '@/hooks/useTinybirdQuery';
import type { TinybirdResponse } from '@/components/usage/types';
import type {
  AgentContextHealthRow,
  AgentCostByDepthRow,
  AgentCostDistributionRow,
  AgentNotableChangeDimension,
  AgentNotableChangeRow,
  AgentReviewUnitCostRow,
  AgentSessionRow,
  AgentSummaryRow,
  AgentTimeseriesRow,
  AgentUsageGroupBy,
  FailureLeaderboardRow,
  ToolDeltaRow,
} from './types';
import { buildContextHealthParams } from './contextHealth';
import type { AgentWindow } from './filters';
import { AGENT_GROUP_BY_LABEL } from './types';

type UseAgentDataParams = {
  filterParams: Record<string, string | number>;
  period: AgentWindow;
  usageGroupBy: AgentUsageGroupBy;
  /** Model IN-list; scopes message-grain usage/context surfaces only. */
  models: string[];
  attentionThresholdTokens: number;
  /** Gates the priciest-conversations fetch to the spend-concentration drill-down being open. */
  spendDetailEnabled: boolean;
  overview?: boolean;
};

/** How many priciest conversations the spend drill-down fetches (raw facts, no aggregation). */
const SPEND_DETAIL_LIMIT = 50;

type AgentDataFailure = {
  id: string;
  label: string;
  error: Error;
};

const EMPTY_ROWS: never[] = [];

type TinybirdQuerySnapshot<T> = {
  data: TinybirdResponse<T> | null;
  error: Error | null;
};

export function getFreshRows<T>(query: TinybirdQuerySnapshot<T>): T[] {
  if (query.error) return EMPTY_ROWS;
  return query.data?.data ?? EMPTY_ROWS;
}

export function getFreshFirstRow<T>(query: TinybirdQuerySnapshot<T>): T | null {
  return getFreshRows(query)[0] ?? null;
}

export function useAgentData({
  filterParams,
  period,
  usageGroupBy,
  models,
  attentionThresholdTokens,
  spendDetailEnabled,
  overview = false,
}: UseAgentDataParams) {
  const timezone = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', []);

  // Tool events have no model. Usage and session-grain surfaces do, so they share this scope.
  const usageParams = useMemo(
    () => (models.length > 0 ? { ...filterParams, models: models.join(',') } : filterParams),
    [filterParams, models],
  );

  const enabled = period.days > 0;
  const detailsEnabled = enabled && !overview;
  const todayQuery = useTinybirdQuery<AgentSummaryRow>({
    pipe: 'agent_usage_summary',
    // The pipe resolves a zero end to server time on every fetch, keeping today's cache key stable.
    params: { ...usageParams, start_time_ms: period.end, end_time_ms: 0 },
    enabled: period.includesToday,
    pollInterval: 60_000,
  });

  // Explicit day grain re-buckets hourly snapshots at local midnight even for 90d.
  const daily = { ...usageParams, group_by: usageGroupBy, granularity: 'day', timezone };
  const currentQuery = useTinybirdQuery<AgentTimeseriesRow>({
    enabled,
    pipe: 'agent_usage_timeseries',
    params: daily,
  });
  const historyQuery = useTinybirdQuery<AgentTimeseriesRow>({
    pipe: 'agent_usage_timeseries',
    params: { ...daily, start_time_ms: period.historyStart, end_time_ms: period.start },
    enabled: enabled && period.start > period.cutoff,
  });

  // Only the summary can count distinct conversations across days and groups. Its built-in
  // prior fields subtract elapsed milliseconds, which can shift the boundary across DST.
  const priorSummaryQuery = useTinybirdQuery<AgentSummaryRow>({
    pipe: 'agent_usage_summary',
    params: { ...usageParams, start_time_ms: period.priorStart, end_time_ms: period.start },
    enabled: enabled && period.priorStart >= period.cutoff,
  });

  const summaryQuery = useTinybirdQuery<AgentSummaryRow>({
    enabled,
    pipe: 'agent_usage_summary',
    params: usageParams,
  });

  const costDistributionQuery = useTinybirdQuery<AgentCostDistributionRow>({
    enabled,
    pipe: 'agent_session_cost_distribution',
    params: usageParams,
  });

  // Per-turn cost/context as conversations deepen (population view over turn_index). Model-scoped
  // like the other message-grain surfaces; one row per depth, fetched for every window.
  const costByDepthQuery = useTinybirdQuery<AgentCostByDepthRow>({
    enabled: detailsEnabled,
    pipe: 'agent_cost_by_depth',
    params: usageParams,
  });

  // Priciest conversations behind the spend-concentration curve; fetched only while the cell is
  // open and scoped exactly like the curve it explains.
  const topSessionsParams = useMemo(
    () => ({ ...usageParams, sort: 'cost', limit: SPEND_DETAIL_LIMIT }),
    [usageParams],
  );

  const topSessionsQuery = useTinybirdQuery<AgentSessionRow>({
    pipe: 'agent_sessions_browser',
    params: topSessionsParams,
    enabled: detailsEnabled && spendDetailEnabled,
  });

  const reviewUnitCostsQuery = useTinybirdQuery<AgentReviewUnitCostRow>({
    enabled: detailsEnabled,
    pipe: 'agent_review_unit_costs',
    params: { ...usageParams, limit: 10 },
  });

  // Repos are the actionable mover unit; the dimension='' total row carries the org baseline.
  const notableByRepoParams = useMemo(
    () => ({ ...usageParams, dimension: 'repo' satisfies AgentNotableChangeDimension, limit: 50 }),
    [usageParams],
  );

  const notableTotalQuery = useTinybirdQuery<AgentNotableChangeRow>({
    enabled: detailsEnabled,
    pipe: 'agent_notable_changes',
    params: usageParams,
  });

  const notableByRepoQuery = useTinybirdQuery<AgentNotableChangeRow>({
    enabled: detailsEnabled,
    pipe: 'agent_notable_changes',
    params: notableByRepoParams,
  });

  const contextQuery = useTinybirdQuery<AgentContextHealthRow>({
    enabled,
    pipe: 'agent_context_health',
    params: buildContextHealthParams({
      filterParams,
      models,
      attentionThresholdTokens,
      limit: 1,
    }),
  });

  const failuresQuery = useTinybirdQuery<FailureLeaderboardRow>({
    enabled: detailsEnabled,
    pipe: 'agent_failure_leaderboard',
    params: { ...filterParams, limit: 100 },
  });

  const deltaQuery = useTinybirdQuery<ToolDeltaRow>({
    enabled: detailsEnabled,
    pipe: 'agent_tool_period_delta',
    params: { ...filterParams, limit: 100 },
  });

  const summary = getFreshFirstRow(summaryQuery);
  const costDistribution = getFreshFirstRow(costDistributionQuery);
  const costByDepth = detailsEnabled ? getFreshRows(costByDepthQuery) : EMPTY_ROWS;
  const topSessions = getFreshRows(topSessionsQuery);
  const reviewUnitCosts = detailsEnabled ? getFreshRows(reviewUnitCostsQuery) : EMPTY_ROWS;
  const notableTotal = getFreshFirstRow(notableTotalQuery);
  const notableByRepo = getFreshRows(notableByRepoQuery);
  const contextHealth = getFreshFirstRow(contextQuery);
  const current = getFreshRows(currentQuery);
  const history = getFreshRows(historyQuery);
  const priorSummary = getFreshFirstRow(priorSummaryQuery);
  const failures = detailsEnabled ? getFreshRows(failuresQuery) : EMPTY_ROWS;
  const deltas = detailsEnabled ? getFreshRows(deltaQuery) : EMPTY_ROWS;

  const loading = {
    summary: summaryQuery.isLoading,
    priorSummary: priorSummaryQuery.isLoading,
    costDistribution: costDistributionQuery.isLoading,
    context: contextQuery.isLoading,
    costByDepth: detailsEnabled && costByDepthQuery.isLoading,
    reviewUnitCosts: detailsEnabled && reviewUnitCostsQuery.isLoading,
    notable:
      detailsEnabled &&
      [
        summaryQuery,
        contextQuery,
        notableTotalQuery,
        notableByRepoQuery,
        failuresQuery,
        deltaQuery,
      ].some((query) => query.isLoading),
  };

  const failureCandidates: Array<{ id: string; label: string; error: Error | null }> = [
    { id: 'summary', label: 'summary cards', error: summaryQuery.error },
    { id: 'priorSummary', label: 'prior summary', error: priorSummaryQuery.error },
    {
      id: 'costDistribution',
      label: 'cost-per-conversation distribution',
      error: costDistributionQuery.error,
    },
    {
      id: 'current',
      label: `usage by ${AGENT_GROUP_BY_LABEL[usageGroupBy].toLowerCase()}`,
      error: currentQuery.error,
    },
    { id: 'history', label: 'usage history', error: historyQuery.error },
    { id: 'context', label: 'context health', error: contextQuery.error },
  ];
  if (detailsEnabled)
    failureCandidates.push(
      {
        id: 'costByDepth',
        label: 'cost as conversations deepen',
        error: costByDepthQuery.error,
      },
      {
        id: 'reviewUnitCosts',
        label: 'review unit costs',
        error: reviewUnitCostsQuery.error,
      },
      { id: 'notableTotal', label: 'notable changes (total)', error: notableTotalQuery.error },
      { id: 'notableByRepo', label: 'notable changes (by repo)', error: notableByRepoQuery.error },
      { id: 'failures', label: 'tool failure leaderboard', error: failuresQuery.error },
      { id: 'deltas', label: 'tool period-over-period comparison', error: deltaQuery.error },
      { id: 'topSessions', label: 'priciest conversations', error: topSessionsQuery.error },
    );
  const failedSurfaces: AgentDataFailure[] = failureCandidates.filter(
    (failure): failure is AgentDataFailure => failure.error instanceof Error,
  );
  const hasError = failedSurfaces[0]?.error ?? null;

  // The summary aggregates billable (assistant) turns over the window, so no billable
  // turns and no sessions is the "no agent activity" signal. A loaded summary response
  // with a null aggregate row (or all-zero counts) means EMPTY regardless of the other
  // (also-empty) surfaces.
  const summaryLoaded = !summaryQuery.isLoading && !summaryQuery.error && summaryQuery.data != null;
  const isEmpty =
    summaryLoaded &&
    (summary == null || (summary.message_count === 0 && summary.session_count === 0));

  // PARTIAL: some billable turns are unpriced (unpriced model or missing token
  // coverage), so the dollar figure is an estimate over a fraction of turns.
  const isPartial = summary?.coverage_pct != null && summary.coverage_pct < 1;

  return {
    today: period.includesToday ? getFreshFirstRow(todayQuery) : null,
    todayLoading: todayQuery.isLoading,
    priorSummary,
    usage: {
      current,
      history,
      period,
      groupBy: usageGroupBy,
      loading: currentQuery.isLoading || historyQuery.isLoading,
      failed: Boolean(currentQuery.error),
      historyFailed: Boolean(historyQuery.error),
      // The pipe caps each response at 10,000 rows. Never show a truncated stack as a total.
      truncated: current.length >= 10_000 || history.length >= 10_000,
    },
    summary,
    costDistribution,
    costByDepth,
    reviewUnitCosts,
    topSessions,
    topSessionsLoading: topSessionsQuery.isLoading,
    notableTotal,
    notableByRepo,
    contextHealth,
    failures,
    deltas,
    loading,
    hasError,
    failedSurfaces,
    isEmpty,
    isPartial,
    timezone,
  };
}
