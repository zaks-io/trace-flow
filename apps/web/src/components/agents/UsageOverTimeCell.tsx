'use client';

import type { AnalystPageContextReference } from '@/components/analyst/pageContext';
import { formatCurrency, formatNumber, formatPercent } from '@/lib/format';
import { AgentUsageSkeleton } from './AgentUsageSkeleton';
import { AgentUsageChart } from './AgentUsageChart';
import { BentoCell } from './BentoCell';
import { CostProjection } from './CostProjection';
import { SegmentedControl } from './SegmentedControl';
import { UsageContributions } from './UsageContributions';
import type { BurnRateStats } from './burnRate';
import { computeDelta } from './delta';
import { pivotByGroup, type UsageChartData } from './pivot';
import { AGENT_GROUP_BY_LABEL, type AgentMetric, type AgentUsageGroupBy } from './types';
import type { useAgentData } from './useAgentData';

const METRICS = [
  { value: 'cost_usd', label: 'Est. cost' },
  { value: 'total_tokens', label: 'Tokens' },
  { value: 'message_count', label: 'Turns' },
] as const;

const GROUPS = (['source', 'model', 'repo'] as const).map((value) => ({
  value,
  label: AGENT_GROUP_BY_LABEL[value],
}));

export interface UsagePanelProps {
  usage: ReturnType<typeof useAgentData>['usage'];
  metric: AgentMetric;
  onMetricChange: (next: AgentMetric) => void;
  onGroupByChange: (next: AgentUsageGroupBy) => void;
  onGroupToggle: (value: string) => void;
  labelFor: (value: string) => string;
}

export function UsageOverTimeCell({
  usage,
  metric,
  onMetricChange,
  onGroupByChange,
  onGroupToggle,
  labelFor,
  contextReference,
  stats,
  coverage,
  overviewChart,
}: UsagePanelProps & {
  overviewChart?: UsageChartData;
  contextReference?: AnalystPageContextReference;
  stats: BurnRateStats | null;
  coverage: number | null;
}) {
  const { period, groupBy, loading, failed, historyFailed, truncated } = usage;
  const chart = overviewChart ?? pivotByGroup({ ...usage, metric, labelFor });
  const delta = computeDelta(chart.total, chart.prior);
  const percent = delta == null ? null : Number(delta.toFixed(1));
  const cost = metric === 'cost_usd';
  const format = (value: number) =>
    cost
      ? value === 0
        ? '$0.00'
        : formatCurrency(value)
      : formatNumber(Math.round(value * 100) / 100);
  const formatDetail = (value: number) => {
    if (cost && Math.abs(value) < 1000) return format(value);
    return value.toLocaleString('en-US', {
      style: cost ? 'currency' : 'decimal',
      currency: 'USD',
      maximumFractionDigits: 2,
    });
  };
  const limited = period.limited;
  const days = period.days;
  const message = failed
    ? 'Could not load usage. Refresh to try again.'
    : truncated
      ? 'Too many results. Narrow your filters to see the full comparison.'
      : chart.series.length === 0
        ? 'No turns in this range.'
        : null;

  return (
    <BentoCell
      title="Usage over time"
      className="lg:col-span-6 xl:col-span-8"
      contextReference={contextReference}
      toolbar={
        <div className="flex flex-wrap gap-2">
          <SegmentedControl
            ariaLabel="Usage metric"
            value={metric}
            options={METRICS}
            onChange={onMetricChange}
          />
          <SegmentedControl
            ariaLabel="Group usage by"
            value={groupBy}
            options={GROUPS}
            onChange={onGroupByChange}
          />
        </div>
      }
    >
      {loading ? (
        <AgentUsageSkeleton />
      ) : message ? (
        <p role="status" className="py-12 text-sm text-muted-foreground">
          {message}
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <p className="text-sm text-muted-foreground">
              <span className="mr-1 font-mono text-3xl font-semibold tracking-tight text-foreground sm:text-4xl">
                {format(chart.total / days)}
              </span>{' '}
              per day
            </p>
            {chart.comparable && (
              <p className="text-xs text-muted-foreground">
                <strong className="mr-1 text-base font-semibold tabular-nums text-foreground">
                  {percent == null
                    ? chart.total > 0
                      ? 'New'
                      : 'No change'
                    : `${percent > 0 ? '+' : ''}${percent}%`}
                </strong>{' '}
                vs prior {days} {days === 1 ? 'day' : 'days'}
              </p>
            )}
          </div>
          <p className="mb-3 mt-1 text-xs leading-relaxed text-muted-foreground">
            {format(chart.total)} total · {limited && `${days} days shown · `}
            Through {period.through}
            {cost && (
              <>
                {' '}
                · Lower bound
                {coverage != null && ` · ${formatPercent(coverage * 100)} of turns priced`}
              </>
            )}
          </p>
          {chart.weekly && (
            <p className="mb-2 text-xs text-muted-foreground">
              Daily averages by week, starting Monday. Partial weeks count only days shown.
            </p>
          )}
          {!chart.comparable && (
            <p className="mb-2 text-xs text-muted-foreground">
              {historyFailed
                ? 'Prior usage unavailable. Refresh to try again.'
                : `Your plan includes ${period.visibilityDays} days of history. A full comparison is unavailable.`}
            </p>
          )}
          <AgentUsageChart
            chart={chart}
            format={format}
            formatDetail={formatDetail}
            onGroupClick={onGroupToggle}
            drillDown={Boolean(overviewChart)}
          />
          {!overviewChart && (
            <UsageContributions
              chart={chart}
              format={format}
              group={AGENT_GROUP_BY_LABEL[groupBy]}
              period={period}
              invert={cost}
            />
          )}
          {chart.series.some((s) => s.value === null) && (
            <p className="text-xs text-muted-foreground">
              {groupBy === 'repo' && 'Other combines projects outside the top eight.'}
              {chart.series.some((s) => s.isMakerOther) &&
                'Hatched bars combine models beyond each provider’s top three. '}
              {groupBy === 'model' &&
                chart.series.some((s) => !s.maker) &&
                'Other includes unidentified models and any remaining models without a provider color.'}
            </p>
          )}
          {stats && !limited && (
            <CostProjection stats={stats} days={days} through={period.through} />
          )}
        </>
      )}
    </BentoCell>
  );
}
