'use client';

import { useCallback, useMemo, useState } from 'react';
import Link from 'next/link';
import { useQuery } from 'convex/react';
import { api } from '@trace-flow/convex/_generated/api';
import { AGENT_VISIBILITY_DAYS } from '@trace-flow/types';
import { useSearchParams } from 'next/navigation';
import { Bot, X } from 'lucide-react';
import { PageToolbar } from '@/components/shared/PageToolbar';
import { TIME_RANGES } from '@/components/usage/types';
import { formatCurrency, formatNumber, parseTinybirdDate } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useRepoDirectory } from '@/hooks/useRepoDirectory';
import { SOURCE_LABELS } from './pivot';
import { useAgentFilters } from './useAgentFilters';
import { useAgentData } from './useAgentData';
import { useAgentModelOptions } from './useAgentModelOptions';
import { AGENT_SOURCES, type AgentMetric, type AgentUsageGroupBy } from './types';
import { MultiFilterDropdown } from './MultiFilterDropdown';
import { AgentBentoGrid } from './AgentBentoGrid';
import { resolveAttentionThreshold } from './contextHealth';
import {
  hasLoadedAgentData,
  hasLoadedAgentDetailData,
  resolveAgentMainView,
  shouldShowAgentEmptyState,
} from './agentAnalyticsState';

export function AgentAnalytics() {
  const session = useQuery(api.app.sessionContext);
  if (session === undefined)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        Loading agent analytics...
      </p>
    );
  return (
    <AgentDashboard visibilityDays={AGENT_VISIBILITY_DAYS[session.subscription?.tier ?? 'hobby']} />
  );
}

function AgentDashboard({ visibilityDays }: { visibilityDays: number }) {
  const searchParams = useSearchParams();
  const {
    timeRange,
    setTimeRange,
    sources,
    toggleSource,
    models,
    toggleModel,
    repos,
    toggleRepo,
    period,
    hasFilters,
    clearFilters,
    filterParams,
  } = useAgentFilters(visibilityDays);
  const attentionThresholdTokens = useMemo(
    () => resolveAttentionThreshold(searchParams.get('attention_threshold_tokens')),
    [searchParams],
  );
  // The priciest-conversations fetch runs only while the spend-concentration cell is expanded.
  const [spendDetailOpen, setSpendDetailOpen] = useState(false);
  const [usageGroupBy, setUsageGroupBy] = useState<AgentUsageGroupBy>('source');
  const [metric, setMetric] = useState<AgentMetric>('cost_usd');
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
  } = useAgentData({
    filterParams,
    period,
    usageGroupBy,
    models,
    attentionThresholdTokens,
    spendDetailEnabled: spendDetailOpen,
  });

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
  const toggleUsageGroup = useCallback(
    (value: string) => {
      if (usageGroupBy === 'model') toggleModel(value);
      else if (usageGroupBy === 'source') toggleSource(value);
      else toggleRepo(value);
    },
    [usageGroupBy, toggleModel, toggleRepo, toggleSource],
  );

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
    isLoading: isLoading || (isEmpty && usage.loading),
    hasError: Boolean(hasError),
    hasAnyLoadedData,
    shouldShowEmptyState,
    hasSummary: Boolean(summary),
    summaryFailed,
  });

  return (
    <div className="animate-fade-in">
      <PageToolbar className="flex-wrap gap-2">
        <div className="min-w-0 flex-1 basis-60">
          <h1 className="text-sm font-medium text-foreground">Agent Analytics</h1>
          <p className="text-sm text-muted-foreground">
            Estimated cost, tokens, and activity from coding-agent transcripts.
          </p>
        </div>
        <div className="flex w-full flex-wrap items-center gap-2 xl:w-auto">
          {hasFilters && (
            <button
              type="button"
              onClick={clearFilters}
              className="flex items-center gap-1 rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              <X className="h-3 w-3" />
              Clear filters
            </button>
          )}
          <MultiFilterDropdown
            label="Source"
            values={sources}
            options={[...AGENT_SOURCES]}
            labelMap={SOURCE_LABELS}
            onToggle={toggleSource}
            onClear={() => sources.forEach(toggleSource)}
          />
          <MultiFilterDropdown
            label="Model"
            values={models}
            options={modelOptions}
            onToggle={toggleModel}
            onClear={() => models.forEach(toggleModel)}
          />
          <MultiFilterDropdown
            label="Project"
            values={repos}
            options={repoOptions}
            onToggle={toggleRepo}
            onClear={() => repos.forEach(toggleRepo)}
            labelMap={repoLabelMap}
          />
          <div
            role="group"
            aria-label="Time range"
            className="flex max-w-full rounded-lg border border-border bg-card"
          >
            {TIME_RANGES.map((range) => (
              <button
                type="button"
                key={range.value}
                aria-pressed={timeRange === range.value}
                onClick={() => setTimeRange(range.value)}
                className={`px-2 sm:px-3 py-1.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
                  timeRange === range.value
                    ? 'bg-primary/10 text-primary'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {range.label}
              </button>
            ))}
          </div>
        </div>
      </PageToolbar>

      {period.liveEnd != null && (
        <div
          role="status"
          className="mb-4 flex flex-wrap items-baseline gap-x-5 gap-y-1 rounded-xl bg-card/40 px-5 py-3 text-sm tabular-nums"
        >
          <strong className="font-semibold">Today so far</strong>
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
          className={cn(
            'mb-6 rounded-lg border p-4 text-sm',
            hasAnyLoadedData
              ? 'border-amber-500/30 bg-amber-500/10 text-amber-300'
              : 'border-red-500/30 bg-red-500/10 text-red-400',
          )}
        >
          {hasAnyLoadedData
            ? `Could not load: ${failedSurfaceLabels}. Loaded sections are still shown.`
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
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <div className="h-4 w-4 animate-spin rounded-full border-2 border-primary border-t-transparent" />
          Loading agent analytics...
        </div>
      ) : mainView === 'error' ? null : mainView === 'empty' && period.liveEnd != null ? (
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
              Through {period.through}. Select This Month to see today’s usage.
            </p>
          </div>
          {!hasFilters ? (
            <>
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
              </div>
            </>
          ) : null}
        </div>
      ) : (
        <AgentBentoGrid
          summary={summary}
          priorSummary={priorSummary}
          panel={{
            usage,
            metric,
            onMetricChange: setMetric,
            onGroupByChange: setUsageGroupBy,
            onGroupToggle: toggleUsageGroup,
            labelFor,
          }}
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
