import { describe, expect, it } from 'vitest';
import { buildRecapStats, type RecapRows } from '../recapStats';
import { classifyTool } from '../recapTools';

const activity = (over: Partial<RecapRows['agent_recap_activity'][number]> = {}) => ({
  day: '2026-06-01',
  hour: 10,
  turns: 1,
  prompts: 0,
  input_token_total: 100,
  output_token_total: 10,
  cache_read_token_total: 1000,
  cache_write_token_total: 50,
  estimated_cost_usd: 1,
  priced_turns: 1,
  ...over,
});

const model = (over: Partial<RecapRows['agent_recap_models'][number]> = {}) => ({
  month: 6,
  source: 'claude',
  model_name: 'claude-opus-5-5',
  delegated: 0,
  turns: 1,
  total_tokens: 1160,
  estimated_cost_usd: 1,
  ...over,
});

const NO_SESSIONS: RecapRows['agent_recap_sessions'][number] = {
  conversations: 0,
  subagent_total: 0,
  most_subagents: 0,
  longest_turns: 0,
  longest_started_ms: 0,
  longest_ended_ms: 0,
  longest_tokens: 0,
  longest_cost_usd: 0,
  longest_source: '',
  longest_repo_fingerprint: '',
  longest_git_remote: '',
  longest_repo_path: '',
  pull_requests: 0,
};

const rows = (over: Partial<RecapRows> = {}): RecapRows => ({
  agent_recap_activity: [],
  agent_recap_models: [],
  agent_recap_providers: [],
  agent_recap_sessions: [NO_SESSIONS],
  agent_recap_time: [{ worked_ms: 0, most_at_once: 0, most_at_once_ms: 0 }],
  agent_recap_projects: [],
  agent_recap_tools: [],
  agent_recap_files: [{ kind: 'total', label: '', repo_fingerprint: '', edits: 0, files: 0 }],
  llm_recap_usage: [],
  ...over,
});

describe('buildRecapStats', () => {
  it('has nothing to say about a year without agent turns or API requests', () => {
    expect(buildRecapStats(rows())).toBeNull();
    // Prompts alone, such as sessions abandoned before a reply, are not a year.
    const prompted = activity({ turns: 0, prompts: 3 });
    expect(buildRecapStats(rows({ agent_recap_activity: [prompted] }))).toBeNull();
  });

  it('recaps a person who only used the API', () => {
    const stats = buildRecapStats(
      rows({
        llm_recap_usage: [{ top_model: 'a', requests: 4, total_tokens: 35, cost_usd: 2.5 }],
      }),
    );
    expect(stats).toMatchObject({
      turns: 0,
      longest: null,
      api: { requests: 4, tokens: 35, costUsd: 2.5, topModel: 'a' },
    });
  });

  it('adds hours into days and every token type into the day total', () => {
    const stats = buildRecapStats(
      rows({
        agent_recap_activity: [
          activity({ day: '2026-06-02', hour: 23, prompts: 2 }),
          activity({ hour: 9 }),
          activity({ hour: 10, turns: 2, priced_turns: 0, estimated_cost_usd: 0 }),
        ],
      }),
    );
    expect(stats?.days).toEqual([
      { day: '2026-06-01', turns: 3, tokens: 2320, costUsd: 1, provider: null },
      { day: '2026-06-02', turns: 1, tokens: 1160, costUsd: 1, provider: null },
    ]);
    expect(stats).toMatchObject({ turns: 4, prompts: 2, pricedTurns: 2, estimatedCostUsd: 2 });
    expect(stats?.hours.map((turns, hour) => [hour, turns]).filter(([, turns]) => turns)).toEqual([
      [9, 1],
      [10, 2],
      [23, 1],
    ]);
  });

  it('places turns in the week, from Monday', () => {
    const stats = buildRecapStats(
      rows({
        agent_recap_activity: [
          activity({ day: '2026-06-01', hour: 0 }),
          activity({ day: '2026-06-07', hour: 23, turns: 3 }),
          activity({ day: '2026-06-08', hour: 0, turns: 2 }),
          activity({ day: '2026-06-09', hour: 5, turns: 0, prompts: 1 }),
        ],
        agent_recap_time: [{ worked_ms: 90_000, most_at_once: 4, most_at_once_ms: 77 }],
      }),
    );
    expect(stats?.week[0]).toBe(3);
    expect(stats?.week[167]).toBe(3);
    expect(stats).toMatchObject({
      activeHours: 3,
      workedMs: 90_000,
      mostAtOnce: { agents: 4, at: 77 },
    });
  });

  it('finds who led each day and week, and how often that changed', () => {
    const led = (day: string, provider: string, provider_turns: number) => ({
      day,
      provider,
      provider_turns,
    });
    const days = ['2026-06-05', '2026-06-06', '2026-06-07', '2026-06-08', '2026-06-09'];
    const stats = buildRecapStats(
      rows({
        agent_recap_activity: days.map((day) => activity({ day })),
        agent_recap_providers: [
          led('2026-06-05', 'openai', 7),
          led('2026-06-05', 'anthropic', 2),
          // A tie stays with OpenAI, which led the day before.
          led('2026-06-06', 'anthropic', 2),
          led('2026-06-06', 'openai', 2),
          // Nobody is named on Sunday the 7th. Monday starts a new week.
          led('2026-06-08', 'anthropic', 9),
          led('2026-06-08', 'openai', 1),
          led('2026-06-09', 'google', 3),
        ],
      }),
    );
    expect(stats?.days.map(({ provider }) => provider)).toEqual([
      'openai',
      'openai',
      null,
      'anthropic',
      'google',
    ]);
    expect(stats?.providers).toEqual({
      dailyChanges: 2,
      weeklyChanges: 1,
      longestLead: { provider: 'openai', from: '2026-06-05', to: '2026-06-06', days: 2 },
      ranked: [
        { provider: 'anthropic', turns: 13, daysLed: 1 },
        { provider: 'openai', turns: 10, daysLed: 2 },
        { provider: 'google', turns: 3, daysLed: 1 },
      ],
    });
  });

  it('never crowns a model the agent could not name, but still counts its turns', () => {
    const stats = buildRecapStats(
      rows({
        agent_recap_activity: [activity({ day: '2026-01-04', turns: 9 }), activity({ turns: 3 })],
        agent_recap_models: [
          model({ month: 1, source: 'cursor', model_name: 'default', turns: 9 }),
          model({ turns: 2 }),
          model({ source: 'codex', model_name: 'gpt-6.3-astra', delegated: 1, turns: 1 }),
        ],
      }),
    );
    expect(stats?.models.map(({ model: name }) => name)).toEqual([
      'claude-opus-5-5',
      'gpt-6.3-astra',
    ]);
    expect(stats?.months[0]).toMatchObject({ turns: 9, topModel: null });
    expect(stats?.months[5]).toMatchObject({
      turns: 3,
      topModel: { model: 'claude-opus-5-5', turns: 2 },
    });
    expect(stats?.agents[0]).toMatchObject({ source: 'cursor', turns: 9, topModel: null });
    expect(stats?.subagents).toMatchObject({
      turns: 1,
      models: [{ model: 'gpt-6.3-astra', turns: 1 }],
    });
  });

  it('stays consistent when turns sync between the reads', () => {
    const late = rows({
      agent_recap_activity: [activity({ turns: 2 })],
      agent_recap_models: [model({ turns: 2 }), model({ month: 7, delegated: 1, turns: 5 })],
    });
    const stats = buildRecapStats(late);
    expect(stats?.months.map(({ turns }) => turns).filter(Boolean)).toEqual([2]);
    expect(stats?.subagents.turns).toBe(2);
    // Without any day to stand on, the build has to run again.
    expect(() => buildRecapStats({ ...late, agent_recap_activity: [] })).toThrow('synced');
  });

  it('accounts for tool calls beyond the rows the pipe lists', () => {
    const totals = { failures: 0, total_calls: 100, total_failures: 4 };
    const stats = buildRecapStats(
      rows({
        agent_recap_activity: [activity()],
        agent_recap_tools: [
          { tool_name: 'Bash', command_family: 'cd', calls: 50, ...totals },
          { tool_name: 'Bash', command_family: 'git', calls: 20, ...totals },
          { tool_name: 'exec_command', command_family: 'git', calls: 10, ...totals },
          { tool_name: 'Read', command_family: '', calls: 15, ...totals },
        ],
      }),
    );
    expect(stats?.tools).toEqual({
      calls: 100,
      failures: 4,
      activities: [
        { activity: 'command', calls: 80 },
        { activity: 'read', calls: 15 },
        { activity: 'other', calls: 5 },
      ],
      topCommand: { name: 'git', calls: 30 },
    });
  });
});

describe('classifyTool', () => {
  it.each([
    ['Bash', 'command'],
    ['apply_patch', 'edit'],
    ['spawn_agent', 'delegate'],
    ['mcp__linear__get_issue', 'connected'],
    ['TodoWrite', 'other'],
  ])('files %s under %s', (tool, activityName) => {
    expect(classifyTool(tool)).toBe(activityName);
  });
});
