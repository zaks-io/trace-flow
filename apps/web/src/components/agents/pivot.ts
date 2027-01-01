import {
  agentSourceMaker,
  hasProviderColors,
  modelMaker,
  PROVIDER_NAMES,
  PROVIDER_ORDER,
  PROVIDER_STEPS,
  providerColor,
  type ProviderId,
} from '../shared/modelMaker';
import { parseTinybirdDate } from '@/lib/format';
import { localDay, type AgentWindow } from './filters';
import {
  AGENT_GROUP_COLORS,
  USAGE_GROUP_TOP_N,
  type AgentMetric,
  type AgentTimeseriesRow,
  type AgentUsageGroupBy,
} from './types';

export interface UsageSeries {
  maker: ProviderId | null;
  hatched: boolean;
  isMakerOther: boolean;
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
  reference: number | null;
}

export const SOURCE_LABELS = new Map([
  ['claude', 'Claude Code'],
  ['codex', 'Codex CLI'],
  ['muse', 'Muse Code'],
  ['cursor', 'Cursor'],
  ['antigravity', 'Antigravity'],
]);

function usageLabel(value: string, group: AgentUsageGroupBy, labelFor: (repo: string) => string) {
  if (!value) return 'Unassigned';
  if (group === 'repo') return labelFor(value);
  return group === 'source' ? (SOURCE_LABELS.get(value) ?? value) : value;
}

type Volume = { current: number; prior: number };

function byVolume(a: Volume, b: Volume) {
  return b.current - a.current || b.prior - a.prior;
}

function stackOrder(maker: ProviderId | null) {
  if (hasProviderColors(maker)) return PROVIDER_ORDER.indexOf(maker);
  return maker ? PROVIDER_ORDER.length : PROVIDER_ORDER.length + 1;
}

// A single ranking and key map covers both windows, including prior-only models.
function usageSeries(
  totals: Map<string, Volume>,
  group: AgentUsageGroupBy,
  labelFor: (repo: string) => string,
) {
  const ranked = [...totals].sort(([, a], [, b]) => byVolume(a, b));
  const ids = new Map<string, string>();
  const buckets = new Map<string, UsageSeries>();
  const counts = new Map<ProviderId, number>();
  let neutralCount = 0;
  for (const [index, [key, volume]] of ranked.entries()) {
    let maker =
      group === 'model' ? modelMaker(key) : group === 'source' ? agentSourceMaker(key) : null;
    let step = 0;
    let fold = group === 'repo' && index >= USAGE_GROUP_TOP_N;
    if (group === 'model') {
      if (hasProviderColors(maker)) {
        step = counts.get(maker) ?? 0;
        counts.set(maker, step + 1);
        fold = step >= PROVIDER_STEPS.length;
      } else if (!maker || neutralCount++ >= USAGE_GROUP_TOP_N) {
        maker = null;
        fold = true;
      }
    }
    const isMakerOther = fold && maker !== null;
    const id = fold ? (maker ? 'other_' + maker : 'other') : 'g' + index;
    ids.set(key, id);
    const series = buckets.get(id) ?? {
      id,
      maker,
      isMakerOther,
      hatched: isMakerOther,
      value: fold ? null : key,
      name: fold
        ? maker
          ? 'Other ' + PROVIDER_NAMES[maker]
          : 'Other'
        : usageLabel(key, group, labelFor),
      color:
        group === 'repo' && !fold
          ? AGENT_GROUP_COLORS[index]
          : providerColor(maker, fold ? 0 : step),
      current: 0,
      prior: 0,
    };
    series.current += volume.current;
    series.prior += volume.prior;
    buckets.set(id, series);
  }
  const series = [...buckets.values()];
  if (group !== 'repo') {
    series.sort(
      (a, b) =>
        stackOrder(a.maker) - stackOrder(b.maker) || (a.maker ?? '').localeCompare(b.maker ?? ''),
    );
  }
  return { ids, series, contributions: group === 'repo' ? series : [...series].sort(byVolume) };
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
  const comparable = period.days > 0 && !historyFailed && period.priorStart >= period.cutoff;
  const weekly = period.range === '90d';
  const markers = period.range === '7d';
  const totals = new Map<string, Volume>();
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

  const { ids, series, contributions } = usageSeries(totals, groupBy, labelFor);
  for (const { day, key, value } of entries) {
    const id = ids.get(key)!;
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
    });
    i += count;
  }
  const referenceLabel = markers
    ? 'Same weekday last week'
    : weekly
      ? 'Prior 90d daily average'
      : '7-day trailing average';
  return {
    groupBy,
    contributions,
    series,
    points,
    total,
    prior,
    comparable,
    referenceLabel,
    weekly,
    markers,
  };
}

export type UsageChartData = ReturnType<typeof pivotByGroup>;
