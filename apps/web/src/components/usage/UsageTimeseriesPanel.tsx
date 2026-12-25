'use client';

import { useState, type ComponentType } from 'react';
import { Activity, DollarSign, Hash, Timer } from 'lucide-react';
import { AnalyticsSkeleton } from '@/components/shared/AnalyticsSkeleton';
import type { BucketGranularity } from '@/lib/format';
import { CostTimeseriesChart } from './CostTimeseriesChart';
import { timeseriesCaption, TIMESERIES_METRICS } from './timeseriesMetrics';
import type { TimeseriesMetric, TimeseriesRow } from './types';

const METRICS = ['cost', 'tokens', 'requests', 'duration'] as const;

const METRIC_ICONS: Record<TimeseriesMetric, ComponentType<{ className?: string }>> = {
  cost: DollarSign,
  tokens: Hash,
  requests: Activity,
  duration: Timer,
};

export function UsageTimeseriesPanel({
  data,
  granularity,
  loading,
  failed,
}: {
  data: TimeseriesRow[];
  granularity: BucketGranularity;
  loading: boolean;
  failed: boolean;
}) {
  const [metric, setMetric] = useState<TimeseriesMetric>('cost');
  const { title, config } = TIMESERIES_METRICS[metric];
  const MetricIcon = METRIC_ICONS[metric];

  return (
    <div className="rounded-xl bg-card/40 p-4 sm:p-6">
      <div className="@container mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <MetricIcon className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-base font-medium text-foreground">{title}</h2>
        </div>
        <div className="grid w-full max-w-80 grid-cols-2 rounded-lg border border-border bg-background @min-[17rem]:grid-cols-4">
          {METRICS.map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={metric === m}
              onClick={() => setMetric(m)}
              className={`rounded-md px-1 py-1 text-xs font-medium capitalize transition-colors focus-visible:relative focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                metric === m
                  ? 'bg-primary/10 text-primary'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {m}
            </button>
          ))}
        </div>
      </div>
      <p className="mb-3 text-xs text-muted-foreground">{timeseriesCaption(metric, granularity)}</p>
      {metric !== 'cost' && (
        <div className="mb-3 flex flex-wrap gap-3 text-xs">
          {Object.entries(config).map(([key, cfg]) => (
            <span key={key} className="flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full" style={{ backgroundColor: cfg.color }} />
              <span className="text-muted-foreground">{cfg.label}</span>
            </span>
          ))}
        </div>
      )}
      {loading ? (
        <AnalyticsSkeleton label="usage over time" variant="chart" className="h-64" />
      ) : failed ? (
        <p role="status" className="text-sm text-muted-foreground">
          Could not load usage over time. Refresh to try again.
        </p>
      ) : (
        <CostTimeseriesChart data={data} metric={metric} granularity={granularity} />
      )}
    </div>
  );
}
