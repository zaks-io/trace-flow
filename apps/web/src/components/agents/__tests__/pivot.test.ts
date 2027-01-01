import { describe, expect, it } from 'vitest';
import { agentWindow, localDay } from '../filters';
import { pivotByGroup } from '../pivot';

const period = agentWindow('30d', 366, new Date(2026, 2, 18, 12));
const options = {
  period,
  groupBy: 'source',
  metric: 'cost_usd',
  historyFailed: false,
  labelFor: (v: string) => 'team/' + v,
  current: [],
  history: [],
} satisfies Parameters<typeof pivotByGroup>[0];

function row(day: number, group_value: string, cost_usd: number, window = period) {
  return {
    bucket_start: localDay(new Date(window.start), day).toISOString(),
    group_value,
    cost_usd,
    message_count: 2,
    total_tokens: 501,
  };
}

describe('agent calendar windows', () => {
  it.each([new Date(2026, 2, 10, 12), new Date(2026, 10, 3, 12)])(
    'keeps both seven-day windows on local midnights around %s',
    (now) => {
      const w = agentWindow('7d', 366, now);
      expect(new Date(w.start)).toEqual(new Date(2026, now.getMonth(), now.getDate() - 7));
      expect(new Date(w.priorStart)).toEqual(new Date(2026, now.getMonth(), now.getDate() - 14));
      expect(new Date(w.end)).toEqual(new Date(2026, now.getMonth(), now.getDate()));
      const chart = pivotByGroup({
        ...options,
        period: w,
        current: [row(6, 'new', 4, w)],
        history: [row(-7, 'old', 7, w), row(-1, 'new', 3, w)],
      });
      expect(chart.points.map((p) => p.reference)).toEqual([7, 0, 0, 0, 0, 0, 3]);
      expect(chart.points[6].total).toBe(4);
    },
  );

  it('does not count dates outside retained history as idle days', () => {
    const now = new Date(2026, 5, 15, 12);
    const w = agentWindow('30d', 7, now);
    expect(w).toMatchObject({
      limited: true,
      days: 6,
      unavailable: false,
      start: new Date(2026, 5, 9).getTime(),
    });
    expect(w.end).toBe(new Date(2026, 5, 15).getTime());
    expect(pivotByGroup({ ...options, period: w }).comparable).toBe(false);
    expect(agentWindow('last-month', 7, now).unavailable).toBe(true);
  });

  it.each(['7d', '30d', '90d', 'this-month'] as const)(
    'keeps steady usage flat at midday for %s, even on the second of the month',
    (range) => {
      const w = agentWindow(range, 366, new Date(2026, 11, 2, 12));
      const days = range === 'this-month' ? 1 : parseInt(range);
      expect(w.days).toBe(days);
      expect(new Date(w.end)).toEqual(new Date(2026, 11, 2));
      expect(new Date(w.priorStart)).toEqual(new Date(2026, 11, 2 - 2 * days));
      const current = Array.from({ length: days }, (_, i) => row(i, 'claude', 24, w));
      const history = Array.from({ length: Math.max(6, days) }, (_, i) =>
        row(-1 - i, 'claude', 24, w),
      );
      const chart = pivotByGroup({
        ...options,
        period: w,
        current: [...current, row(days, 'claude', 12, w)],
        history,
      });
      expect(chart.total).toBe(24 * days);
      expect(chart.series[0]).toMatchObject({ current: 24 * days, prior: 24 * days });
      expect(chart.points.every((p) => p.total === 24 && p.reference === 24)).toBe(true);
      expect(chart.points.at(-1)?.end).toEqual(new Date(2026, 11, 1));
    },
  );

  it('keeps the entire leap month and compares exactly 29 dates', () => {
    const w = agentWindow('last-month', 366, new Date(2024, 2, 1, 17));
    expect(w.days).toBe(29);
    expect(new Date(w.start)).toEqual(new Date(2024, 1, 1));
    expect(new Date(w.end)).toEqual(new Date(2024, 2, 1));
    expect(new Date(w.priorStart)).toEqual(new Date(2024, 0, 3));
    expect(pivotByGroup({ ...options, period: w }).points.at(-1)?.end).toEqual(
      new Date(2024, 1, 29),
    );
  });

  it('fetches six days across New Year without counting extra days toward prior totals', () => {
    const w = agentWindow('this-month', 366, new Date(2026, 0, 2, 10));
    expect(new Date(w.historyStart)).toEqual(new Date(2025, 11, 26));
    const chart = pivotByGroup({
      ...options,
      period: w,
      current: [row(0, 'a', 2, w)],
      history: [row(-6, 'old', 8, w), row(-1, 'a', 4, w)],
    });
    expect(chart.points.map((p) => p.reference)).toEqual([2]);
    expect(chart.prior).toBe(4);
    expect(chart.series).toHaveLength(1);
  });
});

describe('usage comparisons', () => {
  it('keeps source colors when ranges, measures and filters change contribution ranks', () => {
    const week = agentWindow('7d', 366, new Date(period.end));
    const month = pivotByGroup({
      ...options,
      current: [
        row(0, 'claude', 5),
        row(0, 'codex', 4),
        row(0, 'antigravity', 3),
        row(0, 'muse', 2),
      ],
      history: [row(-1, 'cursor', 1)],
    });
    expect(month.series.map((s) => s.value)).toEqual([
      'claude',
      'antigravity',
      'codex',
      'muse',
      'cursor',
    ]);
    expect(month.contributions.map((s) => s.value)).toEqual([
      'claude',
      'codex',
      'antigravity',
      'muse',
      'cursor',
    ]);
    const colors = Object.fromEntries(month.series.map((s) => [s.value, s.color]));
    expect(colors).toEqual({
      claude: 'var(--provider-anthropic)',
      codex: 'var(--provider-openai)',
      antigravity: 'var(--provider-google)',
      muse: 'var(--provider-meta)',
      cursor: 'var(--provider-cursor)',
    });
    const current = [
      row(0, 'antigravity', 1, week),
      { ...row(0, 'muse', 5, week), total_tokens: 10 },
    ];
    const weekly = pivotByGroup({ ...options, period: week, current });
    expect(weekly.series.map((s) => [s.value, s.color])).toEqual([
      ['antigravity', colors.antigravity],
      ['muse', colors.muse],
    ]);
    const tokens = pivotByGroup({ ...options, period: week, current, metric: 'total_tokens' });
    expect(tokens.series.map((s) => [s.value, s.color])).toEqual([
      ['antigravity', colors.antigravity],
      ['muse', colors.muse],
    ]);
    const filtered = pivotByGroup({
      ...options,
      metric: 'message_count',
      current: [row(1, 'cursor', 9)],
    });
    expect(filtered.series[0].color).toBe(colors.cursor);
  });

  it('seeds rolling means, sums duplicate rows and includes idle days', () => {
    const chart = pivotByGroup({
      ...options,
      current: [row(0, 'a', 3), row(0, 'a', 2), row(0, 'b', 2)],
      history: [row(-7, 'a', 100), row(-6, 'a', 7), row(-1, 'b', 7)],
    });
    expect(chart.points).toHaveLength(30);
    expect(chart.points.slice(0, 8).map((p) => p.reference)).toEqual([3, 2, 2, 2, 2, 2, 1, 0]);
    expect(chart.points[0].values).toEqual({ g0: 5, g1: 2 });
    expect(chart.points[1].values).toEqual({ g0: 0, g1: 0 });
    expect(chart.prior).toBe(114);
  });

  it('averages Monday weeks over visible dates and compares to the prior daily mean', () => {
    const w = agentWindow('90d', 366, new Date(2026, 5, 11, 14)); // Friday to Wednesday
    const chart = pivotByGroup({
      ...options,
      period: w,
      current: [row(0, 'a', 9, w), row(3, 'b', 14, w), row(89, 'b', 6, w)],
      history: [row(-90, 'a', 180, w)],
    });
    expect(chart.points.map((p) => p.count).reduce((a, b) => a + b)).toBe(90);
    expect(chart.points[0]).toMatchObject({ count: 3, total: 3 });
    expect(chart.points[1]).toMatchObject({ count: 7, total: 2 });
    expect(chart.points.at(-1)).toMatchObject({ count: 3, total: 2 });
    expect(chart.points.every((p) => p.reference === 2)).toBe(true);
    expect(chart.total).toBe(29);
  });

  it('aligns new, disappeared and unassigned groups while ignoring tool-only rows', () => {
    const chart = pivotByGroup({
      ...options,
      groupBy: 'repo',
      metric: 'message_count',
      current: [row(0, '', 1), row(1, 'new', 5), { ...row(2, 'tool', 0), message_count: 0 }],
      history: [row(-1, 'old', 7)],
    });
    expect(chart.series.map((s) => [s.name, s.current, s.prior])).toEqual([
      ['Unassigned', 2, 0],
      ['team/new', 2, 0],
      ['team/old', 0, 2],
    ]);
  });

  it('keeps a shared top eight with a non-filterable tail for projects', () => {
    const chart = pivotByGroup({
      ...options,
      groupBy: 'repo',
      metric: 'total_tokens',
      current: Array.from({ length: 10 }, (_, i) => row(0, 'model.' + i, i)),
      history: [row(-1, 'old', 8)],
    });
    expect(chart.series).toHaveLength(9);
    expect(chart.series.at(-1)).toMatchObject({ value: null, current: 1002, prior: 501 });
    expect(chart.points[0].values.other).toBe(1002);
    expect(chart.total).toBe(5010);
    expect(chart.prior).toBe(501);
  });

  it('ranks within a maker, folds each tail once and conserves both windows', () => {
    const chart = pivotByGroup({
      ...options,
      groupBy: 'model',
      current: [
        row(0, 'o3', 12),
        row(0, 'gpt-4.1', 4),
        row(0, 'gpt-5', 4),
        row(0, 'codex-mini', 2),
        row(0, 'claude-1', 1),
        row(0, 'grok-4', 6),
        row(0, 'local', 8),
        row(0, 'private', 7),
      ],
      history: [row(-1, 'gpt-5', 8), row(-1, 'gpt-3', 7), row(-1, 'custom', 1)],
    });
    expect(chart.series.map((s) => s.name)).toEqual([
      'claude-1',
      'o3',
      'gpt-5',
      'gpt-4.1',
      'Other OpenAI',
      'grok-4',
      'Other',
    ]);
    expect(chart.series.slice(1, 5).map((s) => s.color)).toEqual([
      'var(--provider-openai)',
      'var(--provider-openai-light)',
      'var(--provider-openai-dark)',
      'var(--provider-openai)',
    ]);
    const other = chart.series[4];
    expect(other).toMatchObject({
      maker: 'openai',
      hatched: true,
      isMakerOther: true,
      value: null,
      current: 2,
      prior: 7,
    });
    expect(chart.series.at(-1)).toMatchObject({
      maker: null,
      hatched: false,
      value: null,
      current: 15,
      prior: 1,
      color: 'var(--color-muted-foreground)',
    });
    expect(chart.points[0].values[other.id]).toBe(2);
    expect(chart.points[0].values.other).toBe(15);
    expect(chart.total).toBe(44);
    expect(chart.prior).toBe(16);
  });

  it('caps each color family independently of the neutral model cap', () => {
    const current = ['claude', 'gpt', 'kimi'].flatMap((name) =>
      Array.from({ length: 9 }, (_, i) => row(0, name + i, 1)),
    );
    const chart = pivotByGroup({ ...options, groupBy: 'model', current });
    expect(chart.series.filter((s) => !s.value).map((s) => [s.name, s.current])).toEqual([
      ['Other Anthropic', 6],
      ['Other OpenAI', 6],
      ['Other', 1],
    ]);
    expect(chart.total).toBe(27);
  });

  it('does not invent a zero comparison from failed or retention-limited history', () => {
    for (const inputs of [
      { historyFailed: true },
      { period: { ...period, cutoff: period.start } },
    ]) {
      const chart = pivotByGroup({ ...options, ...inputs, current: [row(0, 'codex', 7)] });
      expect(chart.comparable).toBe(false);
      expect(chart.points[0].reference).toBeNull();
      expect(chart.points[6].reference).toBe(1);
    }
  });
});
