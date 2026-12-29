import { agentSourceMaker, hasProviderColors, type ProviderFamily } from '../../shared/modelMaker';
import type { ToneName } from '../tones';
import { leaderColors, reigns } from '../facts';
import { discLayout } from '../layouts/amounts';
import { apportion } from '../layouts/dots';
import { lanesLayout } from '../layouts/lanes';
import { orbitLayout } from '../layouts/orbit';
import { tallyLayout } from '../layouts/ranking';
import { agentName, modelName, shortModelName } from '../names';
import { count, percent, whole } from '../phrases';
import type { FinishedRecap } from '../types';
import { lines, type Scene } from './scene';
import { monthName } from './spending';

const MAX_BARS = 5;
const MAX_DISCS = 5;

export function favorites({ stats }: FinishedRecap): Scene | null {
  const [top] = stats.models;
  if (!top) return null;
  const shown = stats.models.slice(0, MAX_BARS);
  const only = top.turns === stats.turns;
  const rest = stats.turns - shown.reduce((sum, { turns }) => sum + turns, 0);
  return {
    id: 'models',
    tone: 'plum',
    frame: 'above',
    headline: only
      ? `It was always ${modelName(top.model)}`
      : `${modelName(top.model)} was your most used model`,
    body: lines(
      only
        ? `It answered ${count(top.turns, 'time')}, and nothing else got a turn.`
        : `It answered ${count(top.turns, 'time')}, ${percent(top.turns, stats.turns)} of every turn your agents took.`,
      stats.modelCount > 1 && `You worked with ${count(stats.modelCount, 'model')} in all.`,
    ),
    layout: (space) =>
      tallyLayout(space, [
        ...shown.map((model, index) => ({
          label: modelName(model.model),
          detail: percent(model.turns, stats.turns),
          value: model.turns,
          role: index === 0 ? ('strong' as const) : ('soft' as const),
        })),
        ...(rest > 0
          ? [
              {
                label: 'Everything else',
                detail: percent(rest, stats.turns),
                value: rest,
                role: 'faint' as const,
              },
            ]
          : []),
      ]),
  };
}

export function crown({ stats }: FinishedRecap): Scene | null {
  const held = reigns(stats.months);
  if (held.reduce((sum, { months }) => sum + months.length, 0) < 2) return null;
  const longest = held.reduce((best, reign) =>
    reign.months.length > best.months.length ? reign : best,
  );
  const latest = held[held.length - 1];
  const leaders = new Set(held.map(({ model }) => model)).size;
  const colors = leaderColors(stats.months);
  const span = `${monthName(longest.months[0])} to ${monthName(longest.months[longest.months.length - 1])}`;
  return {
    id: 'crown',
    tone: 'night',
    frame: 'corner',
    headline:
      leaders === 1
        ? `${modelName(latest.model)} led month after month`
        : `${leaders} models took turns as your favorite`,
    body: lines(
      leaders === 1 && `No other model we could name led one from ${span}.`,
      leaders > 1 &&
        longest.months.length > 1 &&
        `Going month by month, ${modelName(longest.model)} stayed on top longest, from ${span}.`,
      leaders > 1 && latest !== longest && `${modelName(latest.model)} finished the year in front.`,
    ),
    layout: (space) =>
      lanesLayout(
        space,
        stats.months.map(({ topModel }) =>
          topModel
            ? {
                model: topModel.model,
                name: shortModelName(topModel.model),
                role: colors.get(topModel.model)!,
              }
            : null,
        ),
      ),
  };
}

const AGENT_TONES = {
  anthropic: 'ember',
  openai: 'leaf',
  google: 'sky',
  meta: 'plum',
  cursor: 'sun',
} satisfies Record<ProviderFamily, ToneName>;

export function agents({ stats }: FinishedRecap): Scene | null {
  const [top] = stats.agents;
  if (!top) return null;
  const maker = agentSourceMaker(top.source);
  const only = stats.agents.length === 1;
  return {
    id: 'agents',
    tone: hasProviderColors(maker) ? AGENT_TONES[maker] : 'night',
    frame: 'mirror',
    headline: only
      ? `${agentName(top.source)} did it all`
      : `${agentName(top.source)} did ${top.turns * 2 > stats.turns ? 'most of the work' : 'the most work'}`,
    body: lines(
      !only && `${percent(top.turns, stats.turns)} of your turns ran there.`,
      top.topModel && `Its go-to model was ${modelName(top.topModel)}.`,
      stats.prompts > 0 &&
        stats.turns / stats.prompts >= 2 &&
        `You sent ${count(stats.prompts, 'prompt')} this year. Each one set off about ${whole(stats.turns / stats.prompts)} turns.`,
    ),
    layout: ({ plot }) =>
      discLayout(
        plot,
        stats.agents.slice(0, MAX_DISCS).map(({ source, turns, topModel }, index) => ({
          label: agentName(source),
          detail: topModel ? shortModelName(topModel) : undefined,
          value: turns,
          role: index === 0 ? 'strong' : 'soft',
        })),
      ),
  };
}

export function delegation({ stats }: FinishedRecap): Scene | null {
  const { subagents } = stats;
  if (subagents.count === 0) return null;
  const [favorite, second] = subagents.models;
  const [bright] = apportion([subagents.turns, stats.turns - subagents.turns]);
  return {
    id: 'delegation',
    tone: 'sky',
    frame: 'center',
    headline: {
      value: subagents.count,
      format: whole,
      unit: subagents.count === 1 ? 'subagent called in' : 'subagents called in',
    },
    body: lines(
      `Your agents handed ${percent(subagents.turns, stats.turns)} of the work to them, the bright dots here.`,
      favorite &&
        `${modelName(favorite.model)} took the most subagent turns${second ? `, then ${modelName(second.model)}` : ''}.`,
      subagents.mostInOneConversation > 1 &&
        `One conversation alone used ${subagents.mostInOneConversation}.`,
    ),
    layout: (space) => orbitLayout(space, bright),
  };
}
