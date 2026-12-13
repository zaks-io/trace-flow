import { parseTinybirdDate } from '@/lib/format';
import { localDay, type AgentWindow } from './filters';
import {
  AGENT_GROUP_COLORS,
  USAGE_GROUP_TOP_N,
  type AgentMetric,
  type AgentTimeseriesRow,
  type AgentUsageGroupBy,
} from './types';

interface UsageSeries {
  id: string;
  value: string | null;
  name: string;
  color: string;
  current: number;
  prior: number;
}

type Day = { date: Date; total: number; values: Record<string, number> };

export interface UsagePoint extends Day {
  end: Date;
  count: number;
  partial: boolean;
  reference: number | null;
}

export const SOURCE_LABELS = new Map([
  ['claude', 'Claude Code'],
  ['codex', 'Codex CLI'],
  ['muse', 'Muse Code'],
  ['cursor', 'Cursor'],
  ['antigravity', 'Antigravity'],
]);

// A source keeps its color even when its contribution moves to a different rank.
const SOURCE_COLORS = new Map([
  ['claude', AGENT_GROUP_COLORS[0]],
  ['codex', AGENT_GROUP_COLORS[1]],
  ['antigravity', AGENT_GROUP_COLORS[2]],
  ['muse', AGENT_GROUP_COLORS[3]],
  ['cursor', AGENT_GROUP_COLORS[4]],
]);

function usageLabel(value: string, group: AgentUsageGroupBy, labelFor: (repo: string) => string) {
  if (!value) return 'Unassigned';
  if (group === 'repo') return labelFor(value);
  return group === 'source' ? (SOURCE_LABELS.get(value) ?? value) : value;
}

type UsageRow = Pick<AgentTimeseriesRow, AgentMetric | 'bucket_start' | 'group_value'>;

export function pivotByGroup({
  current,
  history,
  period,
  groupBy,
  historyFailed,
  metric,
  labelFor,
}: {
  current: UsageRow[];
  history: UsageRow[];
  period: AgentWindow;
  groupBy: AgentUsageGroupBy;
  historyFailed: boolean;
  metric: AgentMetric;
  labelFor: (repo: string) => string;
}) {
  const comparable = !historyFailed && period.priorStart >= period.cutoff;
  const weekly = period.range === '90d';
  const markers = period.range === '7d';
  const totals = new Map<string, { current: number; prior: number }>();
  const start = new Date(period.start);
  const lookback = Math.max(period.days, 6);
  const days: Day[] = Array.from({ length: lookback + period.days }, (_, i) => ({
    date: localDay(start, i - lookback),
    total: 0,
    values: {},
  }));
  const byDate = new Map(days.map((day) => [day.date.getTime(), day]));
  const entries = [];
  for (const row of [...history, ...current]) {
    const date = parseTinybirdDate(row.bucket_start).getTime();
    const day = byDate.get(date);
    if (!day || !row.message_count) continue; // tool-only rows cannot contribute usage
    const value = Number(row[metric]);
    day.total += value;
    if (date < period.start && (!comparable || date < period.priorStart)) continue;
    const key = row.group_value;
    const total = totals.get(key) ?? { current: 0, prior: 0 };
    if (date < period.start) total.prior += value;
    else total.current += value;
    totals.set(key, total);
    entries.push({ day, key, value });
  }

  // Rank once for both windows. Synthetic keys avoid collisions with dotted model names.
  const ranked = [...totals].sort(([, a], [, b]) => b.current - a.current || b.prior - a.prior);
  const keep = groupBy === 'source' ? ranked.length : USAGE_GROUP_TOP_N;
  const series: UsageSeries[] = ranked.slice(0, keep).map(([value, total], i) => ({
    value,
    ...total,
    id: 'g' + i,
    name: usageLabel(value, groupBy, labelFor),
    color:
      groupBy === 'source'
        ? (SOURCE_COLORS.get(value) ?? 'var(--color-muted-foreground)')
        : AGENT_GROUP_COLORS[i % AGENT_GROUP_COLORS.length],
  }));
  const ids = new Map(series.map((item) => [item.value, item.id]));
  if (ranked.length > keep) {
    const other = { current: 0, prior: 0 };
    for (const [, total] of ranked.slice(keep)) {
      other.current += total.current;
      other.prior += total.prior;
    }
    series.push({
      value: null,
      id: 'other',
      name: 'Other',
      color: 'var(--color-muted-foreground)',
      ...other,
    });
  }
  for (const { day, key, value } of entries) {
    const id = ids.get(key) ?? 'other';
    day.values[id] = (day.values[id] ?? 0) + value;
  }
  const total = series.reduce((sum, s) => sum + s.current, 0);
  const prior = series.reduce((sum, s) => sum + s.prior, 0);
  const points: UsagePoint[] = [];
  for (let i = lookback; i < days.length;) {
    const date = days[i].date;
    // Monday through Sunday, clipped at both ends. Divide by days in view, including idle days.
    const count = weekly ? Math.min(7 - ((date.getDay() + 6) % 7), days.length - i) : 1;
    const bucket = days.slice(i, i + count);
    const values = Object.fromEntries(
      series.map(({ id }) => [
        id,
        bucket.reduce((sum, day) => sum + (day.values[id] ?? 0), 0) / count,
      ]),
    );
    let reference: number | null = null;
    if (markers && comparable) reference = days[i - 7].total;
    else if (weekly && comparable) reference = prior / period.days;
    else if (
      !weekly &&
      !markers &&
      days[i - 6].date.getTime() >= period.cutoff &&
      (!historyFailed || i - 6 >= lookback)
    ) {
      reference = days.slice(i - 6, i + 1).reduce((sum, day) => sum + day.total, 0) / 7;
    }
    points.push({
      date,
      end: bucket[count - 1].date,
      count,
      values,
      reference,
      total: bucket.reduce((sum, day) => sum + day.total, 0) / count,
      partial: i + count === days.length && period.range !== 'last-month',
    });
    i += count;
  }
  const referenceLabel = markers
    ? 'Same weekday last week'
    : weekly
      ? 'Prior 90d daily average'
      : '7-day trailing average';
  return { series, points, total, prior, comparable, referenceLabel, weekly, markers };
}

export type UsageChartData = ReturnType<typeof pivotByGroup>;
