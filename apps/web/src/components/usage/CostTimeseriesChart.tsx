'use client';

import { AreaChart, Area, XAxis, YAxis, CartesianGrid, Dot, Legend } from 'recharts';
import { formatBucketTick, formatBucketTooltip, type BucketGranularity } from '@/lib/format';
import { ChartContainer, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart';
import { isIsolatedPoint, timeseriesPoints, TIMESERIES_METRICS } from './timeseriesMetrics';
import type { TimeseriesPoint } from './timeseriesMetrics';
import type { TimeseriesRow, TimeseriesMetric } from './types';

export function CostTimeseriesChart({
  data,
  metric,
  granularity,
}: {
  data: TimeseriesRow[];
  metric: TimeseriesMetric;
  granularity: BucketGranularity;
}) {
  if (data.length === 0) {
    return <p className="text-sm text-muted-foreground">No usage data available</p>;
  }

  const { title, config, series, formatAxis, formatValue } = TIMESERIES_METRICS[metric];
  const points = timeseriesPoints(data, metric);

  if (points.every((point) => series.every(({ dataKey }) => point[dataKey] === null))) {
    return <p className="text-sm text-muted-foreground">No request in this range reported usage</p>;
  }

  return (
    <ChartContainer
      config={config}
      className="!aspect-auto h-[300px] w-full has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring"
    >
      <AreaChart
        accessibilityLayer
        aria-label={`${title}. Use the left and right arrow keys to read each point.`}
        data={points}
      >
        <CartesianGrid strokeDasharray="3 3" />
        <XAxis
          dataKey="bucket_start"
          tickFormatter={(value: string) => formatBucketTick(value, granularity)}
          tick={{ fontSize: 11 }}
          minTickGap={50}
        />
        <YAxis tickFormatter={formatAxis} tick={{ fontSize: 11 }} width={60} />
        <ChartTooltip
          filterNull={false}
          content={({ active, payload, label }) => (
            <div role="status">
              <ChartTooltipContent
                active={active}
                payload={payload}
                label={label}
                labelFormatter={(bucketStart, [item]) => {
                  const point = item.payload as TimeseriesPoint;
                  return (
                    <>
                      {formatBucketTooltip(String(bucketStart), granularity)}
                      {point.usageNote && (
                        <div className="text-[11px] font-normal text-amber-400">
                          {point.usageNote}
                        </div>
                      )}
                    </>
                  );
                }}
                valueFormatter={formatValue}
                emptyValueLabel="Not reported"
              />
            </div>
          )}
        />
        {series.length > 2 && (
          <Legend
            wrapperStyle={{ fontSize: 11, paddingTop: 8 }}
            iconType="plainline"
            iconSize={14}
          />
        )}
        {series.map(({ dataKey, label, fillOpacity, stackId, dash }) => (
          <Area
            key={dataKey}
            type="monotone"
            dataKey={dataKey}
            name={label}
            stackId={stackId}
            fill={`var(--color-${dataKey})`}
            stroke={`var(--color-${dataKey})`}
            strokeDasharray={dash}
            fillOpacity={fillOpacity}
            dot={({
              key,
              index,
              cx,
              cy,
            }: {
              key: string;
              index: number;
              cx: number;
              cy: number;
            }) =>
              isIsolatedPoint(points, index, dataKey) ? (
                <Dot key={key} cx={cx} cy={cy} r={3} fill={`var(--color-${dataKey})`} />
              ) : (
                <g key={key} />
              )
            }
          />
        ))}
      </AreaChart>
    </ChartContainer>
  );
}
