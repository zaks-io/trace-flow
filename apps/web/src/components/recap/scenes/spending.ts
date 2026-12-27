import { peak, totalTokens } from '../facts';
import { apportion, DOT_COUNT } from '../layouts/dots';
import { blockLayout, columnLayout } from '../layouts/amounts';
import { MONTHS } from '../layouts/time';
import { yearLayout } from '../layouts/year';
import { modelName } from '../names';
import { count, dayName, dollars, percent, shortDollars, spelled, whole } from '../phrases';
import type { FinishedRecap } from '../types';
import { lines, type Scene } from './scene';

const MONTH_NAMES = MONTHS.map((_, month) =>
  new Date(Date.UTC(2000, month, 1)).toLocaleDateString('en-US', {
    month: 'long',
    timeZone: 'UTC',
  }),
);
export const monthName = (month: number) => MONTH_NAMES[month];

/** About 587,000 words, at three words to four tokens. */
const WAR_AND_PEACE_TOKENS = 783_000;

export function opening({ year, stats }: FinishedRecap): Scene {
  const [first, last] = [stats.days[0], stats.days.at(-1)];
  return {
    id: 'opening',
    tone: 'ember',
    headline: `Your ${year} with ${first ? 'agents' : 'models'}`,
    body: lines(
      first &&
        last &&
        `From ${dayName(first.day)} to ${dayName(last.day)}, retold with ${DOT_COUNT} dots. Watch where they go.`,
      !first && `A year of building on model APIs, retold with ${DOT_COUNT} dots.`,
    ),
    layout: (box) => yearLayout(box, year),
  };
}

export function tokens({ stats }: FinishedRecap): Scene | null {
  const total = totalTokens(stats.tokens);
  if (total === 0) return null;
  const { cacheRead, cacheWrite, input, output, reasoning } = stats.tokens;
  const written = output + reasoning;
  const [reread, , wrote] = apportion([cacheRead, input + cacheWrite, written]);
  const novels = Math.round(written / WAR_AND_PEACE_TOKENS);
  return {
    id: 'tokens',
    tone: 'night',
    headline: { value: total, format: spelled, unit: 'tokens' },
    body: lines(
      reread > 0 &&
        `Make them ${DOT_COUNT} dots and ${reread} are context your agents had already read, served again from cache.`,
      wrote > 0 &&
        `The ${wrote === 1 ? 'bright one is' : `${wrote} bright ones are`} everything they wrote${novels >= 2 ? `, enough to fill War and Peace ${whole(novels)} times` : ''}.`,
    ),
    layout: (box) =>
      blockLayout(box, [
        { label: 'Read again', value: cacheRead, role: 'faint' },
        { label: 'New to them', value: input + cacheWrite, role: 'soft' },
        { label: 'Written', value: written, role: 'strong' },
      ]),
  };
}

function apiLine({ api }: FinishedRecap['stats']): string | null {
  if (!api || api.costUsd <= 0) return null;
  return `Your own API keys were metered at ${dollars(api.costUsd)} on top, over ${count(api.requests, 'request')}, mostly ${modelName(api.topModel)}.`;
}

export function money({ stats }: FinishedRecap): Scene | null {
  if (stats.estimatedCostUsd <= 0) return apiMoney(stats);
  const months = stats.months.map((month, index) => ({ ...month, index }));
  const top = peak(months, (month) => month.costUsd)!;
  const day = peak(stats.days, (item) => item.costUsd)!;
  return {
    id: 'money',
    tone: 'sun',
    headline: { value: stats.estimatedCostUsd, format: dollars },
    body: lines(
      'What your agents would have cost at API list prices. On a subscription, you paid for the plan instead.',
      `${monthName(top.index)} was the big month at ${shortDollars(top.costUsd)}, and ${dayName(day.day)} the big day at ${shortDollars(day.costUsd)}.`,
      stats.pricedTurns / stats.turns < 0.99 &&
        `${percent(stats.turns - stats.pricedTurns, stats.turns)} of turns ran on models without a known price and are not counted.`,
      apiLine(stats),
    ),
    layout: (box) =>
      columnLayout(
        box,
        months.map((month) => ({
          label: box.width < 420 ? MONTHS[month.index].charAt(0) : MONTHS[month.index],
          detail: month === top ? shortDollars(month.costUsd) : undefined,
          value: month.costUsd,
          role: month === top ? 'strong' : 'soft',
        })),
      ),
  };
}

function apiMoney({ api }: FinishedRecap['stats']): Scene | null {
  if (!api || api.costUsd <= 0) return null;
  return {
    id: 'money',
    tone: 'sun',
    headline: { value: api.costUsd, format: dollars },
    body: [
      `Metered on your own API keys, over ${count(api.requests, 'request')} and ${spelled(api.tokens)} tokens.`,
      `${modelName(api.topModel)} answered most of them.`,
    ],
    layout: (box) => blockLayout(box, [{ label: 'Requests', value: 1, role: 'strong' }]),
  };
}
