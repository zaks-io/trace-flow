import type { FinishedRecap, RecapStats } from '../types';

const day = (date: string, turns: number, provider: string | null = 'anthropic') => ({
  day: date,
  turns,
  tokens: turns * 1000,
  costUsd: 1,
  provider,
});
const month = (turns: number, model?: string) => ({
  turns,
  tokens: turns * 1000,
  costUsd: turns / 10,
  topModel: model ? { model, turns } : null,
});

/** Someone with enough of everything to fill every scene. */
export const fullYear: RecapStats = {
  turns: 1000,
  pricedTurns: 1000,
  prompts: 100,
  tokens: {
    input: 100_000,
    output: 50_000,
    cacheRead: 800_000,
    cacheWrite: 40_000,
    reasoning: 10_000,
  },
  estimatedCostUsd: 250,
  days: [
    ...Array.from({ length: 12 }, (_, index) =>
      day(`2026-03-${String(index + 1).padStart(2, '0')}`, 60),
    ),
    day('2026-06-20', 280, 'openai'),
  ],
  hours: Array.from({ length: 24 }, (_, hour) => (hour === 15 ? 540 : 20)),
  months: [
    month(0),
    month(0),
    month(720, 'claude-opus-4-8'),
    month(0),
    month(0),
    month(280, 'gpt-5.6-sol'),
    ...Array.from({ length: 6 }, () => month(0)),
  ],
  week: Array.from({ length: 168 }, (_, hour) => (hour === 39 ? 500 : hour % 24 > 8 ? 5 : 0)),
  activeHours: 90,
  workedMs: 120 * 3_600_000,
  mostAtOnce: { agents: 6, at: Date.UTC(2026, 2, 4, 23, 30) },
  providers: {
    dailyChanges: 1,
    weeklyChanges: 1,
    longestLead: { provider: 'anthropic', from: '2026-03-01', to: '2026-04-30', days: 12 },
    ranked: [
      { provider: 'anthropic', turns: 600, daysLed: 12 },
      { provider: 'openai', turns: 380, daysLed: 1 },
      { provider: 'google', turns: 20, daysLed: 0 },
    ],
  },
  modelCount: 2,
  models: [
    { model: 'claude-opus-4-8', turns: 720, tokens: 720_000, costUsd: 200 },
    { model: 'gpt-5.6-sol', turns: 280, tokens: 280_000, costUsd: 50 },
  ],
  agents: [
    { source: 'claude', turns: 720, costUsd: 200, topModel: 'claude-opus-4-8' },
    { source: 'codex', turns: 280, costUsd: 50, topModel: 'gpt-5.6-sol' },
  ],
  conversations: 40,
  longest: {
    turns: 90,
    startedAt: Date.UTC(2026, 2, 4, 18),
    endedAt: Date.UTC(2026, 2, 4, 21),
    tokens: 90_000,
    costUsd: 9,
    source: 'claude',
    project: { fingerprint: 'one', remote: 'github.com/acme/orbit', path: '' },
  },
  subagents: {
    count: 12,
    mostInOneConversation: 5,
    turns: 200,
    models: [{ model: 'gpt-5.6-sol', turns: 200 }],
  },
  tools: {
    calls: 500,
    failures: 20,
    activities: [
      { activity: 'command', calls: 300 },
      { activity: 'edit', calls: 200 },
    ],
    topCommand: { name: 'git', calls: 90 },
  },
  files: {
    edits: 200,
    count: 30,
    extensions: [{ extension: 'ts', edits: 200 }],
    mostEdited: { path: 'src/orbit.ts', fingerprint: 'one', edits: 40 },
  },
  projectCount: 2,
  projects: [
    {
      fingerprint: 'one',
      remote: 'github.com/acme/orbit',
      path: '',
      turns: 720,
      activeDays: 12,
      costUsd: 200,
    },
    {
      fingerprint: 'two',
      remote: 'github.com/acme/comet',
      path: '',
      turns: 280,
      activeDays: 1,
      costUsd: 50,
    },
  ],
  pullRequests: 6,
  api: { requests: 80, tokens: 40_000, costUsd: 3, topModel: 'claude-sonnet-5' },
};

const nothing = month(0);

/** Someone who only called models through their own API keys. */
export const apiOnly: RecapStats = {
  ...fullYear,
  turns: 0,
  pricedTurns: 0,
  prompts: 0,
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
  estimatedCostUsd: 0,
  days: [],
  hours: Array.from({ length: 24 }, () => 0),
  months: Array.from({ length: 12 }, () => nothing),
  week: Array.from({ length: 168 }, () => 0),
  activeHours: 0,
  workedMs: 0,
  mostAtOnce: null,
  providers: { dailyChanges: 0, weeklyChanges: 0, longestLead: null, ranked: [] },
  modelCount: 0,
  models: [],
  agents: [],
  conversations: 0,
  longest: null,
  subagents: { count: 0, mostInOneConversation: 0, turns: 0, models: [] },
  tools: { calls: 0, failures: 0, activities: [], topCommand: null },
  files: { edits: 0, count: 0, extensions: [], mostEdited: null },
  projectCount: 0,
  projects: [],
  pullRequests: 0,
};

/** Two days with one agent and one model that has no list price. */
export const twoDays: RecapStats = {
  ...apiOnly,
  turns: 42,
  prompts: 6,
  tokens: { input: 9000, output: 400, cacheRead: 61_000, cacheWrite: 3000, reasoning: 0 },
  days: [day('2026-06-03', 30), day('2026-06-09', 12)],
  hours: Array.from({ length: 24 }, (_, hour) => (hour === 9 ? 30 : hour === 14 ? 12 : 0)),
  months: Array.from({ length: 12 }, (_, index) => (index === 5 ? month(42, 'mystery') : nothing)),
  week: Array.from({ length: 168 }, (_, hour) => (hour === 57 ? 30 : hour === 38 ? 12 : 0)),
  activeHours: 2,
  workedMs: 40 * 60_000,
  mostAtOnce: { agents: 1, at: Date.UTC(2026, 5, 3, 16) },
  modelCount: 1,
  models: [{ model: 'mystery', turns: 42, tokens: 73_400, costUsd: 0 }],
  agents: [{ source: 'claude', turns: 42, costUsd: 0, topModel: 'mystery' }],
  conversations: 2,
  projectCount: 1,
  projects: [{ ...fullYear.projects[0], turns: 42, activeDays: 2 }],
  api: null,
};

export const recapOf = (stats: RecapStats): FinishedRecap => ({
  year: 2026,
  timeZone: 'America/Los_Angeles',
  stats,
});
