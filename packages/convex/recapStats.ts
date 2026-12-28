import type { Infer } from 'convex/values';
import { summarizeProviders, type ProviderRow } from './recapProviders';
import type { RecapToolActivity, recapStatsValidator } from './recapSchema';
import { classifyTool } from './recapTools';

export type RecapStats = Infer<typeof recapStatsValidator>;

interface ActivityRow {
  day: string;
  hour: number;
  turns: number;
  prompts: number;
  input_token_total: number;
  output_token_total: number;
  cache_read_token_total: number;
  cache_write_token_total: number;
  estimated_cost_usd: number;
  priced_turns: number;
}

interface ModelRow {
  month: number;
  source: string;
  model_name: string;
  delegated: number;
  turns: number;
  total_tokens: number;
  estimated_cost_usd: number;
}

interface SessionRow {
  conversations: number;
  subagent_total: number;
  most_subagents: number;
  longest_turns: number;
  longest_started_ms: number;
  longest_ended_ms: number;
  longest_tokens: number;
  longest_cost_usd: number;
  longest_source: string;
  longest_repo_fingerprint: string;
  longest_git_remote: string;
  longest_repo_path: string;
  pull_requests: number;
}

interface TimeRow {
  worked_ms: number;
  most_at_once: number;
  most_at_once_ms: number;
}

interface ProjectRow {
  repo_fingerprint: string;
  git_remote: string;
  repo_path: string;
  turns: number;
  active_days: number;
  estimated_cost_usd: number;
  project_count: number;
}

interface ToolRow {
  tool_name: string;
  command_family: string;
  calls: number;
  failures: number;
  total_calls: number;
  total_failures: number;
}

interface FileRow {
  kind: 'total' | 'extension' | 'file';
  label: string;
  repo_fingerprint: string;
  edits: number;
  files: number;
}

interface ApiUsageRow {
  top_model: string;
  requests: number;
  total_tokens: number;
  cost_usd: number;
}

/** What each recap pipe returns. */
export interface RecapRows {
  agent_recap_activity: ActivityRow[];
  agent_recap_models: ModelRow[];
  agent_recap_providers: ProviderRow[];
  agent_recap_sessions: SessionRow[];
  agent_recap_time: TimeRow[];
  agent_recap_projects: ProjectRow[];
  agent_recap_tools: ToolRow[];
  agent_recap_files: FileRow[];
  llm_recap_usage: ApiUsageRow[];
}

const MAX_MODELS = 8;
const MAX_SUBAGENT_MODELS = 5;
const MAX_PROJECTS = 6;
const MAX_EXTENSIONS = 6;

// Agents write these when they do not know the model or made the turn up themselves.
const UNNAMED_MODELS = new Set(['', '<synthetic>', 'default', 'unknown']);
// Changing directory is how agents start a command, not something they chose to run.
const UNREMARKABLE_COMMANDS = new Set(['', 'cd', 'other', 'unknown']);

interface Tally {
  turns: number;
  tokens: number;
  costUsd: number;
}

function addTo(tallies: Map<string, Tally>, key: string, row: ModelRow) {
  const tally = tallies.get(key) ?? { turns: 0, tokens: 0, costUsd: 0 };
  tally.turns += row.turns;
  tally.tokens += row.total_tokens;
  tally.costUsd += row.estimated_cost_usd;
  tallies.set(key, tally);
}

function ranked(tallies: Map<string, Tally>): [string, Tally][] {
  return [...tallies].sort(([a, x], [b, y]) => y.turns - x.turns || (a < b ? -1 : 1));
}

function tallyModels(rows: ModelRow[]): [string, Tally][] {
  const tallies = new Map<string, Tally>();
  for (const row of rows) {
    if (!UNNAMED_MODELS.has(row.model_name)) addTo(tallies, row.model_name, row);
  }
  return ranked(tallies);
}

/** Monday is 0. */
const weekday = (day: string) => (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;

function summarizeActivity(rows: ActivityRow[]) {
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const hours = Array.from({ length: 24 }, () => 0);
  const week = Array.from({ length: 7 * 24 }, () => 0);
  let activeHours = 0;
  const byDay = new Map<string, Tally>();
  let [turns, prompts, pricedTurns, estimatedCostUsd] = [0, 0, 0, 0];

  for (const row of rows) {
    turns += row.turns;
    prompts += row.prompts;
    pricedTurns += row.priced_turns;
    estimatedCostUsd += row.estimated_cost_usd;
    hours[row.hour]! += row.turns;
    tokens.input += row.input_token_total;
    tokens.output += row.output_token_total;
    tokens.cacheRead += row.cache_read_token_total;
    tokens.cacheWrite += row.cache_write_token_total;
    if (row.turns === 0) continue;
    week[weekday(row.day) * 24 + row.hour]! += row.turns;
    activeHours += 1;
    const day = byDay.get(row.day) ?? { turns: 0, tokens: 0, costUsd: 0 };
    day.turns += row.turns;
    day.costUsd += row.estimated_cost_usd;
    day.tokens +=
      row.input_token_total +
      row.output_token_total +
      row.cache_read_token_total +
      row.cache_write_token_total;
    byDay.set(row.day, day);
  }
  const days = [...byDay]
    .map(([day, tally]) => ({ day, ...tally }))
    .sort((a, b) => (a.day < b.day ? -1 : 1));
  return { turns, prompts, pricedTurns, estimatedCostUsd, tokens, hours, week, activeHours, days };
}

/** Month totals come from the days, so the two agree even if turns synced between the reads. */
function summarizeModels(rows: ModelRow[], days: ({ day: string } & Tally)[]) {
  const models = tallyModels(rows);
  const months = Array.from({ length: 12 }, (_, index) => {
    const total: Tally = { turns: 0, tokens: 0, costUsd: 0 };
    for (const { day, turns, tokens, costUsd } of days) {
      if (Number(day.slice(5, 7)) !== index + 1) continue;
      total.turns += turns;
      total.tokens += tokens;
      total.costUsd += costUsd;
    }
    const top = tallyModels(rows.filter((row) => row.month === index + 1))[0];
    return { ...total, topModel: top ? { model: top[0], turns: top[1].turns } : null };
  });

  const sources = new Map<string, Tally>();
  for (const row of rows) addTo(sources, row.source, row);
  const agents = ranked(sources).map(([source, { turns, costUsd }]) => ({
    source,
    turns,
    costUsd,
    topModel: tallyModels(rows.filter((row) => row.source === source))[0]?.[0] ?? null,
  }));

  return {
    modelCount: models.length,
    models: models.slice(0, MAX_MODELS).map(([model, tally]) => ({ model, ...tally })),
    months,
    agents,
  };
}

function summarizeTools(rows: ToolRow[]): RecapStats['tools'] {
  const activities = new Map<RecapToolActivity, number>();
  const commands = new Map<string, number>();
  const totals = rows[0] ?? { total_calls: 0, total_failures: 0 };
  let listed = 0;
  for (const row of rows) {
    const activity = classifyTool(row.tool_name);
    activities.set(activity, (activities.get(activity) ?? 0) + row.calls);
    listed += row.calls;
    if (!UNREMARKABLE_COMMANDS.has(row.command_family)) {
      commands.set(row.command_family, (commands.get(row.command_family) ?? 0) + row.calls);
    }
  }
  const unlisted = totals.total_calls - listed;
  if (unlisted > 0) activities.set('other', (activities.get('other') ?? 0) + unlisted);
  const topCommand = [...commands].sort(([, a], [, b]) => b - a)[0];
  return {
    calls: totals.total_calls,
    failures: totals.total_failures,
    activities: [...activities]
      .map(([activity, calls]) => ({ activity, calls }))
      .sort((a, b) => b.calls - a.calls),
    topCommand: topCommand ? { name: topCommand[0], calls: topCommand[1] } : null,
  };
}

function summarizeFiles(rows: FileRow[]): RecapStats['files'] {
  const total = rows.find((row) => row.kind === 'total');
  if (!total) throw new Error('agent_recap_files returned no total row');
  const top = rows.find((row) => row.kind === 'file');
  return {
    edits: total.edits,
    count: total.files,
    extensions: rows
      .filter((row) => row.kind === 'extension')
      .slice(0, MAX_EXTENSIONS)
      .map(({ label, edits }) => ({ extension: label, edits })),
    mostEdited: top
      ? { path: top.label, fingerprint: top.repo_fingerprint, edits: top.edits }
      : null,
  };
}

function summarizeApi(rows: ApiUsageRow[]): RecapStats['api'] {
  const [use] = rows;
  if (!use) return null;
  return {
    requests: use.requests,
    tokens: use.total_tokens,
    costUsd: use.cost_usd,
    topModel: use.top_model,
  };
}

/** Turns the pipe rows into the stored recap, or null when the person has nothing to recap. */
export function buildRecapStats(rows: RecapRows): RecapStats | null {
  const activity = summarizeActivity(rows.agent_recap_activity);
  const api = summarizeApi(rows.llm_recap_usage);
  if (activity.turns === 0 && rows.agent_recap_models.length > 0) {
    throw new Error('The first turns of the year synced during the reads');
  }
  if (activity.turns === 0 && !api) return null;

  const session = rows.agent_recap_sessions[0];
  if (!session) throw new Error('agent_recap_sessions returned no row');
  const time = rows.agent_recap_time[0];
  if (!time) throw new Error('agent_recap_time returned no row');
  const { leaders, providers } = summarizeProviders(rows.agent_recap_providers);
  const delegated = rows.agent_recap_models.filter((row) => row.delegated === 1);

  return {
    ...activity,
    days: activity.days.map((day) => ({ ...day, provider: leaders.get(day.day) ?? null })),
    workedMs: time.worked_ms,
    mostAtOnce:
      time.most_at_once > 0 ? { agents: time.most_at_once, at: time.most_at_once_ms } : null,
    providers,
    ...summarizeModels(rows.agent_recap_models, activity.days),
    conversations: session.conversations,
    longest:
      session.longest_turns > 0
        ? {
            turns: session.longest_turns,
            startedAt: session.longest_started_ms,
            endedAt: session.longest_ended_ms,
            tokens: session.longest_tokens,
            costUsd: session.longest_cost_usd,
            source: session.longest_source,
            project: {
              fingerprint: session.longest_repo_fingerprint,
              remote: session.longest_git_remote,
              path: session.longest_repo_path,
            },
          }
        : null,
    subagents: {
      count: session.subagent_total,
      mostInOneConversation: session.most_subagents,
      // Turns can sync between the reads, and a part must not pass the whole.
      turns: Math.min(
        delegated.reduce((total, row) => total + row.turns, 0),
        activity.turns,
      ),
      models: tallyModels(delegated)
        .slice(0, MAX_SUBAGENT_MODELS)
        .map(([model, { turns }]) => ({ model, turns })),
    },
    tools: summarizeTools(rows.agent_recap_tools),
    files: summarizeFiles(rows.agent_recap_files),
    projectCount: rows.agent_recap_projects[0]?.project_count ?? 0,
    projects: rows.agent_recap_projects.slice(0, MAX_PROJECTS).map((row) => ({
      fingerprint: row.repo_fingerprint,
      remote: row.git_remote,
      path: row.repo_path,
      turns: row.turns,
      activeDays: row.active_days,
      costUsd: row.estimated_cost_usd,
    })),
    pullRequests: session.pull_requests,
    api,
  };
}
