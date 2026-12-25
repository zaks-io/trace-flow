'use client';

import { useMemo } from 'react';
import { formatRequestCost } from '@/components/requests/requestCost';
import { BarCard, type Segment, formatCompact } from '@/components/shared/BarCard';
import { buildTokenSegments } from '@/components/shared/tokenTypes';
import { MetricNotes } from './MetricNotes';
import { summarizeTrace, type SummarySpan } from './traceSummary';
import { buildUsageSegments } from './usageSegments';

interface TokenSummaryCardsProps {
  spans: SummarySpan[];
}

function formatDuration(nanoseconds: number): string {
  const ms = nanoseconds / 1_000_000;
  if (ms < 1000) return `${ms.toFixed(0)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function formatTokensPerSecond(tokensPerSec: number): string {
  if (tokensPerSec >= 1000) return `${(tokensPerSec / 1000).toFixed(1)}k/s`;
  return `${tokensPerSec.toFixed(1)}/s`;
}

function buildDurationSegments(ttftMs: number | null, totalDurationNs: number): Segment[] {
  if (ttftMs === null || totalDurationNs <= 0) return [];
  const ttftNs = ttftMs * 1_000_000;
  const genNs = Math.max(0, totalDurationNs - ttftNs);
  return [
    { key: 'ttft', label: 'TTFT', value: ttftNs, color: 'var(--color-chart-2)' },
    { key: 'generation', label: 'Generation', value: genNs, color: 'var(--color-chart-1)' },
  ];
}

const TPS_NORMAL_COLOR = 'var(--color-muted-foreground)';

// Speed bands judge each span against the trace, so they wear status tokens, not series slots.
function tpsColor(t: number, avg: number, stddev: number): string {
  if (stddev === 0) return TPS_NORMAL_COLOR;
  if (t < avg - stddev) return 'var(--color-status-serious)';
  if (t > avg + stddev) return 'var(--color-status-good)';
  return TPS_NORMAL_COLOR;
}

function buildThroughputSegments(tpsSpans: { tps: number; outputTokens: number }[]): {
  segments: Segment[];
  total: number;
  min: number;
  avg: number;
  max: number;
  stddev: number;
} | null {
  if (tpsSpans.length === 0) return null;
  const tpsValues = tpsSpans.map((s) => s.tps);
  const min = Math.min(...tpsValues);
  const max = Math.max(...tpsValues);
  const totalTokens = tpsSpans.reduce((a, b) => a + b.outputTokens, 0);
  const totalTime = tpsSpans.reduce((a, s) => (s.tps > 0 ? a + s.outputTokens / s.tps : a), 0);
  // A zero rate has no recoverable duration for a weighted average.
  if (min !== max && (min === 0 || totalTime === 0)) return null;
  const avg = min === max ? min : totalTokens / totalTime;
  const stddev = Math.sqrt(
    tpsValues.reduce((sum, v) => sum + (v - avg) ** 2, 0) / tpsValues.length,
  );

  // Sort slow→fast, sized by output tokens so width = impact
  const sorted = [...tpsSpans].sort((a, b) => a.tps - b.tps);
  const total = sorted.reduce((a, b) => a + b.outputTokens, 0);
  const segments: Segment[] = sorted.map((s, i) => ({
    key: `tps-${i}`,
    label: `${formatTokensPerSecond(s.tps)} · ${formatCompact(s.outputTokens)} tokens`,
    value: s.outputTokens,
    color: tpsColor(s.tps, avg, stddev),
  }));

  return { segments, total, min, avg, max, stddev };
}

export function TokenSummaryCards({ spans }: TokenSummaryCardsProps) {
  const summary = useMemo(() => summarizeTrace(spans), [spans]);
  const { totalTokens, totalCost } = summary;
  const tokenSegments = useMemo(() => buildUsageSegments(summary.tokens), [summary.tokens]);
  const costSegments = useMemo(() => buildTokenSegments(summary.cost), [summary.cost]);
  const durationSegments = useMemo(
    () => buildDurationSegments(summary.ttftMs, summary.totalDuration),
    [summary.ttftMs, summary.totalDuration],
  );
  const throughput = useMemo(() => buildThroughputSegments(summary.tpsSpans), [summary.tpsSpans]);

  const showCost = totalCost !== null || summary.requestCount > 0;
  const gridCols = showCost ? 'sm:grid-cols-2 lg:grid-cols-4' : 'sm:grid-cols-3';

  return (
    <div className="space-y-3">
      <div className={`grid min-w-0 gap-3 ${gridCols}`}>
        <BarCard
          label="Tokens"
          value={totalTokens === null ? '-' : formatCompact(totalTokens)}
          segments={tokenSegments}
          total={totalTokens ?? 0}
          accent="from-chart-3/20 to-chart-3/5"
          formatter={formatCompact}
        />
        {showCost && (
          <BarCard
            label="Cost"
            value={totalCost === null ? '-' : formatRequestCost(totalCost)}
            segments={costSegments}
            total={totalCost ?? 0}
            accent="from-chart-7/20 to-chart-7/5"
            formatter={formatRequestCost}
          />
        )}
        <BarCard
          label="Duration"
          value={summary.totalDuration > 0 ? formatDuration(summary.totalDuration) : '-'}
          segments={durationSegments}
          total={summary.totalDuration}
          accent="from-chart-2/20 to-chart-2/5"
          inlineLabels={
            summary.ttftMs === 0
              ? [
                  { label: 'TTFT', value: '0ms', color: 'var(--color-chart-2)' },
                  {
                    label: 'Generation',
                    value: formatDuration(summary.totalDuration),
                    color: 'var(--color-chart-1)',
                  },
                ]
              : undefined
          }
          formatter={formatDuration}
        />
        <BarCard
          label="Throughput"
          value={throughput ? formatTokensPerSecond(throughput.avg) : '-'}
          segments={throughput?.segments ?? []}
          total={throughput?.total ?? 0}
          accent="from-chart-4/20 to-chart-4/5"
          formatter={formatTokensPerSecond}
          showPercent={false}
          inlineLabels={
            throughput
              ? [
                  {
                    label: 'Min',
                    value: formatTokensPerSecond(throughput.min),
                    color: tpsColor(throughput.min, throughput.avg, throughput.stddev),
                  },
                  {
                    label: 'Avg',
                    value: formatTokensPerSecond(throughput.avg),
                    color: TPS_NORMAL_COLOR,
                  },
                  {
                    label: 'Max',
                    value: formatTokensPerSecond(throughput.max),
                    color: tpsColor(throughput.max, throughput.avg, throughput.stddev),
                  },
                  {
                    label: 'σ',
                    value: formatTokensPerSecond(throughput.stddev),
                    color: 'var(--color-muted-foreground)',
                  },
                ]
              : undefined
          }
        />
      </div>
      <MetricNotes notes={summary.notes} />
      {summary.models.length > 0 && (
        <div className="flex items-baseline gap-2 rounded-xl bg-linear-to-br from-chart-5/20 to-chart-5/5 px-5 py-3">
          <span className="shrink-0 text-xs font-medium tracking-wide text-muted-foreground">
            Models
          </span>
          <span className="min-w-0 wrap-anywhere font-mono text-xs text-foreground">
            {summary.models.join(' · ')}
          </span>
        </div>
      )}
    </div>
  );
}
