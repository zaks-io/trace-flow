'use client';

import { useId } from 'react';
import { ProviderIcon } from '../shared/ProviderIcon';
import { PROVIDER_NAMES, type ProviderId } from '../shared/modelMaker';
import { usageFill } from './usageFill';
import { Bar, CartesianGrid, ComposedChart, Line, ReferenceLine, XAxis, YAxis } from 'recharts';
import { ChartContainer, ChartTooltip } from '@/components/ui/chart';
import { localDay } from './filters';
import type { UsageChartData, UsagePoint, UsageSeries } from './pivot';

const dateLabel = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });
const dayLabel = new Intl.DateTimeFormat('en-US', {
  weekday: 'short',
  month: 'short',
  day: 'numeric',
});
const ink = 'var(--color-foreground)';

function weekdayMarker({ cx, cy, index }: { cx?: number; cy?: number; index?: number }) {
  if (cx == null || cy == null) return <g key={index} />;
  return (
    <path
      key={index}
      d={`M ${cx - 9} ${cy} h 18`}
      stroke={ink}
      strokeWidth={3}
      strokeLinecap="round"
    />
  );
}

export function AgentUsageChart({
  chart,
  format,
  formatDetail,
  onGroupClick,
  drillDown,
}: {
  chart: UsageChartData;
  format: (value: number) => string;
  formatDetail: (value: number) => string;
  onGroupClick: (value: string) => void;
  drillDown?: boolean;
}) {
  const { points, series, weekly, markers, referenceLabel } = chart;
  const patternId = useId();
  const models = chart.groupBy === 'model';
  const grouped = new Map<ProviderId | null, UsageSeries[]>();
  for (const item of series) {
    const maker = models ? item.maker : null;
    const group = grouped.get(maker);
    if (group) group.push(item);
    else grouped.set(maker, [item]);
  }
  const groups = [...grouped];
  const references = points.filter((point) => point.reference != null);
  const hasReference = references.length > 0;
  const config = Object.fromEntries(series.map((s) => [s.id, { label: s.name, color: s.color }]));
  return (
    <>
      <ChartContainer
        config={config}
        className="!aspect-auto h-56 w-full has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring sm:h-64 xl:h-72"
      >
        <ComposedChart
          accessibilityLayer
          title={weekly ? 'Average daily usage by week' : 'Daily usage'}
          data={points}
          margin={{ top: 10, right: 8, bottom: 2, left: 0 }}
          barCategoryGap="18%"
        >
          <defs>
            {series
              .filter((s) => s.hatched)
              .map((s) => (
                <pattern
                  key={s.id}
                  id={patternId + s.id}
                  width="6"
                  height="6"
                  patternUnits="userSpaceOnUse"
                >
                  <rect width="6" height="6" fill={s.color} />
                  <path
                    d="M-1 1L1 -1M0 6L6 0M5 7L7 5"
                    stroke="var(--color-background)"
                    strokeWidth="1.5"
                  />
                </pattern>
              ))}
          </defs>
          <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--color-border)" />
          <XAxis
            dataKey="date"
            interval={markers ? 0 : 'preserveStartEnd'}
            tick={{ fontSize: markers ? 10 : 11 }}
            tickMargin={8}
            minTickGap={18}
            tickFormatter={(date: Date) =>
              markers
                ? date.toLocaleDateString('en-US', { weekday: 'short' })
                : dateLabel.format(date)
            }
          />
          <YAxis tickFormatter={format} tick={{ fontSize: 11 }} width={56} tickMargin={4} />
          <ChartTooltip
            cursor={{ fill: 'var(--color-muted)', opacity: 0.45 }}
            content={({ active, payload }) => {
              const point: UsagePoint | undefined = payload?.[0]?.payload;
              if (!active || !point) return null;
              return (
                <div
                  className="grid max-w-60 gap-1.5 rounded-lg border border-border bg-background px-3 py-2 text-xs shadow-xl"
                  role="status"
                >
                  <strong>
                    {weekly
                      ? `${dateLabel.format(point.date)} to ${dateLabel.format(point.end)} · ${point.count}d`
                      : dayLabel.format(point.date)}
                  </strong>
                  {groups.map(([maker, items]) => {
                    const visible = items.filter((s) => point.values[s.id] > 0);
                    if (!visible.length) return null;
                    const subtotal = visible.reduce((sum, s) => sum + point.values[s.id], 0);
                    return (
                      <div key={maker ?? 'ungrouped'} className="grid gap-1">
                        {maker && (
                          <strong className="flex items-center gap-1.5">
                            <ProviderIcon maker={maker} size="sm" />
                            {PROVIDER_NAMES[maker]}
                            <span className="ml-auto font-mono">{formatDetail(subtotal)}</span>
                          </strong>
                        )}
                        {visible.map((s) => (
                          <div
                            className={
                              maker ? 'flex items-center gap-1.5 pl-4' : 'flex items-center gap-1.5'
                            }
                            key={s.id}
                          >
                            <span className="size-2.5 shrink-0 rounded-sm" style={usageFill(s)} />
                            {!models && <ProviderIcon maker={s.maker} size="sm" />}
                            <span className="min-w-0 break-all">{s.name}</span>
                            <span className="ml-auto font-mono">
                              {formatDetail(point.values[s.id])}
                            </span>
                          </div>
                        ))}
                      </div>
                    );
                  })}
                  <div className="flex justify-between gap-3 border-t border-border pt-1 font-semibold">
                    {weekly ? 'Daily average' : 'Total'}
                    <span className="font-mono">{formatDetail(point.total)}</span>
                  </div>
                  {point.reference != null && (
                    <div className="flex justify-between gap-3 text-muted-foreground">
                      {markers
                        ? `Last week · ${dateLabel.format(localDay(point.date, -7))}`
                        : referenceLabel}
                      <span className="font-mono">{formatDetail(point.reference)}</span>
                    </div>
                  )}
                </div>
              );
            }}
          />
          {series.map((s) => (
            <Bar
              key={s.id}
              dataKey={`values.${s.id}`}
              stackId="usage"
              name={s.name}
              fill={s.hatched ? `url(#${patternId + s.id})` : s.color}
              stroke="var(--color-background)"
              strokeWidth={1}
              maxBarSize={76}
              isAnimationActive={false}
              cursor={s.value ? 'pointer' : undefined}
              onClick={() => {
                if (s.value) onGroupClick(s.value);
              }}
            />
          ))}
          {weekly && points[0].reference != null && (
            <ReferenceLine
              y={points[0].reference}
              stroke={ink}
              strokeDasharray="5 4"
              strokeWidth={2}
              ifOverflow="extendDomain"
              isFront
            />
          )}
          {hasReference && !weekly && (
            <Line
              dataKey="reference"
              stroke={markers ? 'none' : ink}
              strokeWidth={2}
              dot={markers ? weekdayMarker : references.length === 1}
              activeDot={false}
              isAnimationActive={false}
            />
          )}
        </ComposedChart>
      </ChartContainer>
      <div
        className={`mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs ${models ? 'justify-start' : 'justify-center'}`}
      >
        {groups.map(([maker, items]) => (
          <div
            key={maker ?? 'ungrouped'}
            className={maker ? 'flex w-full items-start gap-x-3' : 'contents'}
          >
            {maker && (
              <span className="flex shrink-0 items-center gap-1.5 py-1 font-medium">
                <ProviderIcon maker={maker} size="sm" />
                {PROVIDER_NAMES[maker]}
              </span>
            )}
            <div
              className={
                maker ? 'flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-0.5' : 'contents'
              }
            >
              {items.map((s) => (
                <button
                  type="button"
                  key={s.id}
                  disabled={!s.value}
                  aria-label={
                    s.value
                      ? drillDown
                        ? `Explore ${s.name} in Agents`
                        : `Toggle filter for ${s.name}`
                      : undefined
                  }
                  onClick={() => {
                    if (s.value) onGroupClick(s.value);
                  }}
                  className="flex min-w-0 items-center gap-1.5 rounded-sm py-1 text-muted-foreground enabled:hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="size-2.5 shrink-0 rounded-sm" style={usageFill(s)} />
                  {!models && <ProviderIcon maker={s.maker} size="sm" />}
                  <span className="truncate">{s.name}</span>
                </button>
              ))}
            </div>
          </div>
        ))}
        {hasReference && (
          <span className="flex items-center gap-1.5 text-muted-foreground">
            <span className={`w-5 border-t-2 border-foreground ${weekly ? 'border-dashed' : ''}`} />
            {referenceLabel}
          </span>
        )}
      </div>
    </>
  );
}
