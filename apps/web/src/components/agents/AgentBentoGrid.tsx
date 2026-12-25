'use client';

import { useMemo, useState } from 'react';
import { formatNumber, parseTinybirdDate } from '@/lib/format';
import type { AnalystPageContextReference } from '@/components/analyst/pageContext';
import { NotableChangesStrip } from './NotableChangesStrip';
import { ConversationSizeHistogram } from './ConversationSizeHistogram';
import { ContextDistributionCell } from './ContextDistributionCell';
import { CostByDepthCell } from './CostByDepthCell';
import { DailyActiveUsage } from './DailyActiveUsage';
import { SpendConcentrationDetail } from './SpendConcentrationDetail';
import { StatTile } from './StatTile';
import { ReviewUnitCostsCell } from './ReviewUnitCostsCell';
import { UsageOverTimeCell, type UsagePanelProps } from './UsageOverTimeCell';
import { VelocityBar } from './VelocityBar';
import { buildAttentionSignals } from './buildAttentionSignals';
import { buildBurnRateStats, hasUsableBurnRateBuckets, type BurnRateStats } from './burnRate';
import { computeDelta } from './delta';
import { generatedTokenShare } from './agentSessionSizes';
import type { useAgentData } from './useAgentData';
import { AnalyticsSkeleton } from '@/components/shared/AnalyticsSkeleton';
import { BentoCell } from './BentoCell';

/** Only one drill-down is open at a time, except the always-present notable-changes strip. */
type ExpandableCell = 'conversationSize' | 'spendConcentration';

export function AgentBentoGrid({
  data,
  panel,
  onSpendDetailToggle,
  filterParams,
}: {
  data: ReturnType<typeof useAgentData>;
  panel: UsagePanelProps;
  onSpendDetailToggle: (open: boolean) => void;
  filterParams: Record<string, string | number>;
}) {
  const {
    summary,
    priorSummary,
    loading,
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
    timezone,
    failedSurfaces,
  } = data;
  const [expanded, setExpanded] = useState<ExpandableCell | null>(null);
  const [notableOpen, setNotableOpen] = useState(false);
  const { usage, labelFor } = panel;
  const { current, history, period, truncated, historyFailed } = usage;
  const windowDays = period.days;
  const comparable = priorSummary != null && period.priorStart >= period.cutoff;
  const toggle = (cell: ExpandableCell) => {
    const next = expanded === cell ? null : cell;
    setExpanded(next);
    onSpendDetailToggle(next === 'spendConcentration');
  };

  const stats: BurnRateStats | null = useMemo(() => {
    if (!summary || truncated || !hasUsableBurnRateBuckets(current)) return null;
    return buildBurnRateStats({
      summary,
      currentRows: current,
      priorRows: history.filter(
        (row) => parseTinybirdDate(row.bucket_start).getTime() >= period.priorStart,
      ),
      filterParams,
      timezone,
    });
  }, [summary, current, history, period, truncated, filterParams, timezone]);

  const signals = useMemo(
    () =>
      buildAttentionSignals({
        summary,
        contextHealth,
        notableTotal,
        failures,
      }),
    [summary, contextHealth, notableTotal, failures],
  );

  const tokensDelta =
    summary && comparable
      ? computeDelta(summary.total_tokens, priorSummary.total_tokens)
      : undefined;
  const sessionsDelta =
    summary && comparable
      ? computeDelta(summary.session_count, priorSummary.session_count)
      : undefined;
  const generatedShare = costDistribution ? generatedTokenShare(costDistribution) : null;
  const contextFor = (objectId: string, label: string): AnalystPageContextReference => ({
    surface: 'agents',
    objectId,
    label,
    route: '/app/agents',
    filters: filterParams,
  });

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-6 xl:grid-cols-12">
      <UsageOverTimeCell
        {...panel}
        stats={stats}
        coverage={summary?.coverage_pct ?? null}
        contextReference={contextFor('usage-over-time', 'Usage over time')}
      />

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3 lg:col-span-6 xl:col-span-4 xl:grid-cols-1">
        <StatTile
          label="Tokens processed"
          loading={loading.summary}
          deltaLoading={loading.priorSummary}
          value={summary ? formatNumber(summary.total_tokens) : 'Unavailable'}
          sub={
            generatedShare != null
              ? `${Math.round(generatedShare * 100)}% generated, rest is cache read`
              : 'input + output + cache read + cache write'
          }
          delta={tokensDelta}
          contextReference={contextFor('tokens-processed', 'Tokens processed')}
        />
        <StatTile
          label="Conversations"
          loading={loading.summary}
          deltaLoading={loading.priorSummary}
          value={summary ? formatNumber(summary.session_count) : 'Unavailable'}
          sub={
            stats
              ? `${formatNumber(Math.round(stats.sessionsPerActiveDay * 10) / 10)} / active day`
              : undefined
          }
          delta={sessionsDelta}
          contextReference={contextFor('conversations', 'Conversations')}
        />
        <StatTile
          label="Active days"
          loading={loading.summary || usage.loading}
          value={stats ? formatNumber(stats.activeDays) : '—'}
          sub={
            stats
              ? `of ${formatNumber(Math.round(stats.calendarDays))} in range`
              : 'No daily activity available'
          }
          contextReference={contextFor('active-days', 'Active days')}
        />
        <div className="sm:col-span-3 xl:col-span-1">
          {loading.summary || usage.loading ? (
            <BentoCell title="Daily active usage">
              <AnalyticsSkeleton label="daily active usage" />
            </BentoCell>
          ) : (
            <DailyActiveUsage
              stats={stats}
              comparable={comparable && !historyFailed}
              contextReference={contextFor('daily-active-usage', 'Daily active usage')}
            />
          )}
        </div>
      </div>

      {/* Row 2 — Q4 cost-per-conversation distribution + Q3 per-turn context distribution */}
      <div className="lg:col-span-6 xl:col-span-6">
        <ConversationSizeHistogram
          loading={loading.costDistribution}
          failed={failedSurfaces.some((s) => s.id === 'costDistribution')}
          row={costDistribution}
          windowDays={windowDays}
          expanded={expanded === 'conversationSize'}
          onToggleExpand={() => toggle('conversationSize')}
          contextReference={contextFor('cost-per-conversation', 'Cost per conversation')}
        />
      </div>
      <div className="lg:col-span-6 xl:col-span-6">
        <ContextDistributionCell
          loading={loading.context}
          failed={failedSurfaces.some((s) => s.id === 'context')}
          row={contextHealth}
          windowDays={windowDays}
          contextReference={contextFor('per-turn-context-size', 'Per-turn context size')}
        />
      </div>

      {/* Row 3 — Q4b how per-turn cost & context grow as a conversation deepens */}
      <div className="lg:col-span-6 xl:col-span-12">
        {loading.costByDepth ? (
          <BentoCell title="Cost as conversations deepen">
            <AnalyticsSkeleton
              label="cost as conversations deepen"
              variant="chart"
              className="h-56"
            />
          </BentoCell>
        ) : (
          <CostByDepthCell
            rows={costByDepth}
            windowDays={windowDays}
            contextReference={contextFor(
              'cost-as-conversations-deepen',
              'Cost as conversations deepen',
            )}
          />
        )}
      </div>

      {/* Row 4 — directly linked review units */}
      <div className="lg:col-span-6 xl:col-span-12">
        {loading.reviewUnitCosts ? (
          <BentoCell title="Review unit costs">
            <AnalyticsSkeleton label="review unit costs" />
          </BentoCell>
        ) : (
          <ReviewUnitCostsCell rows={reviewUnitCosts} labelFor={labelFor} />
        )}
      </div>

      {/* Row 5 — Q5 where spend concentrates */}
      <div className="lg:col-span-6 xl:col-span-12">
        {loading.costDistribution ? (
          <BentoCell title="Where spend concentrates">
            <AnalyticsSkeleton label="where spend concentrates" variant="chart" className="h-56" />
          </BentoCell>
        ) : (
          <VelocityBar
            row={costDistribution}
            windowDays={windowDays}
            expanded={expanded === 'spendConcentration'}
            onToggleExpand={() => toggle('spendConcentration')}
            contextReference={contextFor('where-spend-concentrates', 'Where spend concentrates')}
            expandedContent={
              <SpendConcentrationDetail
                sessions={topSessions}
                loading={topSessionsLoading}
                labelFor={labelFor}
              />
            }
          />
        )}
      </div>

      {/* Row 6 — Q6 notable changes, always present */}
      <div className="lg:col-span-6 xl:col-span-12">
        {loading.notable ? (
          <BentoCell title="Notable changes">
            <AnalyticsSkeleton label="notable changes" />
          </BentoCell>
        ) : (
          <NotableChangesStrip
            signals={signals}
            notableTotal={notableTotal}
            notableByRepo={notableByRepo}
            deltas={deltas}
            failures={failures}
            windowDays={windowDays}
            labelFor={labelFor}
            expanded={notableOpen}
            onToggleExpand={() => setNotableOpen((open) => !open)}
            contextReference={contextFor('notable-changes', 'Notable changes')}
          />
        )}
      </div>
    </div>
  );
}
