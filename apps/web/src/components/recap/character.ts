import { hoursShare, longestStreak, weekendShare } from './facts';
import { count, inUtc, percent } from './phrases';
import type { FinishedRecap } from './types';

export interface Character {
  title: string;
  reason: string;
}

interface Trait extends Character {
  /** How far past the point where the trait becomes notable. One means just reached it. */
  strength: number;
}

/** Fewer active days than this say more about timing than about habits. */
const SETTLED_DAYS = 10;

const isNight = (hour: number) => hour >= 22 || hour < 5;
const isMorning = (hour: number) => hour >= 5 && hour < 9;

function traits({ timeZone, stats }: FinishedRecap): Trait[] {
  // Hours in UTC say nothing about whether it was late or early for the person.
  const hours = inUtc(timeZone) ? [] : stats.hours;
  const night = hoursShare(hours, isNight);
  const morning = hoursShare(hours, isMorning);
  const weekend = weekendShare(stats.days);
  const delegated = stats.turns === 0 ? 0 : stats.subagents.turns / stats.turns;
  const streak = longestStreak(stats.days)?.length ?? 0;
  return [
    {
      title: 'The orchestrator',
      reason: `Subagents took ${percent(delegated, 1)} of your turns. You hand work out and keep the thread.`,
      strength: delegated / 0.3,
    },
    {
      title: 'The night shift',
      reason: `${percent(night, 1)} of your turns landed between 10 pm and 5 am.`,
      strength: night / 0.3,
    },
    {
      title: 'The early start',
      reason: `${percent(morning, 1)} of your turns landed between 5 am and 9 am.`,
      strength: morning / 0.25,
    },
    {
      title: 'The weekender',
      reason: `${percent(weekend, 1)} of your turns happened on a Saturday or Sunday.`,
      strength: weekend / 0.38,
    },
    {
      title: 'The model sampler',
      reason: `You worked with ${count(stats.modelCount, 'model')} and did not settle for one.`,
      strength: stats.modelCount / 15,
    },
    {
      title: 'The free agent',
      reason: `Your top provider changed ${count(stats.providers.dailyChanges, 'time')} from one day to the next.`,
      strength:
        stats.providers.dailyChanges < 10
          ? 0
          : stats.providers.dailyChanges / stats.days.length / 0.3,
    },
    {
      title: 'The metronome',
      reason: `${count(streak, 'day')} in a row with an agent at work.`,
      strength: streak / 45,
    },
  ];
}

/** What the year says about how someone works: their most pronounced habit, if any stands out. */
export function character(recap: FinishedRecap): Character {
  const { stats } = recap;
  if (stats.turns === 0) {
    return {
      title: 'The builder',
      reason: 'You went straight to the API and made your own tools.',
    };
  }
  if (stats.days.length < SETTLED_DAYS) {
    return {
      title: 'The new arrival',
      reason: `${count(stats.days.length, 'day')} with agents so far. Too early to call a habit.`,
    };
  }
  const strongest = traits(recap).reduce((best, trait) =>
    trait.strength > best.strength ? trait : best,
  );
  if (strongest.strength < 1) {
    return {
      title: 'The steady hand',
      reason: 'Regular hours, a few trusted models and no single habit running the show.',
    };
  }
  return { title: strongest.title, reason: strongest.reason };
}
