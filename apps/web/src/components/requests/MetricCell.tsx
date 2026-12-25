import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { UnavailableMetric } from './UnavailableMetric';
import type { StoredMetric } from './requestUsage';

interface MetricCellProps {
  label: string;
  metric: StoredMetric;
  format: (value: number) => string;
  className?: string;
  /** Short word after the value for a figure that leaves something out. */
  qualifier?: string | null;
}

export function MetricCell({ label, metric, format, className, qualifier }: MetricCellProps) {
  if (metric.value === null) return <UnavailableMetric label={label} note={metric.note} />;
  const value = <span className={className}>{format(metric.value)}</span>;
  if (!metric.note) return value;
  return (
    <Tooltip>
      <TooltipTrigger
        type="button"
        className="rounded-sm focus-visible:ring-2 focus-visible:ring-ring"
      >
        {value} {qualifier && <span className="text-xs text-muted-foreground">{qualifier}</span>}
      </TooltipTrigger>
      <TooltipContent side="top">
        <span className="text-xs">{metric.note}</span>
      </TooltipContent>
    </Tooltip>
  );
}
