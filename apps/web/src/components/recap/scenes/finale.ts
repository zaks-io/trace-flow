import { character } from '../character';
import { calendar, leaderColors, longestStreak, peak, totalTokens } from '../facts';
import { signatureLayout } from '../layouts/radial';
import { yearLayout } from '../layouts/year';
import { agentName, modelName, providerName } from '../names';
import { count, dollars, spelled, whole } from '../phrases';
import type { FinishedRecap, RecapStats } from '../types';
import type { Scene } from './scene';
import { monthName } from './spending';

const HOUR_MS = 60 * 60 * 1000;

function figures(stats: RecapStats): NonNullable<Scene['figures']> {
  const { api, months } = stats;
  if (stats.turns === 0) {
    return api
      ? [
          { label: 'Requests', value: whole(api.requests) },
          { label: 'Tokens', value: spelled(api.tokens) },
          { label: 'Metered cost', value: dollars(api.costUsd) },
          { label: 'Top model', value: modelName(api.topModel) },
        ]
      : [];
  }
  const busiest = peak(months, ({ turns }) => turns)!;
  return [
    ...(stats.estimatedCostUsd > 0
      ? [{ label: 'At API list prices', value: dollars(stats.estimatedCostUsd) }]
      : []),
    { label: 'Tokens', value: spelled(totalTokens(stats.tokens)) },
    { label: 'Turns', value: whole(stats.turns) },
    { label: 'Agent hours', value: whole(stats.workedMs / HOUR_MS) },
    { label: 'Busiest month', value: monthName(months.indexOf(busiest)) },
    ...stats.models
      .slice(0, 1)
      .map(({ model }) => ({ label: 'Top model', value: modelName(model) })),
    ...stats.agents
      .slice(0, 1)
      .map(({ source }) => ({ label: 'Top agent', value: agentName(source) })),
    { label: 'Longest streak', value: count(longestStreak(stats.days)?.length ?? 0, 'day') },
    ...stats.providers.ranked
      .slice(0, 1)
      .map(({ provider }) => ({ label: 'Top provider', value: providerName(provider) })),
  ];
}

export function finale(recap: FinishedRecap): Scene {
  const { year, stats } = recap;
  const { title, reason } = character(recap);
  const colors = leaderColors(stats.months);
  const roles = stats.months.map(({ topModel }) =>
    topModel ? colors.get(topModel.model)! : ('soft' as const),
  );
  return {
    id: 'finale',
    tone: 'night',
    frame: 'beside',
    headline: title,
    body: [
      reason,
      ...(stats.turns > 0
        ? [`This is your ${year}: January at the top, colored by the model that led each month.`]
        : []),
    ],
    figures: figures(stats),
    // Without agents there are no days to draw, so the story closes on the year it opened with.
    layout: ({ plot }) =>
      stats.turns > 0
        ? signatureLayout(plot, calendar(year, stats.days), roles)
        : yearLayout(plot, year),
  };
}
