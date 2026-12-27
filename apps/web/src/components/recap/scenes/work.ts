import { towersLayout } from '../layouts/skyline';
import { tilesLayout, type Tile } from '../layouts/tiles';
import { projectName, topLanguage } from '../names';
import { count, percent, whole } from '../phrases';
import type { FinishedRecap, RecapStats } from '../types';
import { lines, type Scene } from './scene';

const ACTIVITY_LABELS: Record<RecapStats['tools']['activities'][number]['activity'], string> = {
  command: 'Ran commands',
  read: 'Read files',
  search: 'Searched code',
  edit: 'Edited files',
  delegate: 'Used subagents',
  web: 'Looked things up online',
  connected: 'Used connected tools',
  other: 'Everything else',
};
/** Smaller shares than this would be slivers without a name. */
const MIN_TILE = 0.05;
/** Fewer than this is not a pattern worth a chapter. */
const MIN_CALLS = 20;

function tiles({ calls, activities }: RecapStats['tools']): Tile[] {
  const named = activities.filter(
    ({ activity, calls: value }) => activity !== 'other' && value / calls >= MIN_TILE,
  );
  const rest = calls - named.reduce((sum, { calls: value }) => sum + value, 0);
  return [
    ...named.map(({ activity, calls: value }) => ({ label: ACTIVITY_LABELS[activity], value })),
    ...(rest > 0 ? [{ label: ACTIVITY_LABELS.other, value: rest }] : []),
  ]
    .sort((a, b) => b.value - a.value)
    .map(({ label, value }, index) => ({
      label,
      detail: percent(value, calls),
      value,
      role: index === 0 ? 'strong' : 'soft',
      light: index > 0,
    }));
}

export function tools({ stats }: FinishedRecap): Scene | null {
  const { calls, failures, topCommand } = stats.tools;
  if (calls < MIN_CALLS) return null;
  return {
    id: 'tools',
    tone: 'ember',
    frame: 'mirror',
    headline: { value: calls, format: whole, unit: 'tool calls' },
    body: lines(
      topCommand &&
        `${topCommand.name} was the command your agents reached for most, ${count(topCommand.calls, 'time')}.`,
      failures > 0 &&
        `${count(failures, 'call')} failed, ${percent(failures, calls)} of them all. The work went on.`,
    ),
    layout: ({ plot, stage, text }) => {
      // The blocks run off the screen on every side the words leave open.
      const beside = plot.y < text.y + text.height;
      return tilesLayout(
        beside
          ? { x: 0, y: 0, width: plot.x + plot.width, height: stage.height }
          : { x: 0, y: plot.y, width: stage.width, height: plot.height },
        tiles(stats.tools),
      );
    },
  };
}

export function projects({ stats }: FinishedRecap): Scene | null {
  const [top] = stats.projects;
  if (!top) return null;
  const share = top.turns / stats.turns;
  const language = topLanguage(stats.files.extensions);
  const { mostEdited } = stats.files;
  const home = stats.projects.find(({ fingerprint }) => fingerprint === mostEdited?.fingerprint);
  return {
    id: 'projects',
    tone: 'sky',
    frame: 'corner',
    headline:
      stats.projectCount === 1
        ? `It was all ${projectName(top)}`
        : `${projectName(top)} got ${share > 0.5 ? 'most' : 'the biggest share'} of your year`,
    body: lines(
      stats.projectCount > 1
        ? `${percent(top.turns, stats.turns)} of your turns, out of ${count(stats.projectCount, 'project')}.`
        : `It was the only project you worked on, across ${count(top.activeDays, 'day')}.`,
      language && `Your agents edited ${language} more than any other language.`,
      mostEdited &&
        mostEdited.edits > 1 &&
        `${mostEdited.path.replace(/^.*\//, '')}${home ? ` in ${projectName(home)}` : ''} was the file they could not leave alone: ${count(mostEdited.edits, 'edit')}.`,
      stats.pullRequests > 0 &&
        `${count(stats.pullRequests, 'pull request')} came up along the way.`,
    ),
    layout: (space) =>
      towersLayout(
        space,
        // Six names do not fit side by side on a phone.
        stats.projects.slice(0, space.plot.width < 420 ? 4 : 6).map((project) => ({
          label: projectName(project),
          value: project.turns,
        })),
      ),
  };
}
