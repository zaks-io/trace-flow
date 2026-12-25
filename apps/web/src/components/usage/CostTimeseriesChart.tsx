'use client';

import { useMemo, useState } from 'react';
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
  // Recharts 2 rounds keyboard positions to pixels, skipping buckets on dense plots.
  const [interaction, setInteraction] = useState<number | 'hover' | 'click' | 'idle'>('hover');
  const points = useMemo(() => timeseriesPoints(data, metric), [data, metric]);
  const keyboardIndex =
    typeof interaction === 'number' ? Math.min(interaction, points.length - 1) : undefined;

  if (data.length === 0) {
    return <p className="text-sm text-muted-foreground">No usage data available</p>;
  }

  const { title, config, series, formatAxis, formatValue } = TIMESERIES_METRICS[metric];

  if (points.every((point) => series.every(({ dataKey }) => point[dataKey] === null))) {
    return <p className="text-sm text-muted-foreground">No request in this range reported usage</p>;
  }

  return (
    <ChartContainer
      config={config}
      role="application"
      tabIndex={0}
      aria-label={`${title}. Use the left and right arrow keys to read each point.`}
      onFocus={(event) => {
        if (event.currentTarget.matches(':focus-visible')) setInteraction(0);
      }}
      onBlur={() => setInteraction('idle')}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        const next = (keyboardIndex ?? 0) + (event.key === 'ArrowLeft' ? -1 : 1);
        setInteraction(Math.max(0, Math.min(next, points.length - 1)));
      }}
      onPointerDownCapture={(event) =>
        setInteraction(event.pointerType === 'touch' ? 'click' : 'hover')
      }
      onPointerMove={(event) => {
        if (event.pointerType === 'mouse') setInteraction('hover');
      }}
      className="@container !aspect-auto h-[300px] w-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring @max-[17rem]:[&_.recharts-tooltip-wrapper]:-left-12!"
    >
      <AreaChart key={metric} data={points}>
        <CartesianGrid strokeDasharray="3 3" />
        <XAxis
          dataKey="bucket_start"
          tickFormatter={(value: string) => formatBucketTick(value, granularity)}
          tick={{ fontSize: 11 }}
          interval="preserveStartEnd"
          minTickGap={24}
        />
        <YAxis
          tickFormatter={formatAxis}
          tick={{ fontSize: 11 }}
          width={metric === 'cost' ? 80 : 60}
          allowDecimals={metric === 'cost' || metric === 'duration'}
        />
        <ChartTooltip
          defaultIndex={keyboardIndex}
          trigger={interaction === 'click' ? 'click' : 'hover'}
          active={interaction === 'idle' ? false : undefined}
          filterNull={false}
          content={({ active, payload, label }) => (
            <div role="status">
              <ChartTooltipContent
                className="[&_.flex-1]:gap-3"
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
