import { describe, expect, it } from 'vitest';
import { TONES } from '../tones';
import { character } from '../character';
import { calendar, leaderColors, longestStreak, reigns, weekendShare } from '../facts';
import { apportion } from '../layouts/dots';
import { modelName, projectName, topLanguage } from '../names';
import { dollars, duration, hourName, percent, spelled } from '../phrases';
import { apiOnly, fullYear, recapOf, twoDays } from './recapFixture';

const on = (...days: string[]) =>
  days.map((day) => ({ day, turns: 1, tokens: 1, costUsd: 0, provider: null }));

describe('sharing out dots', () => {
  it('uses every dot and keeps small values visible', () => {
    const dots = apportion([1_000_000, 1, 0, 500_000], 600);
    expect(dots.reduce((sum, value) => sum + value, 0)).toBe(600);
    expect(dots[1]).toBe(1);
    expect(dots[2]).toBe(0);
    expect(dots[0]).toBeGreaterThan(dots[3]);
  });
});

describe('streaks', () => {
  it('runs across month ends and daylight saving changes', () => {
    expect(longestStreak(on('2026-03-07', '2026-03-08', '2026-03-09', '2026-03-31'))).toEqual({
      from: '2026-03-07',
      to: '2026-03-09',
      length: 3,
    });
    expect(longestStreak(on('2026-01-31', '2026-02-01'))?.length).toBe(2);
    expect(longestStreak([])).toBeNull();
  });

  it('marks the streak on a calendar that has every day', () => {
    const days = calendar(2026, on('2026-02-28', '2026-03-01', '2026-12-31'));
    expect(days).toHaveLength(365);
    expect(days.filter(({ inStreak }) => inStreak)).toHaveLength(2);
    expect(days.at(-1)).toMatchObject({ month: 11, date: 31, weight: 1 });
  });

  it('counts weekends by the date itself', () => {
    expect(weekendShare(on('2026-12-26', '2026-12-28'))).toBe(0.5);
  });
});

describe('favorite models', () => {
  const months = ['a', 'a', null, 'a', 'b', 'a'].map((model) => ({
    turns: 1,
    tokens: 1,
    costUsd: 0,
    topModel: model ? { model, turns: 1 } : null,
  }));

  it('joins months in a row, bridging ones without work', () => {
    expect(reigns(months)).toEqual([
      { model: 'a', months: [0, 1, 3] },
      { model: 'b', months: [4] },
      { model: 'a', months: [5] },
    ]);
  });

  it('uses the maker family, ranking returning leaders by their combined winning turns', () => {
    const colors = leaderColors(
      ['o3', 'claude-3', 'gpt-5', 'gpt-5', 'codex-mini', 'gpt-4', 'local'].map((model) => ({
        ...months[0],
        topModel: { model, turns: 1 },
      })),
    );
    const ink = (model: string) => {
      const role = colors.get(model)!;
      return role === 'soft' ? TONES.night.soft : TONES.night.series[role];
    };
    expect(ink('gpt-5')).toBe('#199e70');
    expect(ink('o3')).toBe('#9cdbbc');
    expect(ink('codex-mini')).toBe('#446a57');
    expect(ink('gpt-4')).toBe('#199e70');
    expect(ink('claude-3')).toBe('#d95926');
    expect(ink('local')).toBe(TONES.night.soft);
  });
});

describe('the closing title', () => {
  it('names the most pronounced habit', () => {
    expect(
      character(recapOf({ ...fullYear, subagents: { ...fullYear.subagents, turns: 900 } })).title,
    ).toBe('The orchestrator');
    const late = fullYear.hours.map((_, hour) => (hour === 23 ? 1000 : 0));
    const subagents = { ...fullYear.subagents, turns: 0 };
    const nights = recapOf({ ...fullYear, hours: late, subagents });
    expect(character(nights).title).toBe('The night shift');
    // Those hours could be anyone's afternoon.
    expect(character({ ...nights, timeZone: 'UTC' }).title).not.toBe('The night shift');

    const saturdays = Array.from({ length: 12 }, (_, week) => ({
      ...fullYear.days[0],
      day: new Date(Date.UTC(2026, 2, 7 + week * 7)).toISOString().slice(0, 10),
    }));
    const weekends = recapOf({ ...fullYear, days: saturdays, subagents });
    expect(character(weekends).title).toBe('The weekender');
    expect(character({ ...weekends, timeZone: 'UTC' }).title).not.toBe('The weekender');
  });

  it('does not read habits into a few days or no agent work', () => {
    expect(character(recapOf(twoDays)).title).toBe('The new arrival');
    expect(character(recapOf(apiOnly)).title).toBe('The builder');
  });
});

describe('wording', () => {
  it.each([
    ['claude-opus-4-8', 'Claude Opus 4.8'],
    ['claude-sonnet-4-5-20250929', 'Claude Sonnet 4.5'],
    ['anthropic/claude-sonnet-5', 'Claude Sonnet 5'],
    ['gpt-5.6-sol', 'GPT-5.6 Sol'],
  ])('reads %s as %s', (model, name) => expect(modelName(model)).toBe(name));

  it('names projects without their owner and languages across file types', () => {
    expect(projectName(fullYear.projects[0])).toBe('orbit');
    expect(
      topLanguage([
        { extension: 'py', edits: 5 },
        { extension: 'ts', edits: 3 },
        { extension: 'tsx', edits: 3 },
      ]),
    ).toBe('TypeScript');
  });

  it('never rounds something to nothing or part to all', () => {
    expect(percent(1, 1000)).toBe('under 1%');
    expect(percent(999, 1000)).toBe('over 99%');
    expect(percent(0, 0)).toBe('0%');
  });

  it('writes amounts the way people say them', () => {
    expect(spelled(293_900_000_000)).toBe('293.9 billion');
    expect(dollars(3.5)).toBe('$3.50');
    expect(dollars(179_638.4)).toBe('$179,638');
    expect(duration(17 * 3_600_000)).toBe('17 hours');
    expect([0, 9, 12, 15].map(hourName)).toEqual(['midnight', '9 am', 'noon', '3 pm']);
  });
});
