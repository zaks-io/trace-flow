import { buildDailyUsage } from './dailyUsage';
import type { AgentSummaryRow, AgentTimeseriesRow } from './types';

export interface BurnRateStats {
  calendarDays: number;
  activeDays: number;
  quietDays: number;
  weekdayActiveDays: number;
  costPerCalendarDay: number;
  costPerActiveDay: number;
  costPerWeekdayActiveDay: number;
  tokensPerActiveDay: number;
  messagesPerActiveDay: number;
  sessionsPerActiveDay: number;
  priorCostPerCalendarDay: number;
  priorCostPerActiveDay: number;
  priorTokensPerActiveDay: number;
  costPerActiveDayDeltaPct: number | null;
  tokenPerActiveDayDeltaPct: number | null;
}

function isWeekdayKey(key: string): boolean {
  const weekday = new Date(`${key}T12:00:00Z`).getUTCDay();
  return weekday >= 1 && weekday <= 5;
}

function isActive(row: AgentTimeseriesRow): boolean {
  return row.cost_usd > 0 || row.total_tokens > 0 || row.message_count > 0 || row.session_count > 0;
}

// Subtract date labels on a uniform calendar, independent of the local day's duration.
function calendarDaysInWindow(startMs: number, endMs: number, timezone: string): number {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return (
    1 +
    (Date.parse(formatter.format(endMs - 1)) - Date.parse(formatter.format(startMs))) / 86_400_000
  );
}

function rate(total: number, days: number): number {
  return days > 0 ? total / days : 0;
}

function deltaPct(current: number, prior: number): number | null {
  if (prior <= 0) return current > 0 ? null : 0;
  return (current - prior) / prior;
}

export function hasUsableBurnRateBuckets(rows: AgentTimeseriesRow[]): boolean {
  return rows.some(isActive);
}

export function buildBurnRateStats({
  summary,
  currentRows,
  priorRows,
  filterParams,
  timezone = 'UTC',
}: {
  summary: AgentSummaryRow;
  currentRows: AgentTimeseriesRow[];
  priorRows: AgentTimeseriesRow[];
  filterParams: Record<string, string | number>;
  timezone?: string;
}): BurnRateStats {
  const start = Number(filterParams.start_time_ms ?? 0);
  const end = Number(filterParams.end_time_ms ?? start);
  const calendarDays = calendarDaysInWindow(start, end, timezone);

  const activeCurrentDays = buildDailyUsage(currentRows.filter(isActive), timezone);
  const priorDays = buildDailyUsage(priorRows.filter(isActive), timezone);
  const weekdayActiveCurrentDays = activeCurrentDays.filter((day) => isWeekdayKey(day.label));
  const activeDays = activeCurrentDays.length;
  const priorActiveDays = priorDays.length;
  const priorCost = priorDays.reduce((sum, day) => sum + day.cost, 0);
  const weekdayActiveDays = weekdayActiveCurrentDays.length;
  const weekdayCostUsd = weekdayActiveCurrentDays.reduce((total, day) => total + day.cost, 0);

  const costPerCalendarDay = rate(summary.estimated_cost_usd, calendarDays);
  const costPerActiveDay = rate(summary.estimated_cost_usd, activeDays);
  const priorCostPerCalendarDay = rate(priorCost, calendarDays);
  const priorCostPerActiveDay = rate(priorCost, priorActiveDays);
  const tokensPerActiveDay = rate(summary.total_tokens, activeDays);
  const priorTokensPerActiveDay = rate(
    priorDays.reduce((sum, day) => sum + day.tokens, 0),
    priorActiveDays,
  );

  return {
    calendarDays,
    activeDays,
    quietDays: Math.max(0, Math.round(calendarDays) - activeDays),
    weekdayActiveDays,
    costPerCalendarDay,
    costPerActiveDay,
    costPerWeekdayActiveDay: rate(weekdayCostUsd, weekdayActiveDays),
    tokensPerActiveDay,
    messagesPerActiveDay: rate(summary.message_count, activeDays),
    sessionsPerActiveDay: rate(summary.session_count, activeDays),
    priorCostPerCalendarDay,
    priorCostPerActiveDay,
    priorTokensPerActiveDay,
    costPerActiveDayDeltaPct: deltaPct(costPerActiveDay, priorCostPerActiveDay),
    tokenPerActiveDayDeltaPct: deltaPct(tokensPerActiveDay, priorTokensPerActiveDay),
  };
}
