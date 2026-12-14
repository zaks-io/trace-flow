'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useQuery } from 'convex/react';
import { api } from '@trace-flow/convex/_generated/api';
import { AGENT_VISIBILITY_DAYS } from '@trace-flow/types';
import { useSearchParams } from 'next/navigation';
import { Bot } from 'lucide-react';
import { AgentToolbar } from './AgentToolbar';
import { AgentOverview } from './AgentOverview';
import { formatCurrency, formatNumber, parseTinybirdDate } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useRepoDirectory } from '@/hooks/useRepoDirectory';
import { useAgentFilters } from './useAgentFilters';
import { useAgentData } from './useAgentData';
import { useAgentModelOptions } from './useAgentModelOptions';
import { AgentBentoGrid } from './AgentBentoGrid';
import { resolveAttentionThreshold } from './contextHealth';
import {
  hasLoadedAgentData,
  hasLoadedAgentDetailData,
  resolveAgentMainView,
  shouldShowAgentEmptyState,
} from './agentAnalyticsState';

export function AgentAnalytics({ overview = false }: { overview?: boolean }) {
  const session = useQuery(api.app.sessionContext);
  if (!session?.user)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        Loading agent analytics...
      </p>
    );
  return (
    <AgentDashboard
      overview={overview}
      visibilityDays={AGENT_VISIBILITY_DAYS[session.subscription?.tier ?? 'hobby']}
    />
  );
}

function AgentDashboard({
  visibilityDays,
  overview,
}: {
  visibilityDays: number;
  overview: boolean;
}) {
  const searchParams = useSearchParams();
  const filters = useAgentFilters(visibilityDays, overview);
  const {
    models,
    repos,
    period,
    hasFilters,
    filterParams,
    usageGroupBy,
    setUsageGroupBy,
    metric,
    setMetric,
    toggleUsageGroup,
  } = filters;
  const attentionThresholdTokens = useMemo(
    () => resolveAttentionThreshold(searchParams.get('attention_threshold_tokens')),
    [searchParams],
  );
  // The priciest-conversations fetch runs only while the spend-concentration cell is expanded.
  const [spendDetailOpen, setSpendDetailOpen] = useState(false);
  const data = useAgentData({
    filterParams,
    period,
    usageGroupBy,
    models,
    attentionThresholdTokens,
    spendDetailEnabled: spendDetailOpen,
    overview,
  });
  const {
    usage,
    today,
    todayLoading,
    priorSummary,
    summary,
    costDistribution,
    costByDepth,
    reviewUnitCosts,
    topSessions,
    topSessionsLoading,
    notableTotal,
    notableByRepo,
    contextHealth,
    failures,
    deltas,
    isLoading,
    hasError,
    failedSurfaces,
    isEmpty,
    timezone,
  } = data;
  // Resolve repo_fingerprint -> display name; loaded whenever there is data to show.
  const windowParams = useMemo(
    () => ({ start_time_ms: period.priorStart, end_time_ms: period.liveEnd ?? period.end }),
    [period],
  );
  const repoLabelMap = useRepoDirectory(
    windowParams,
    !period.unavailable &&
      (period.liveEnd != null || !isEmpty || Boolean(priorSummary?.message_count)),
  );
  const labelFor = useMemo(
    () => (value: string) => repoLabelMap.get(value) ?? value.slice(0, 8),
    [repoLabelMap],
  );
  const repoOptions = useMemo(() => {
    const set = new Set(repoLabelMap.keys());
    for (const r of repos) set.add(r);
    return [...set];
  }, [repoLabelMap, repos]);

  const discoveredModels = useAgentModelOptions(
    period.liveEnd == null ? filterParams : { ...filterParams, end_time_ms: period.liveEnd },
  );
  const modelOptions = useMemo(() => {
    const set = new Set(discoveredModels);
    for (const m of models) set.add(m);
    return [...set];
  }, [discoveredModels, models]);
  const timeseries = usage.current.length
    ? usage.current
    : usage.history.filter(
        (row) =>
          row.message_count > 0 &&
          parseTinybirdDate(row.bucket_start).getTime() >= period.priorStart,
      );
  const hasAnyLoadedData = hasLoadedAgentData({
    summary,
    timeseries,
    contextHealth,
    failures,
    deltas,
  });
  const shouldShowEmptyState = shouldShowAgentEmptyState({
    isEmpty,
    hasError,
    hasLoadedData: hasAnyLoadedData,
    hasLoadedDetailData: hasLoadedAgentDetailData({ timeseries, contextHealth, failures, deltas }),
  });
  const failedSurfaceLabels =
    failedSurfaces.map((failure) => failure.label).join(', ') || 'one or more analytics sections';
  // A summary FAILURE leaves `summary` null without meaning the workspace is empty. The bento grid
  // needs a non-null summary, so it still can't render — but the empty state would lie ("No agent
  // activity yet") when other surfaces loaded and the toolbar already explains the summary failure.
  const summaryFailed = failedSurfaces.some((failure) => failure.id === 'summary');
  const mainView = resolveAgentMainView({
    isLoading: isLoading || (isEmpty && (usage.loading || todayLoading)),
    hasError: Boolean(hasError),
    hasAnyLoadedData,
    shouldShowEmptyState,
    hasSummary: Boolean(summary),
    summaryFailed,
  });

  const panel = {
    usage,
    metric,
    onMetricChange: setMetric,
    onGroupByChange: setUsageGroupBy,
    onGroupToggle: toggleUsageGroup,
    labelFor,
  };
  return (
    <div className="animate-fade-in">
      {overview && <h1 className="sr-only">Agent usage</h1>}
      <AgentToolbar
        overview={overview}
        filters={filters}
        modelOptions={modelOptions}
        repoOptions={repoOptions}
        repoLabelMap={repoLabelMap}
      />

      {period.liveEnd != null && (
        <div
          role="status"
          className="mb-4 flex flex-wrap items-baseline gap-x-3 gap-y-1 rounded-xl bg-card/40 px-4 py-3 text-xs tabular-nums sm:gap-x-5 sm:px-5 sm:text-sm"
        >
          <strong className="w-full font-semibold sm:w-auto">Today so far</strong>
          {todayLoading ? (
            'Loading…'
          ) : today ? (
            <>
              <span>
                {formatCurrency(today.estimated_cost_usd)} est. cost
                {today.coverage_pct != null && today.coverage_pct < 1 && ' (lower bound)'}
              </span>
              <span>{formatNumber(today.total_tokens)} tokens</span>
              <span>{formatNumber(today.message_count)} turns</span>
            </>
          ) : (
            'Could not load today’s usage. Refresh to try again.'
          )}
        </div>
      )}

      {hasError && (
        <div
          role="alert"
          className={cn(
            'mb-6 rounded-lg border p-4 text-sm',
            hasAnyLoadedData
              ? 'border-amber-500/30 bg-amber-500/10 text-amber-300'
              : 'border-red-500/30 bg-red-500/10 text-red-400',
          )}
        >
          {hasAnyLoadedData
            ? `Could not load ${failedSurfaceLabels}. Refresh to try again.`
            : 'Failed to load agent analytics. Please try refreshing.'}
        </div>
      )}

      {period.unavailable ? (
        <p className="rounded-xl bg-card/40 p-6 text-sm text-muted-foreground">
          This range is outside your {visibilityDays} days of available history. Choose a more
          recent range.
        </p>
      ) : !period.days ? (
        <p className="text-sm text-muted-foreground">
          Daily comparisons start after the first full day of the month.
        </p>
      ) : mainView === 'loading' ? (
        <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <div className="h-4 w-4 animate-spin rounded-full border-2 border-primary border-t-transparent" />
          Loading agent analytics...
        </div>
      ) : mainView === 'error' ? null : mainView === 'empty' && today?.message_count ? (
        <p className="text-sm text-muted-foreground">
          Today’s activity will appear in the daily charts tomorrow.
        </p>
      ) : mainView === 'empty' && period.liveEnd != null && !overview ? (
        <p className="text-sm text-muted-foreground">
          No activity this month through {period.through}.
        </p>
      ) : mainView === 'empty' || !summary ? (
        <div className="flex flex-col items-center gap-4 rounded-xl bg-card/40 px-6 py-16 text-center">
          <Bot className="h-10 w-10 text-muted-foreground/40" />
          <div className="space-y-2">
            <p className="text-sm font-medium text-foreground">
              {hasFilters ? 'No agent activity for these filters' : 'No activity in this range'}
            </p>
            <p className="max-w-md text-sm text-muted-foreground">
              Through {period.through}.{' '}
              {period.liveEnd == null && 'Select This Month to see today’s usage.'}
            </p>
          </div>
          {!hasFilters ? (
            <div className="flex flex-wrap justify-center gap-3">
              <a
                href="https://downloads.zaks.sh/trace-flow/desktop/latest/trace-flow-desktop.dmg"
                className="rounded-lg bg-primary px-3 py-2 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90"
              >
                Download for macOS
              </a>
              <a
                href="https://downloads.zaks.sh/trace-flow/desktop/latest/trace-flow-desktop-setup.exe"
                className="rounded-lg border border-border bg-card px-3 py-2 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                Download for Windows
              </a>
              <Link
                href="/docs/collector"
                className="rounded-lg border border-border bg-card px-3 py-2 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                Collector guide
              </Link>
              {overview && (
                <Link
                  href="/app?view=api"
                  className="rounded-lg px-3 py-2 text-xs font-medium text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                >
                  View API usage and setup
                </Link>
              )}
            </div>
          ) : null}
        </div>
      ) : overview ? (
        <AgentOverview filters={filters} panel={panel} data={data} summary={summary} />
      ) : (
        <AgentBentoGrid
          summary={summary}
          priorSummary={priorSummary}
          panel={panel}
          costDistribution={costDistribution}
          costByDepth={costByDepth}
          reviewUnitCosts={reviewUnitCosts}
          topSessions={topSessions}
          topSessionsLoading={topSessionsLoading}
          onSpendDetailToggle={setSpendDetailOpen}
          notableTotal={notableTotal}
          notableByRepo={notableByRepo}
          contextHealth={contextHealth}
          failures={failures}
          deltas={deltas}
          filterParams={filterParams}
          timezone={timezone}
        />
      )}
    </div>
  );
}
