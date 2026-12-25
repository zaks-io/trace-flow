import type { Segment } from '@/components/shared/BarCard';
import { buildTokenSegments } from '@/components/shared/tokenTypes';
import type { TokenBuckets } from '@/components/requests/requestUsage';

/** Token-type segments plus the tokens recorded without a type, so the bar adds up to the total. */
export function buildUsageSegments({ unclassified, ...typed }: TokenBuckets): Segment[] {
  const segments = buildTokenSegments(typed);
  if (unclassified === 0) return segments;
  return [
    ...segments,
    {
      key: 'unclassified',
      label: 'Unclassified',
      value: unclassified,
      color: 'var(--color-muted-foreground)',
    },
  ];
}
