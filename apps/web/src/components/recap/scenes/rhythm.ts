import { calendar, hoursShare, longestStreak, peak, weekdays } from '../facts';
import { clockLayout } from '../layouts/radial';
import { calendarLayout, spiralLayout } from '../layouts/time';
import { pageLayout, weekLayout } from '../layouts/week';
import { agentName, projectName } from '../names';
import {
  count,
  dayName,
  duration,
  hourName,
  momentName,
  percent,
  spelled,
  whole,
} from '../phrases';
import type { FinishedRecap } from '../types';
import { lines, type Scene } from './scene';
import { monthName } from './spending';

const WEEKDAY_NAMES = [
  'Mondays',
  'Tuesdays',
  'Wednesdays',
  'Thursdays',
  'Fridays',
  'Saturdays',
  'Sundays',
];
const HOUR_MS = 60 * 60 * 1000;

export function month({ year, stats }: FinishedRecap): Scene | null {
  if (stats.turns === 0) return null;
  const ranked = stats.months
    .map(({ turns }, index) => ({ turns, index }))
    .filter(({ turns }) => turns > 0)
    .sort((a, b) => b.turns - a.turns);
  const [top, second] = ranked;
  const days = calendar(year, stats.days).filter((day) => day.month === top.index);
  const best = peak(days, ({ turns }) => turns)!;
  const overall = peak(stats.days, ({ turns }) => turns)!;
  const byWeekday = weekdays(stats.week).map((turns, index) => ({ turns, index }));
  const favorite = peak(byWeekday, ({ turns }) => turns)!;
  const quietest = peak(byWeekday, ({ turns }) => -turns)!;
  return {
    id: 'month',
    tone: 'sun',
    headline: second
      ? `${monthName(top.index)} was your busiest month`
      : `It all happened in ${monthName(top.index)}`,
    body: lines(
      second &&
        `It took ${percent(top.turns, stats.turns)} of the year's turns. ${monthName(second.index)} came second.`,
      best.day === overall.day
        ? `${dayName(best.day)} was your biggest day of the year, with ${count(best.turns, 'turn')}.`
        : `${dayName(best.day)} was its biggest day. The year's biggest was ${dayName(overall.day)}, with ${count(overall.turns, 'turn')}.`,
      stats.days.length >= 30 &&
        `All year, ${WEEKDAY_NAMES[favorite.index]} were busiest and ${WEEKDAY_NAMES[quietest.index]} quietest.`,
    ),
    layout: (box) =>
      pageLayout(
        box,
        (new Date(Date.UTC(year, top.index, 1)).getUTCDay() + 6) % 7,
        days.map((day) => ({
          date: day.date,
          weight: day.turns,
          role: day === best ? 'strong' : 'soft',
        })),
      ),
  };
}

export function hours({ timeZone, stats }: FinishedRecap): Scene | null {
  const worked = stats.workedMs / HOUR_MS;
  if (worked < 10) return null;
  const { mostAtOnce } = stats;
  return {
    id: 'hours',
    tone: 'paper',
    headline: { value: worked, format: whole, unit: 'hours of agent work' },
    body: lines(
      'Every agent and subagent added up, leaving out pauses of more than five minutes.',
      worked >= 48 &&
        `End to end, that is ${count(Math.round(worked / 24), 'day')} without a break.`,
      mostAtOnce &&
        mostAtOnce.agents > 1 &&
        `At the peak, ${whole(mostAtOnce.agents)} were running at once, on ${momentName(mostAtOnce.at, timeZone)}.`,
      'Here is your week, hour by hour.',
    ),
    layout: (box) => weekLayout(box, stats.week),
  };
}

export function clock({ stats }: FinishedRecap): Scene | null {
  if (stats.turns === 0) return null;
  const top = peak(
    stats.hours.map((turns, hour) => ({ turns, hour })),
    ({ turns }) => turns,
  )!;
  const night = hoursShare(stats.hours, (hour) => hour < 5);
  const name = hourName(top.hour);
  return {
    id: 'clock',
    tone: 'night',
    headline: `${name.charAt(0).toUpperCase()}${name.slice(1)} was your busiest hour`,
    body: lines(
      `${percent(top.turns, stats.turns)} of your turns landed between ${name} and ${hourName((top.hour + 1) % 24)}.`,
      night >= 0.01
        ? `${percent(night, 1)} came after midnight and before 5 am.`
        : stats.days.length >= 30 && 'You kept almost nothing for the small hours.',
    ),
    layout: (box) => clockLayout(box, stats.hours, top.hour),
  };
}

export function streak({ year, stats }: FinishedRecap): Scene | null {
  const longest = longestStreak(stats.days);
  if (!longest || stats.days.length < 2) return null;
  return {
    id: 'streak',
    tone: 'paper',
    headline:
      longest.length === 1
        ? { value: stats.days.length, format: whole, unit: 'days with agents' }
        : { value: longest.length, format: whole, unit: 'days in a row' },
    body:
      longest.length === 1
        ? [`From ${dayName(stats.days[0].day)} to ${dayName(stats.days.at(-1)!.day)}.`]
        : [
            `Your longest streak ran from ${dayName(longest.from)} to ${dayName(longest.to)}.`,
            `In all, you had agents working on ${count(stats.days.length, 'day')}.`,
          ],
    layout: (box) =>
      calendarLayout(
        box,
        calendar(year, stats.days).map((day) => ({
          ...day,
          role: day.inStreak ? 'strong' : 'soft',
        })),
      ),
  };
}

export function marathon({ timeZone, stats }: FinishedRecap): Scene | null {
  const { longest } = stats;
  if (!longest || longest.turns < 20) return null;
  const started = new Date(longest.startedAt).toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    timeZone,
  });
  const where = longest.project.fingerprint ? ` on ${projectName(longest.project)}` : '';
  return {
    id: 'marathon',
    tone: 'sun',
    headline: { value: longest.turns, format: whole, unit: 'turns in one conversation' },
    body: [
      `Your longest thread began on ${started} with ${agentName(longest.source)}${where}.`,
      `It ran for ${duration(longest.endedAt - longest.startedAt)} and got through ${spelled(longest.tokens)} tokens.`,
    ],
    layout: spiralLayout,
  };
}
