import type { TimeRange } from '@/components/usage/types';
import { snapToMinute } from '@/lib/tinybird';

/** Toggle a value in a multi-select list: add when absent, remove when present. */
export function toggleInList<T>(list: readonly T[], value: T): T[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}

export function localDay(date: Date, offset = 0) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset);
}

const RANGE_DAYS = { '7d': 7, '30d': 30, '90d': 90 };

export type AgentWindow = ReturnType<typeof agentWindow>;

/** Compare completed local dates. The overview and This Month also expose today's usage separately. */
export function agentWindow(
  range: TimeRange,
  visibilityDays: number,
  now = new Date(),
  overview = false,
) {
  const year = now.getFullYear();
  const month = now.getMonth();
  const lastMonth = range === 'last-month';
  const requestedDays = lastMonth
    ? new Date(year, month, 0).getDate()
    : range === 'this-month'
      ? now.getDate() - 1
      : RANGE_DAYS[range];
  const requestedStart = lastMonth ? new Date(year, month - 1, 1) : localDay(now, -requestedDays);
  const cutoff = now.getTime() - visibilityDays * 86_400_000;
  // The retention boundary cuts through a day. Only compare fully visible dates.
  let skipped = 0;
  while (skipped < requestedDays && localDay(requestedStart, skipped).getTime() < cutoff) skipped++;
  const days = requestedDays - skipped;
  const start = days ? localDay(requestedStart, skipped) : requestedStart;
  const end = lastMonth ? new Date(year, month, 1).getTime() : localDay(now).getTime();
  const priorStart = localDay(start, -days).getTime();
  // Early in a month the previous equal period can be shorter than the rolling lookback.
  const historyStart = localDay(start, -Math.max(6, days)).getTime();
  return {
    unavailable: requestedDays > 0 && days === 0,
    liveEnd:
      !lastMonth && (overview || range === 'this-month')
        ? Math.max(end + 1, snapToMinute(now.getTime()))
        : null,
    through: new Date(end - 1).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
    limited: skipped > 0,
    range,
    days,
    start: start.getTime(),
    end,
    priorStart,
    historyStart,
    cutoff,
    visibilityDays,
    currentLabel: skipped
      ? `${days}d shown`
      : lastMonth
        ? start.toLocaleString('en-US', { month: 'short' })
        : `Last ${days}d`,
    priorLabel: `Prior ${days}d`,
  };
}
