'use client';

import { ProviderIcon } from '@/components/shared/ProviderIcon';
import { explicitProviderId, providerColor } from '@/components/shared/modelMaker';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid } from 'recharts';
import { formatCurrency } from '@/lib/format';
import { ChartContainer, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart';
import { providerChartConfig } from './types';
import type { ProviderRow } from './types';

export function ProviderBreakdownChart({ data }: { data: ProviderRow[] }) {
  if (!data || data.length === 0) {
    return <p className="text-sm text-muted-foreground">No provider data available</p>;
  }

  const barData = data.map((row) => ({
    ...row,
    fill: providerColor(explicitProviderId(row.provider)),
  }));

  return (
    <ChartContainer
      config={providerChartConfig}
      className="!aspect-auto w-full"
      style={{ height: Math.max(data.length * 40, 120) }}
    >
      <BarChart data={barData} layout="vertical">
        <CartesianGrid strokeDasharray="3 3" horizontal={false} />
        <XAxis
          type="number"
          tickFormatter={(v: number) => formatCurrency(v)}
          tick={{ fontSize: 11 }}
        />
        <YAxis
          type="category"
          dataKey="provider"
          width={115}
          interval={0}
          tick={({ x, y, payload }) => (
            <g transform={`translate(${x - 104},${y})`} className="text-muted-foreground">
              <g transform="translate(0,-7)">
                <ProviderIcon maker={explicitProviderId(payload.value)} />
              </g>
              <text x={20} dy="0.35em" fontSize={12} fill="currentColor">
                {payload.value}
              </text>
            </g>
          )}
        />
        <ChartTooltip content={<ChartTooltipContent valueFormatter={(v) => formatCurrency(v)} />} />
        <Bar dataKey="total_cost_usd" radius={[0, 4, 4, 0]} />
      </BarChart>
    </ChartContainer>
  );
}
