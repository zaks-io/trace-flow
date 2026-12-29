import type { UsageSeries } from './pivot';

export function usageFill({ color, hatched }: UsageSeries) {
  return {
    backgroundColor: color,
    backgroundImage: hatched
      ? 'repeating-linear-gradient(135deg, var(--color-background) 0 1px, transparent 1px 4px)'
      : undefined,
  };
}
