import type { ChartConfig } from '@/components/ui/chart';
import { TOKEN_TYPE_SERIES, tokenTypeDash } from '@/components/shared/tokenTypes';
import { formatCurrency, formatDuration, formatNumber, type BucketGranularity } from '@/lib/format';
import {
  COST_SERIES,
  costChartConfig,
  durationChartConfig,
  requestsChartConfig,
  tokensChartConfig,
  type TimeseriesMetric,
  type TimeseriesRow,
} from './types';
import { isUsageUnavailable, missingUsageNote } from './upstreamAccountUsage';

type SeriesKey =
  | (typeof COST_SERIES)[number]['dataKey']
  | 'total_tokens'
  | 'request_count'
  | 'avg_duration_ms'
  | 'p95_duration_ms';

interface TimeseriesSeries {
  dataKey: SeriesKey;
  label: string;
  fillOpacity: number;
  stackId?: string;
  dash?: string;
}

interface TimeseriesMetricDisplay {
  title: string;
  unit: string;
  config: ChartConfig;
  series: readonly TimeseriesSeries[];
  /** Short form for the axis, where neighboring ticks give the scale. */
  formatAxis: (value: number) => string;
  /** Unabbreviated value with its unit, for reading one point. */
  formatValue: (value: number) => string;
}

// Costs are stored as whole microdollars, so six decimals show every nonzero cost.
const exactUsd = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
});

// Axis ticks can subdivide a single microdollar.
const smallUsdTick = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 8,
});

function formatDurationTick(ms: number): string {
  if (ms >= 10) return formatDuration(ms);
  if (ms > 0 && ms < 1) return `${Number((ms * 1000).toPrecision(3))}μs`;
  return `${ms}ms`;
}

function formatCount(value: number, noun: string): string {
  return `${value.toLocaleString()} ${noun}${value === 1 ? '' : 's'}`;
}

export const TIMESERIES_METRICS: Record<TimeseriesMetric, TimeseriesMetricDisplay> = {
  cost: {
    title: 'Cost Over Time',
    unit: 'US dollars',
    config: costChartConfig,
    series: COST_SERIES.map(({ dataKey, type }) => ({
      dataKey,
      label: TOKEN_TYPE_SERIES[type].label,
      fillOpacity: 0.6,
      stackId: 'cost',
      dash: tokenTypeDash(type),
    })),
    formatAxis: (value) => (value < 0.01 ? smallUsdTick.format(value) : formatCurrency(value)),
    formatValue: (value) => exactUsd.format(value),
  },
  tokens: {
    title: 'Tokens Over Time',
    unit: 'Tokens',
    config: tokensChartConfig,
    series: [
      { dataKey: 'total_tokens', label: tokensChartConfig.total_tokens.label, fillOpacity: 0.3 },
    ],
    formatAxis: formatNumber,
    formatValue: (value) => formatCount(value, 'token'),
  },
  requests: {
    title: 'Requests Over Time',
    unit: 'Requests',
    config: requestsChartConfig,
    series: [
      {
        dataKey: 'request_count',
        label: requestsChartConfig.request_count.label,
        fillOpacity: 0.3,
      },
    ],
    formatAxis: formatNumber,
    formatValue: (value) => formatCount(value, 'request'),
  },
  duration: {
    title: 'Duration Over Time',
    unit: 'Milliseconds per request',
    config: durationChartConfig,
    series: [
      {
        dataKey: 'avg_duration_ms',
        label: durationChartConfig.avg_duration_ms.label,
        fillOpacity: 0.3,
      },
      {
        dataKey: 'p95_duration_ms',
        label: durationChartConfig.p95_duration_ms.label,
        fillOpacity: 0.15,
      },
    ],
    formatAxis: formatDurationTick,
    formatValue: (ms) => `${ms.toLocaleString(undefined, { maximumSignificantDigits: 17 })}ms`,
  },
};

/** Names the unit and bucket, and says why a period can be absent from the axis. */
export function timeseriesCaption(
  metric: TimeseriesMetric,
  granularity: BucketGranularity,
): string {
  const zone = granularity === 'hour' ? 'in your local time' : 'in UTC';
  const plural = { hour: 'Hours', day: 'Days', month: 'Months' }[granularity];
  return `${TIMESERIES_METRICS[metric].unit} by ${granularity}, ${zone}. ${plural} without requests are not plotted.`;
}

export type TimeseriesPoint = Record<SeriesKey, number | null> & {
  bucket_start: string;
  usageNote: string | null;
};

/**
 * Tokens nobody reported are unknown, not zero. Cost is unknown with them unless the provider
 * billed a cost directly.
 */
export function timeseriesPoints(
  rows: readonly TimeseriesRow[],
  metric: TimeseriesMetric,
): TimeseriesPoint[] {
  const usesTokens = metric === 'tokens' || metric === 'cost';
  return rows.map((row) => {
    const tokensUnknown = isUsageUnavailable(row);
    const costUnknown = tokensUnknown && row.total_cost_usd === 0;
    const cost = (value: number) => (costUnknown ? null : value);
    return {
      bucket_start: row.bucket_start,
      usageNote: usesTokens ? missingUsageNote(row) : null,
      input_cost_usd: cost(row.input_cost_usd),
      cache_read_cost_usd: cost(row.cache_read_cost_usd),
      cache_creation_cost_usd: cost(row.cache_creation_cost_usd),
      output_cost_usd: cost(row.output_cost_usd),
      reasoning_cost_usd: cost(row.reasoning_cost_usd),
      total_tokens: tokensUnknown ? null : row.total_tokens,
      request_count: row.request_count,
      avg_duration_ms: row.avg_duration_ms,
      p95_duration_ms: row.p95_duration_ms,
    };
  });
}

/** A value between two unknown neighbors has no line segment, so it needs its own mark. */
export function isIsolatedPoint(
  points: readonly TimeseriesPoint[],
  index: number,
  dataKey: SeriesKey,
): boolean {
  const known = (point: TimeseriesPoint | undefined) => point != null && point[dataKey] !== null;
  return known(points[index]) && !known(points[index - 1]) && !known(points[index + 1]);
}
