import { TONES } from '../tones';
import { agents } from '../scenes/models';
import { switching } from '../scenes/switching';
import { describe, expect, it } from 'vitest';
import { DOT_COUNT, type Space } from '../layouts/dots';
import type { FrameName } from '../frames';
import { buildScenes } from '../scenes';
import type { RecapStats } from '../types';
import { apiOnly, fullYear, recapOf, twoDays } from './recapFixture';

const ids = (stats: RecapStats) => buildScenes(recapOf(stats)).map(({ id }) => id);

const SCREENS = {
  desktop: { width: 1440, height: 820 },
  phone: { width: 390, height: 780 },
  'phone on its side': { width: 844, height: 420 },
};

/** Roughly what the browser measures for each arrangement of words and drawing. */
function spaceFor(frame: FrameName, { width, height }: { width: number; height: number }): Space {
  const stage = { x: 0, y: 0, width, height };
  const [left, top, inner] = [24, 64, width - 48];
  const across = { x: left, width: inner };
  const sideways = width > height && height < 500;
  if (sideways || (width > height && (frame === 'beside' || frame === 'mirror'))) {
    const words = { y: top, width: inner * 0.43, height: height - top };
    const drawing = { y: top, width: inner * 0.5, height: height - top };
    const [first, second] = [left, left + inner * 0.5];
    return frame !== 'mirror' && frame !== 'below'
      ? { stage, text: { ...words, x: first }, plot: { ...drawing, x: second } }
      : { stage, text: { ...words, x: left + inner * 0.57 }, plot: { ...drawing, x: first } };
  }
  const words = { ...across, height: height * 0.4 };
  const drawing = { ...across, height: height * 0.4 };
  if (frame === 'below') {
    return { stage, text: { ...words, y: height * 0.6 }, plot: { ...drawing, y: top } };
  }
  const text = { ...words, y: top, width: frame === 'corner' ? inner * 0.46 : inner };
  return { stage, text, plot: { ...drawing, y: height * 0.6 } };
}

/** Words sit in the middle of these on purpose. */
const AROUND_WORDS = ['tokens', 'delegation'];
/** The outer rings pass behind the edge of a small screen, also on purpose. */
const PAST_THE_EDGE = ['delegation'];

const YEARS = { 'a full year': fullYear, 'two days': twoDays, 'API use alone': apiOnly };

describe('choosing scenes', () => {
  it.each([
    ['claude', 'ember'],
    ['codex', 'leaf'],
    ['antigravity', 'sky'],
    ['muse', 'plum'],
    ['cursor', 'sun'],
    ['unknown', 'night'],
  ])('uses the winning %s tool’s tone', (source, tone) => {
    expect(
      agents(recapOf({ ...fullYear, agents: [{ ...fullYear.agents[0], source }] }))?.tone,
    ).toBe(tone);
  });

  it('uses provider colors on the corresponding days and keys independent of rank', () => {
    const makers = ['cursor', 'meta', 'anthropic', 'openai', 'google', 'xai', 'deepseek'];
    const days = makers.map((provider, i) => ({
      ...fullYear.days[0],
      day: '2026-01-0' + (i + 1),
      provider,
    }));
    const ranked = makers.map((provider) => ({ provider, daysLed: 1, turns: 1 }));
    const scene = switching(
      recapOf({ ...fullYear, days, providers: { ...fullYear.providers, ranked } }),
    )!;
    const { dots, labels } = scene.layout(spaceFor(scene.frame, SCREENS.desktop));
    const colors = dots.map(({ role }) =>
      typeof role === 'number' ? TONES.paper.series[role] : TONES.paper[role],
    );
    const expected = ['#eda100', '#9e3699', '#eb6834', '#1baf7a', '#2a78d6', TONES.paper.soft];
    expect(colors.slice(-expected.length)).toEqual(expected);
    expect(colors.slice(-365 - expected.length).slice(0, 7)).toEqual([
      ...expected,
      TONES.paper.soft,
    ]);
    expect(labels.at(-1)).toMatchObject({ text: 'Other', detail: '2 days' });
    const phone = scene.layout(spaceFor(scene.frame, { width: 360, height: 780 }));
    const phoneKeys = phone.labels.filter((label) => label.detail);
    expect(new Set(phoneKeys.map((key) => key.x)).size).toBe(2);
    expect(new Set(phoneKeys.map((key) => key.y)).size).toBe(3);
    const tablet = scene.layout(spaceFor(scene.frame, { width: 640, height: 890 }));
    const keys = tablet.labels.filter((label) => label.detail);
    expect(new Set(keys.map((key) => key.y)).size).toBeGreaterThan(1);
  });

  it('tells every chapter of a full year', () => {
    expect(ids(fullYear)).toHaveLength(17);
  });

  it('leaves out chapters a short year has nothing to say about', () => {
    const scenes = ids(twoDays);
    expect(scenes).toEqual(expect.arrayContaining(['opening', 'tokens', 'agents', 'finale']));
    for (const missing of [
      'growth',
      'money',
      'streak',
      'crown',
      'switching',
      'delegation',
      'hours',
      'marathon',
      'tools',
    ]) {
      expect(scenes).not.toContain(missing);
    }
  });

  it('still tells a story to someone who only used the API', () => {
    const scenes = ids(apiOnly);
    expect(scenes[0]).toBe('opening');
    expect(scenes).toContain('money');
    expect(scenes.at(-1)).toBe('finale');
    expect(scenes).not.toContain('agents');
  });

  it('never closes on a price for work that had none', () => {
    const labels = buildScenes(recapOf(twoDays))
      .at(-1)!
      .figures!.map(({ label }) => label);
    expect(labels).not.toContain('At API list prices');
  });
});

describe('time and switching', () => {
  const scene = (stats: RecapStats, id: string) => {
    const found = buildScenes(recapOf(stats)).find((item) => item.id === id);
    return { headline: found!.headline, body: found!.body.join(' ') };
  };

  it('names the busiest month even when the biggest day fell elsewhere', () => {
    const { headline, body } = scene(fullYear, 'month');
    expect(headline).toBe('March was your busiest month');
    expect(body).toContain('72%');
    expect(body).toContain("The year's biggest was June 20, with 280 turns.");
  });

  it('puts the most agents at once in the time zone of the person', () => {
    expect(scene(fullYear, 'hours').body).toContain(
      'At the peak, 6 worked within the same five minutes, on March 4 at 3 pm.',
    );
  });

  it('says when the hours are in UTC, and draws no habits from them', () => {
    const utc = { ...recapOf(fullYear), timeZone: 'UTC' };
    const words = Object.fromEntries(
      buildScenes(utc).map(({ id, headline, body }) => [id, { headline, body: body.join(' ') }]),
    );
    expect(words.clock.headline).toBe('3 pm UTC was your busiest hour');
    expect(words.clock.body).toContain('This clock is in UTC');
    expect(words.clock.body).not.toContain('after midnight');
    expect(words.hours.body).toContain('on March 4 at 11 pm UTC.');
    expect(words.hours.body).toContain('The hours of the week are in UTC.');

    const longer = Array.from({ length: 40 }, (_, index) => ({
      ...fullYear.days[0],
      day: new Date(Date.UTC(2026, 2, 1 + index)).toISOString().slice(0, 10),
    }));
    const weekdays = (timeZone: string) =>
      buildScenes({ ...recapOf({ ...fullYear, days: longer }), timeZone })
        .find(({ id }) => id === 'month')!
        .body.join(' ')
        .includes('quietest');
    expect(weekdays('America/Los_Angeles')).toBe(true);
    expect(weekdays('UTC')).toBe(false);
  });

  it('compares the two halves of the time between the first and last active day', () => {
    const { headline, body } = scene(fullYear, 'growth');
    expect(headline).toBe('Your busiest stretch came early');
    expect(body).toContain('in March to');
    expect(body).toContain('the two halves of March 1 to June 20');
  });

  it('speaks of halves of the year only to someone who was there for all of it', () => {
    const lateBloomer = {
      ...fullYear,
      days: fullYear.days.map((day, index) => ({ ...day, turns: index === 12 ? 2160 : 60 })),
    };
    expect(scene(lateBloomer, 'growth').headline).toBe(
      'You picked up to 3 times the pace along the way',
    );
    const months = fullYear.months.map((month, index) => ({
      ...month,
      turns: index < 6 ? 10 : 30,
    }));
    expect(scene({ ...lateBloomer, months }, 'growth').headline).toBe(
      'You did 3 times as much in the second half of the year',
    );
  });

  it('never prices a coin at nothing', () => {
    expect(scene({ ...fullYear, estimatedCostUsd: 1 }, 'money').body).toContain(
      'Each coin is less than a cent.',
    );
  });

  it('gives models that share a display name a lane each', () => {
    const versions = ['claude-3-5-sonnet-20240620', 'claude-3-5-sonnet-20241022'];
    const months = fullYear.months.map((month, index) => ({
      ...month,
      topModel: versions[index] ? { model: versions[index], turns: 1 } : null,
    }));
    const crown = buildScenes(recapOf({ ...fullYear, months })).find(({ id }) => id === 'crown')!;
    const { labels } = crown.layout(spaceFor(crown.frame, SCREENS.desktop));
    const lanes = labels.filter(({ text }) => text.includes('Sonnet'));
    expect(new Set(lanes.map(({ y }) => y)).size).toBe(2);
  });

  it('says a model did everything only when no other turn went unnamed', () => {
    expect(scene(twoDays, 'models').body).toContain('nothing else got a turn');
    const unnamed = scene({ ...twoDays, turns: 84 }, 'models');
    expect(unnamed.headline).not.toContain('always');
    expect(unnamed.body).toContain('50% of every turn');
  });

  it('says how often the leading provider changed', () => {
    const { headline, body } = scene(fullYear, 'switching');
    expect(headline).toBe('Day to day, your top provider changed once');
    expect(body).toContain('Week by week, the lead changed once.');
    expect(body).toContain('Anthropic held it longest, from March 1 to April 30.');
  });
});

describe.each(Object.entries(YEARS))('drawing %s', (_, stats) => {
  it.each(Object.entries(SCREENS))('keeps to the stage and off the words: %s', (_, screen) => {
    for (const { id, frame, layout } of buildScenes(recapOf(stats))) {
      const space = spaceFor(frame, screen);
      const { stage, text } = space;
      const { dots, labels } = layout(space);
      expect(dots, id).toHaveLength(DOT_COUNT);
      for (const { x, y, radius, width = radius * 2, height = radius * 2 } of dots) {
        expect(Math.min(width, height), id).toBeGreaterThan(0);
        if (PAST_THE_EDGE.includes(id)) continue;
        expect(x, id).toBeGreaterThanOrEqual(stage.x - 1);
        expect(x, id).toBeLessThanOrEqual(stage.x + stage.width + 1);
        expect(y, id).toBeGreaterThanOrEqual(stage.y - 1);
        expect(y, id).toBeLessThanOrEqual(stage.y + stage.height + 1);
        if (AROUND_WORDS.includes(id)) continue;
        const overWords =
          Math.abs(x - (text.x + text.width / 2)) < (text.width + width) / 2 - 1 &&
          Math.abs(y - (text.y + text.height / 2)) < (text.height + height) / 2 - 1;
        expect(overWords, id).toBe(false);
      }
      for (const { x, y } of labels) {
        expect(Number.isFinite(x) && Number.isFinite(y), id).toBe(true);
      }
    }
  });
});
