import { formatCurrency } from '@/lib/format';
import type { BurnRateStats } from './burnRate';

export function CostProjection({
  stats,
  days,
  through,
}: {
  stats: BurnRateStats;
  days: number;
  through: string;
}) {
  return (
    <details className="mt-3 border-t border-border/60 pt-3 text-xs text-muted-foreground">
      <summary className="w-fit cursor-pointer font-medium text-foreground focus-visible:ring-2 focus-visible:ring-ring">
        Cost projection for the next {days} {days === 1 ? 'day' : 'days'}
      </summary>
      <p className="mt-2 leading-relaxed">
        Based on completed days through {through}, estimated cost would be{' '}
        <strong>{formatCurrency(stats.costPerCalendarDay * days)}</strong>. If every day matched an
        active day, it would be <strong>{formatCurrency(stats.costPerActiveDay * days)}</strong>.
        Both estimates assume steady usage.
      </p>
    </details>
  );
}
