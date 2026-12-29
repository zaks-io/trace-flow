import { ProviderIcon } from '../shared/ProviderIcon';
import { usageFill } from './usageFill';
import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { AnalyticsSkeleton } from '@/components/shared/AnalyticsSkeleton';
import { Skeleton } from '@/components/ui/skeleton';
import { ArrowUpRight } from 'lucide-react';
import { formatCurrency, formatNumber, formatPercent } from '@/lib/format';
import { ConversationSizeHistogram } from './ConversationSizeHistogram';
import { ContextDistributionCell } from './ContextDistributionCell';
import { pivotByGroup } from './pivot';
import { DeltaBadge } from './DeltaBadge';
import { computeDelta } from './delta';
import { AGENT_GROUP_BY_LABEL } from './types';
import type { useAgentData } from './useAgentData';
import { groupHref, type useAgentFilters } from './useAgentFilters';
import { UsageOverTimeCell, type UsagePanelProps } from './UsageOverTimeCell';

export function AgentOverview({
  panel,
  data,
  filters,
}: {
  panel: UsagePanelProps;
  data: ReturnType<typeof useAgentData>;
  filters: ReturnType<typeof useAgentFilters>;
}) {
  const router = useRouter();
  const [expanded, setExpanded] = useState(false);
  const { summary, loading, priorSummary, contextHealth, costDistribution, failedSurfaces } = data;
  const { groupBy } = panel.usage;
  const cost = panel.metric === 'cost_usd';
  const format = cost ? formatCurrency : formatNumber;
  const chart = pivotByGroup({ ...panel.usage, metric: panel.metric, labelFor: panel.labelFor });
  const showBreakdown =
    !panel.usage.loading &&
    !panel.usage.truncated &&
    !panel.usage.failed &&
    chart.series.length > 0;
  const distributionFailed = failedSurfaces.some((s) => s.id === 'costDistribution');
  const contextFailed = failedSurfaces.some((s) => s.id === 'context');
  const totals = [
    { key: 'estimated_cost_usd', label: 'Est. cost', format: formatCurrency },
    { key: 'total_tokens', label: 'Tokens', format: formatNumber },
    { key: 'message_count', label: 'Turns', format: formatNumber },
    { key: 'session_count', label: 'Conversations', format: formatNumber },
  ] as const;
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-6 xl:grid-cols-12">
      <UsageOverTimeCell
        {...panel}
        onGroupToggle={(value) => router.push(groupHref(filters, value))}
        coverage={summary?.coverage_pct ?? null}
        stats={null}
        overviewChart={chart}
      />
      <section className="flex min-w-0 flex-col gap-5 rounded-2xl border border-border/60 bg-card/40 p-5 lg:col-span-6 xl:col-span-4">
        <dl
          aria-busy={loading.summary || loading.priorSummary}
          className="grid grid-cols-2 gap-5 sm:grid-cols-4 xl:grid-cols-2"
        >
          {totals.map(({ key, label, format }) => (
            <div key={key}>
              <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
              <dd className="mt-1 font-mono text-xl font-semibold sm:text-2xl">
                {loading.summary ? (
                  <Skeleton className="h-7 w-20 motion-reduce:animate-none sm:h-8" />
                ) : summary ? (
                  format(summary[key])
                ) : (
                  'Unavailable'
                )}
              </dd>
              {loading.summary || loading.priorSummary ? (
                <dd className="mt-1">
                  <Skeleton className="h-5 w-14 motion-reduce:animate-none" />
                </dd>
              ) : (
                summary &&
                priorSummary && (
                  <dd className="mt-1">
                    <DeltaBadge
                      value={computeDelta(summary[key], priorSummary[key])}
                      invert={key === 'estimated_cost_usd'}
                    />
                  </dd>
                )
              )}
            </div>
          ))}
        </dl>
        {(showBreakdown || panel.usage.loading) && (
          <div className="border-t border-border/60 pt-4">
            <h3 className="text-sm font-semibold">
              {cost ? 'Estimated cost' : panel.metric === 'message_count' ? 'Turns' : 'Tokens'} by{' '}
              {AGENT_GROUP_BY_LABEL[groupBy].toLowerCase()}
            </h3>
            {panel.usage.loading ? (
              <AnalyticsSkeleton label="usage breakdown" className="mt-2" />
            ) : (
              <ul className="mt-2 max-h-64 overflow-y-auto px-1 -mx-1">
                {chart.contributions.map((series) => {
                  const share = chart.total > 0 ? (series.current / chart.total) * 100 : null;
                  const content = (
                    <>
                      <div className="flex items-center gap-2 text-xs">
                        <ProviderIcon maker={series.maker} />
                        <span className="truncate font-medium">{series.name}</span>
                        {series.value && (
                          <ArrowUpRight
                            aria-hidden
                            className="size-3 shrink-0 text-muted-foreground group-hover:text-primary"
                          />
                        )}
                        <span className="ml-auto font-mono">{format(series.current)}</span>
                        {share != null && (
                          <span className="w-10 shrink-0 text-right tabular-nums text-muted-foreground">
                            {formatPercent(share)}
                          </span>
                        )}
                      </div>
                      <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted">
                        <div
                          className="h-full rounded-full"
                          style={{ width: (share ?? 0) + '%', ...usageFill(series) }}
                        />
                      </div>
                    </>
                  );
                  return (
                    <li key={series.id}>
                      {series.value ? (
                        <Link
                          className="group block rounded-md py-2.5 focus-visible:ring-inset hover:text-primary focus-visible:ring-2 focus-visible:ring-ring"
                          href={groupHref(filters, series.value)}
                        >
                          {content}
                        </Link>
                      ) : (
                        <div className="py-2.5">{content}</div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </section>
      <div className="grid min-w-0 lg:col-span-6">
        <ConversationSizeHistogram
          loading={loading.costDistribution}
          failed={distributionFailed}
          row={costDistribution}
          windowDays={panel.usage.period.days}
          expanded={expanded}
          onToggleExpand={() => setExpanded(!expanded)}
        />
      </div>
      <div className="grid min-w-0 lg:col-span-6">
        <ContextDistributionCell
          loading={loading.context}
          failed={contextFailed}
          row={contextHealth}
          windowDays={panel.usage.period.days}
        />
      </div>
    </div>
  );
}
