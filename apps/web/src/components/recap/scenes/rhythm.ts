import { calendar, hoursShare, longestStreak, peak, weekdays } from '../facts';
import { clockLayout } from '../layouts/radial';
import { spiralLayout } from '../layouts/time';
import { chainLayout } from '../layouts/chain';
import { DOT_COUNT } from '../layouts/dots';
import { pageLayout, weekLayout } from '../layouts/week';
import { agentName, projectName } from '../names';
import {
  count,
  dayName,
  duration,
  hourName,
  inUtc,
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

export function month({ year, timeZone, stats }: FinishedRecap): Scene | null {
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
    frame: 'beside',
    headline: second
      ? `${monthName(top.index)} was your busiest month`
      : `It all happened in ${monthName(top.index)}`,
    body: lines(
      second &&
        `It took ${percent(top.turns, stats.turns)} of the year's turns. ${monthName(second.index)} came second.`,
      best.day === overall.day
        ? `${dayName(best.day)} was your biggest day of the year, with ${count(best.turns, 'turn')}.`
        : `${dayName(best.day)} was its biggest day. The year's biggest was ${dayName(overall.day)}, with ${count(overall.turns, 'turn')}.`,
      !inUtc(timeZone) &&
        stats.days.length >= 30 &&
        `All year, ${WEEKDAY_NAMES[favorite.index]} were busiest and ${WEEKDAY_NAMES[quietest.index]} quietest.`,
    ),
    layout: ({ plot }) =>
      pageLayout(
        plot,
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
    frame: 'below',
    poster: true,
    headline: { value: worked, format: whole, unit: 'hours of agent work' },
    body: lines(
      'Every agent and subagent added up, leaving out pauses of more than five minutes.',
      worked >= 48 &&
        `End to end, that is ${count(Math.round(worked / 24), 'day')} without a break.`,
      mostAtOnce &&
        mostAtOnce.agents > 1 &&
        `At the peak, ${whole(mostAtOnce.agents)} worked within the same five minutes, on ${momentName(mostAtOnce.at, timeZone)}.`,
      inUtc(timeZone) && 'The hours of the week are in UTC.',
    ),
    layout: ({ plot }) => weekLayout(plot, stats.week),
  };
}

export function clock({ timeZone, stats }: FinishedRecap): Scene | null {
  if (stats.turns === 0) return null;
  const top = peak(
    stats.hours.map((turns, hour) => ({ turns, hour })),
    ({ turns }) => turns,
  )!;
  const night = hoursShare(stats.hours, (hour) => hour < 5);
  const name = hourName(top.hour);
  const utc = inUtc(timeZone);
  return {
    id: 'clock',
    tone: 'night',
    frame: 'mirror',
    headline: `${name.charAt(0).toUpperCase()}${name.slice(1)}${utc ? ' UTC' : ''} was your busiest hour`,
    body: lines(
      `${percent(top.turns, stats.turns)} of your turns landed between ${name} and ${hourName((top.hour + 1) % 24)}.`,
      utc
        ? 'This clock is in UTC, so your own hours may be different.'
        : night >= 0.01
          ? `${percent(night, 1)} came after midnight and before 5 am.`
          : stats.days.length >= 30 && 'You kept almost nothing for the small hours.',
    ),
    layout: ({ plot }) => clockLayout(plot, stats.hours, top.hour),
  };
}

export function streak({ stats }: FinishedRecap): Scene | null {
  const longest = longestStreak(stats.days);
  if (!longest || longest.length < 3) return null;
  return {
    id: 'streak',
    tone: 'leaf',
    frame: 'above',
    headline: { value: longest.length, format: whole, unit: 'days in a row' },
    body: [
      'An agent worked for you on every one of them, a link for each day.',
      `Counting the rest, you had agents working on ${count(stats.days.length, 'day')}.`,
    ],
    layout: (space) =>
      chainLayout(space, Math.min(longest.length, DOT_COUNT), {
        from: dayName(longest.from),
        to: dayName(longest.to),
      }),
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
    tone: 'plum',
    frame: 'beside',
    headline: { value: longest.turns, format: whole, unit: 'turns in one conversation' },
    body: [
      `Your longest thread began on ${started} with ${agentName(longest.source)}${where}.`,
      `It ran for ${duration(longest.endedAt - longest.startedAt)} and got through ${spelled(longest.tokens)} tokens.`,
    ],
    layout: ({ plot }) => spiralLayout(plot),
  };
}
