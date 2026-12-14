'use client';

import type { ComponentProps } from 'react';
import { AnalyticsSkeleton } from '@/components/shared/AnalyticsSkeleton';
import { BarCard, formatCostCompact } from '@/components/shared/BarCard';
import { TOKEN_TYPE_SERIES, buildTokenSegments } from '@/components/shared/tokenTypes';
import { formatNumber, formatCurrency, formatDuration, formatPercent } from '@/lib/format';
import { formatCacheHitRate, getPromptCacheMetrics } from '@/lib/cacheMetrics';
import { ProjectedCostCard } from './ProjectedCostCard';
import {
  canCompareCosts,
  costCoverageLabels,
  isCostIncomplete,
  isCostUnknown,
} from './costCoverage';
import type { SummaryRow, RequestStatsRow, CostForecastRow } from './types';

interface SummaryCardsProps {
  loading: { summary: boolean; forecast: boolean; prevSummary: boolean; requestStats: boolean };
  summary: SummaryRow | undefined;
  prevSummary: SummaryRow | undefined;
  requestStats: RequestStatsRow | undefined;
  forecast: CostForecastRow | null;
}

function computeDelta(current: number | undefined, previous: number | undefined) {
  if (current === undefined || previous === undefined || previous === 0) return undefined;
  return ((current - previous) / previous) * 100;
}

function SummaryMetric({
  pending,
  ...card
}: ComponentProps<typeof BarCard> & { pending: 'comparison' | 'percentiles' | false }) {
  if (!pending) return <BarCard {...card} />;
  if (pending === 'comparison') {
    return (
      <div className="@container relative grid min-w-0">
        <BarCard {...card} />
        <AnalyticsSkeleton
          label={card.label + ' comparison'}
          variant="value"
          className="absolute right-5 bottom-1.5 h-2 w-12 @min-[12rem]:top-5 @min-[12rem]:h-4"
        />
      </div>
    );
  }
  return (
    <div className={`min-w-0 rounded-xl bg-linear-to-br p-5 ${card.accent}`}>
      <p className="text-xs font-medium tracking-wide text-muted-foreground">{card.label}</p>
      <p className="mt-2 font-mono text-3xl font-medium tabular-nums">{card.value}</p>
      <AnalyticsSkeleton label={card.label + ' percentiles'} variant="value" className="mt-3 h-8" />
    </div>
  );
}

export function SummaryCards({
  loading,
  summary,
  prevSummary,
  requestStats,
  forecast,
}: SummaryCardsProps) {
  const costUnknown = summary ? isCostUnknown(summary) : false;
  const costIncomplete = summary ? isCostIncomplete(summary) : false;
  const requestDelta = computeDelta(summary?.request_count, prevSummary?.request_count);
  const costDelta =
    summary && prevSummary && canCompareCosts(summary, prevSummary)
      ? computeDelta(summary.total_cost_usd, prevSummary.total_cost_usd)
      : undefined;

  const errorCount = summary?.error_count ?? 0;
  const successCount = summary ? Math.max(0, summary.request_count - errorCount) : 0;
  const errorRate =
    summary && summary.request_count > 0 ? (errorCount / summary.request_count) * 100 : 0;

  const costPerRequest =
    summary && !costUnknown && summary.request_count > 0
      ? summary.total_cost_usd / summary.request_count
      : null;

  const cacheMetrics = summary
    ? getPromptCacheMetrics({
        promptTotalTokens: summary.input_tokens,
        uncachedInputTokens: summary.uncached_input_tokens,
        cacheReadTokens: summary.cache_read_input_tokens,
        cacheCreationTokens: summary.cache_creation_input_tokens,
        inputCostUsd: summary.input_cost_usd,
        cacheReadCostUsd: summary.cache_read_cost_usd,
        cacheWriteCostUsd: summary.cache_creation_cost_usd,
        promptBaselineCostUsd: summary.prompt_baseline_cost_usd,
        cacheImpactCostUsd: summary.cache_impact_cost_usd,
      })
    : null;

  const projection = loading.forecast ? (
    <AnalyticsSkeleton label="cost projection" className="min-w-0 rounded-xl bg-card/40 p-5" />
  ) : (
    <ProjectedCostCard forecast={forecast} />
  );
  if (loading.summary) {
    return (
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
        {['requests', 'cost', 'projection', 'cost per request', 'duration', 'caching'].map(
          (label) =>
            label === 'projection' ? (
              <div key={label} className="contents">
                {projection}
              </div>
            ) : (
              <AnalyticsSkeleton
                key={label}
                label={label}
                className="min-w-0 rounded-xl bg-card/40 p-5"
              />
            ),
        )}
      </div>
    );
  }

  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
      {/* Requests */}
      <SummaryMetric
        pending={loading.prevSummary && 'comparison'}
        label="Requests"
        value={summary ? formatNumber(summary.request_count) : '-'}
        accent="from-chart-5/20 to-chart-5/5"
        segments={
          summary
            ? [
                {
                  key: 'success',
                  label: 'Success',
                  value: successCount,
                  color: 'var(--color-status-good)',
                },
                {
                  key: 'error',
                  label: 'Error',
                  value: errorCount,
                  color: 'var(--color-status-critical)',
                },
              ]
            : []
        }
        total={summary?.request_count ?? 0}
        formatter={formatNumber}
        inlineLabels={
          summary
            ? [
                {
                  label: 'Success',
                  value: formatNumber(successCount),
                  color: 'var(--color-status-good)',
                },
                {
                  label: 'Error',
                  value: formatNumber(errorCount),
                  color: 'var(--color-status-critical)',
                },
                {
                  label: 'Error Rate',
                  value: formatPercent(errorRate),
                  color: 'var(--color-status-critical)',
                },
              ]
            : undefined
        }
        delta={
          requestDelta !== undefined
            ? { percent: requestDelta, label: 'vs prior period' }
            : undefined
        }
      />

      {/* Total Cost */}
      <SummaryMetric
        pending={loading.prevSummary && 'comparison'}
        label="Estimated Cost"
        value={summary && !costUnknown ? formatCurrency(summary.total_cost_usd) : '-'}
        accent="from-chart-4/20 to-chart-4/5"
        segments={
          summary
            ? buildTokenSegments({
                input: summary.input_cost_usd,
                cacheRead: summary.cache_read_cost_usd,
                cacheWrite: summary.cache_creation_cost_usd,
                output: summary.output_cost_usd,
                reasoning: summary.reasoning_cost_usd,
              })
            : []
        }
        total={summary?.total_cost_usd ?? 0}
        formatter={formatCostCompact}
        inlineLabels={
          summary
            ? [
                ...(summary.upstream_cost_usd > 0
                  ? [
                      {
                        label: 'Upstream',
                        value: formatCurrency(summary.upstream_cost_usd),
                        color: 'var(--color-chart-2)',
                      },
                      {
                        label: 'Delta',
                        value: formatCurrency(summary.total_cost_usd - summary.upstream_cost_usd),
                        color: 'var(--color-muted-foreground)',
                      },
                    ]
                  : []),
                ...costCoverageLabels(summary),
              ]
            : undefined
        }
        delta={
          !costUnknown && costDelta !== undefined
            ? { percent: costDelta, label: 'vs prior period' }
            : undefined
        }
        invertDelta
      />

      {/* Projected Cost */}
      {projection}

      {/* Cost / Request */}
      <SummaryMetric
        pending={loading.requestStats && 'percentiles'}
        label="Cost / Request"
        value={costPerRequest !== null ? formatCurrency(costPerRequest) : '-'}
        accent="from-chart-2/20 to-chart-2/5"
        segments={[]}
        total={0}
        formatter={formatCostCompact}
        inlineLabels={
          requestStats && !costUnknown
            ? [
                {
                  label: 'Median',
                  value: formatCurrency(requestStats.cost_p50),
                  color: 'var(--color-chart-3)',
                },
                {
                  label: 'P75',
                  value: formatCurrency(requestStats.cost_p75),
                  color: 'var(--color-chart-2)',
                },
                {
                  label: 'P95',
                  value: formatCurrency(requestStats.cost_p95),
                  color: 'var(--color-chart-7)',
                },
                {
                  label: 'Max',
                  value: formatCurrency(requestStats.cost_max),
                  color: 'var(--color-chart-5)',
                },
              ]
            : undefined
        }
      />

      {/* Duration */}
      <SummaryMetric
        pending={loading.requestStats && 'percentiles'}
        label="Duration"
        value={summary ? formatDuration(summary.avg_duration_ms) : '-'}
        accent="from-chart-7/20 to-chart-7/5"
        segments={[]}
        total={0}
        formatter={formatDuration}
        inlineLabels={
          requestStats
            ? [
                {
                  label: 'Median',
                  value: formatDuration(requestStats.duration_p50),
                  color: 'var(--color-chart-3)',
                },
                {
                  label: 'P75',
                  value: formatDuration(requestStats.duration_p75),
                  color: 'var(--color-chart-2)',
                },
                {
                  label: 'P95',
                  value: formatDuration(requestStats.duration_p95),
                  color: 'var(--color-chart-7)',
                },
                {
                  label: 'Max',
                  value: formatDuration(requestStats.duration_max),
                  color: 'var(--color-chart-5)',
                },
              ]
            : undefined
        }
      />

      {/* Caching */}
      <BarCard
        label="Caching"
        value={
          summary && cacheMetrics?.cacheHitRate !== null && cacheMetrics?.cacheHitRate !== undefined
            ? `${formatCacheHitRate(cacheMetrics.cacheHitRate)} hit rate`
            : '-'
        }
        accent="from-chart-3/20 to-chart-3/5"
        segments={
          cacheMetrics && cacheMetrics.promptTotalTokens > 0
            ? [
                {
                  key: 'uncached',
                  label: 'Uncached',
                  value: cacheMetrics.uncachedInputTokens,
                  color: TOKEN_TYPE_SERIES.input.color,
                },
                {
                  key: 'cached',
                  label: 'Cached',
                  value: cacheMetrics.cacheReadTokens,
                  color: TOKEN_TYPE_SERIES.cacheRead.color,
                },
                {
                  key: 'warming',
                  label: 'Warmup',
                  value: cacheMetrics.cacheCreationTokens,
                  color: TOKEN_TYPE_SERIES.cacheWrite.color,
                },
              ]
            : []
        }
        total={cacheMetrics?.promptTotalTokens ?? 0}
        formatter={formatNumber}
        showPercent
        inlineLabels={
          cacheMetrics && summary
            ? [
                ...(cacheMetrics.cacheCreationTokens > 0 && cacheMetrics.cacheWriteRate !== null
                  ? [
                      {
                        label: 'Write Rate',
                        value: formatPercent(cacheMetrics.cacheWriteRate),
                        color: TOKEN_TYPE_SERIES.cacheWrite.color,
                      },
                    ]
                  : []),
                ...(!costIncomplete && cacheMetrics.cacheImpactCostUsd !== null
                  ? [
                      {
                        label: 'Cache Impact',
                        value: formatCurrency(cacheMetrics.cacheImpactCostUsd),
                        color:
                          cacheMetrics.cacheImpactCostUsd >= 0
                            ? 'var(--color-status-good)'
                            : 'var(--color-status-critical)',
                      },
                    ]
                  : []),
                ...(!costIncomplete && cacheMetrics.promptBaselineCostUsd !== null
                  ? [
                      {
                        label: 'Prompt Baseline',
                        value: formatCurrency(cacheMetrics.promptBaselineCostUsd),
                        color: 'var(--color-muted-foreground)',
                      },
                    ]
                  : []),
                {
                  label: 'Read Cost',
                  value: costIncomplete ? '-' : formatCurrency(summary.cache_read_cost_usd),
                  color: TOKEN_TYPE_SERIES.cacheRead.color,
                },
                {
                  label: 'Write Cost',
                  value: costIncomplete ? '-' : formatCurrency(summary.cache_creation_cost_usd),
                  color: TOKEN_TYPE_SERIES.cacheWrite.color,
                },
              ]
            : undefined
        }
      />
    </div>
  );
}
