'use client';

import type { AnalystPageContextReference } from '@/components/analyst/pageContext';
import { formatCurrency, formatNumber } from '@/lib/format';
import { BentoCell } from './BentoCell';
import { DeltaBadge } from './DeltaBadge';
import type { BurnRateStats } from './burnRate';

export function DailyActiveUsage({
  stats,
  contextReference,
  comparable,
}: {
  stats: BurnRateStats | null;
  comparable: boolean;
  contextReference?: AnalystPageContextReference;
}) {
  return (
    <BentoCell
      title="Daily active usage"
      className="h-full"
      caveat="Idle days are excluded. Estimated cost is a lower bound."
      contextReference={contextReference}
    >
      <div className="flex flex-col">
        <div className="flex flex-wrap items-end gap-x-8 gap-y-3">
          <div>
            <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Tokens / active day
            </p>
            <p className="mt-1 font-mono text-2xl font-semibold tabular-nums text-foreground">
              {stats ? formatNumber(Math.round(stats.tokensPerActiveDay)) : '—'}
            </p>
            {stats && comparable && (
              <div className="mt-1">
                <DeltaBadge value={stats.tokenPerActiveDayDeltaPct} mode="ratio" invert />
              </div>
            )}
          </div>
          <div>
            <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              $ / active day
            </p>
            <p className="mt-1 font-mono text-2xl font-semibold tabular-nums text-foreground">
              {stats ? formatCurrency(stats.costPerActiveDay) : '—'}
            </p>
            {stats && comparable && (
              <div className="mt-1">
                <DeltaBadge value={stats.costPerActiveDayDeltaPct} mode="ratio" invert />
              </div>
            )}
          </div>
        </div>
      </div>
    </BentoCell>
  );
}
