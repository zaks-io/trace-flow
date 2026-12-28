import { calendar, halves, peak } from '../facts';
import { growthLayout } from '../layouts/skyline';
import { count, dayName } from '../phrases';
import type { FinishedRecap } from '../types';
import { lines, type Scene } from './scene';
import { monthName } from './spending';

/** A shorter stretch than this has no first and second half worth comparing. */
const MIN_SPAN = 60;
const MIN_ACTIVE_DAYS = 10;

function headline(growth: number, allYear: boolean): string {
  if (growth >= 1.5) {
    const rounded = growth >= 10 ? Math.round(growth) : Number(growth.toFixed(1));
    const times = `${rounded.toLocaleString('en-US')} times`;
    return allYear
      ? `You did ${times} as much in the second half of the year`
      : `You picked up to ${times} the pace along the way`;
  }
  if (growth > 0.67) return `You kept a steady pace ${allYear ? 'all year' : 'throughout'}`;
  return 'Your busiest stretch came early';
}

export function growth({ year, stats }: FinishedRecap): Scene | null {
  if (stats.days.length < MIN_ACTIVE_DAYS) return null;
  const { first, second, span } = halves(stats.days);
  if (span < MIN_SPAN) return null;
  const active = stats.months.flatMap(({ turns }, month) => (turns > 0 ? [{ turns, month }] : []));
  const [start, end] = [active[0], active[active.length - 1]];
  const allYear = start.month === 0 && end.month === 11;
  const inMonths = (since: number, until: number) =>
    stats.months.slice(since, until).reduce((sum, { turns }) => sum + turns, 0);
  const pace = allYear ? inMonths(6, 12) / inMonths(0, 6) : second / first;
  const [from, to] = [stats.days[0], stats.days[stats.days.length - 1]];
  const best = peak(stats.days, ({ turns }) => turns)!;
  return {
    id: 'growth',
    tone: 'paper',
    frame: 'corner',
    headline: headline(pace, allYear),
    body: lines(
      `You went from ${count(start.turns, 'turn')} in ${monthName(start.month)} to ${count(end.turns, 'turn')} in ${monthName(end.month)}.`,
      !allYear && `That compares the two halves of ${dayName(from.day)} to ${dayName(to.day)}.`,
      'Each bar is a day, and the line is your weekly average.',
    ),
    layout: (space) =>
      growthLayout(
        space,
        calendar(year, stats.days).map(({ day, month, weight }) => ({
          month,
          weight,
          label: day === best.day ? dayName(day) : undefined,
        })),
      ),
  };
}
