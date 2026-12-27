import { barLayout, columnLayout } from '../layouts/amounts';
import { projectName, topLanguage } from '../names';
import { count, percent, whole } from '../phrases';
import type { FinishedRecap, RecapStats } from '../types';
import { lines, type Scene } from './scene';

const ACTIVITY_LABELS: Record<RecapStats['tools']['activities'][number]['activity'], string> = {
  command: 'Ran commands',
  read: 'Read files',
  search: 'Searched code',
  edit: 'Edited files',
  delegate: 'Worked with subagents',
  web: 'Looked things up online',
  connected: 'Used connected tools',
  other: 'Everything else',
};
const MAX_BARS = 6;
/** Fewer than this is not a pattern worth a chapter. */
const MIN_CALLS = 20;

export function tools({ stats }: FinishedRecap): Scene | null {
  const { calls, failures, activities, topCommand } = stats.tools;
  if (calls < MIN_CALLS) return null;
  return {
    id: 'tools',
    tone: 'ember',
    headline: { value: calls, format: whole, unit: 'tool calls' },
    body: lines(
      topCommand &&
        `${topCommand.name} was the command your agents reached for most, ${count(topCommand.calls, 'time')}.`,
      failures > 0 &&
        `${count(failures, 'call')} failed, ${percent(failures, calls)} of them all. The work went on.`,
    ),
    layout: (box) =>
      barLayout(
        box,
        activities.slice(0, MAX_BARS).map(({ activity, calls: value }, index) => ({
          label: ACTIVITY_LABELS[activity],
          detail: percent(value, calls),
          value,
          role: index === 0 ? 'strong' : 'soft',
        })),
      ),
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
    layout: (box) =>
      columnLayout(
        box,
        // Six names do not fit side by side on a phone.
        stats.projects.slice(0, box.width < 420 ? 4 : 6).map((project, index) => ({
          label: projectName(project),
          value: project.turns,
          role: index === 0 ? 'strong' : 'soft',
        })),
      ),
  };
}
