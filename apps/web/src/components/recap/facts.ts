import { modelMaker, type ProviderId } from '../shared/modelMaker';
import { providerSlot } from './tones';
import type { RecapStats } from './types';

export interface YearDay {
  /** `2026-06-01` */
  day: string;
  month: number;
  date: number;
  turns: number;
  /** Turns as a share of the busiest day. */
  weight: number;
  inStreak: boolean;
  /** Whose models answered most prompts that day. */
  provider: string | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const utc = (day: string) => Date.parse(`${day}T00:00:00Z`);

export function totalTokens({ input, output, cacheRead, cacheWrite }: RecapStats['tokens']) {
  return input + output + cacheRead + cacheWrite;
}

/** The longest run of consecutive active days, the earliest one if several tie. */
export function longestStreak(
  days: RecapStats['days'],
): { from: string; to: string; length: number } | null {
  let best: { from: string; to: string; length: number } | null = null;
  let start = 0;
  days.forEach((day, index) => {
    if (index > 0 && utc(day.day) - utc(days[index - 1].day) !== DAY_MS) start = index;
    const length = index - start + 1;
    if (!best || length > best.length) best = { from: days[start].day, to: day.day, length };
  });
  return best;
}

export function peak<T>(items: readonly T[], value: (item: T) => number): T | null {
  return items.reduce<T | null>(
    (best, item) => (best === null || value(item) > value(best) ? item : best),
    null,
  );
}

/** Every day of the year in order, including the ones without any work. */
export function calendar(year: number, days: RecapStats['days']): YearDay[] {
  const active = new Map(days.map((day) => [day.day, day]));
  const busiest = Math.max(...days.map(({ turns }) => turns), 1);
  const streak = longestStreak(days);
  const result: YearDay[] = [];
  for (let at = Date.UTC(year, 0, 1); at < Date.UTC(year + 1, 0, 1); at += DAY_MS) {
    const date = new Date(at);
    const day = date.toISOString().slice(0, 10);
    const turns = active.get(day)?.turns ?? 0;
    result.push({
      day,
      month: date.getUTCMonth(),
      date: date.getUTCDate(),
      turns,
      weight: turns / busiest,
      provider: active.get(day)?.provider ?? null,
      inStreak: streak !== null && day >= streak.from && day <= streak.to,
    });
  }
  return result;
}

/** Turns before and after the middle of the time between the first active day and the last. */
export function halves(days: RecapStats['days']): { first: number; second: number; span: number } {
  const [from, to] = [utc(days[0].day), utc(days[days.length - 1].day)];
  const middle = (from + to) / 2;
  const turns = (half: RecapStats['days']) => half.reduce((sum, day) => sum + day.turns, 0);
  return {
    first: turns(days.filter(({ day }) => utc(day) < middle)),
    second: turns(days.filter(({ day }) => utc(day) >= middle)),
    span: (to - from) / DAY_MS + 1,
  };
}

export interface Reign {
  model: string;
  /** Calendar months held, in the order they came. */
  months: number[];
}

/** Who led each month, with months in a row joined up. Months without a named model are skipped. */
export function reigns(months: RecapStats['months']): Reign[] {
  const result: Reign[] = [];
  months.forEach(({ topModel }, month) => {
    if (!topModel) return;
    const current = result.at(-1);
    if (current?.model === topModel.model) current.months.push(month);
    else result.push({ model: topModel.model, months: [month] });
  });
  return result;
}

// Rank distinct leaders within each family by turns in the months they led.
export function leaderColors(months: RecapStats['months']) {
  const totals = new Map<string, number>();
  for (const { topModel } of months) {
    if (topModel) totals.set(topModel.model, (totals.get(topModel.model) ?? 0) + topModel.turns);
  }
  const colors = new Map<string, number | 'soft'>();
  const counts = new Map<ProviderId | null, number>();
  for (const [model] of [...totals].sort(([, a], [, b]) => b - a)) {
    const maker = modelMaker(model);
    const step = counts.get(maker) ?? 0;
    colors.set(model, providerSlot(maker, step));
    counts.set(maker, step + 1);
  }
  return colors;
}

export function hoursShare(hours: readonly number[], included: (hour: number) => boolean): number {
  const total = hours.reduce((sum, turns) => sum + turns, 0);
  if (total === 0) return 0;
  return hours.reduce((sum, turns, hour) => sum + (included(hour) ? turns : 0), 0) / total;
}

/** Turns by weekday, Monday first. */
export function weekdays(week: readonly number[]): number[] {
  return Array.from({ length: 7 }, (_, day) =>
    week.slice(day * 24, (day + 1) * 24).reduce((sum, turns) => sum + turns, 0),
  );
}

export function weekendShare(days: RecapStats['days']): number {
  let [weekend, total] = [0, 0];
  for (const { day, turns } of days) {
    const weekday = new Date(utc(day)).getUTCDay();
    if (weekday === 0 || weekday === 6) weekend += turns;
    total += turns;
  }
  return total === 0 ? 0 : weekend / total;
}
