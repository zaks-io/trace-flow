import { describe, expect, it } from 'vitest';
import { DOT_COUNT, type Box } from '../layouts/dots';
import { buildScenes } from '../scenes';
import type { RecapStats } from '../types';
import { apiOnly, fullYear, recapOf, twoDays } from './recapFixture';

const ids = (stats: RecapStats) => buildScenes(recapOf(stats)).map(({ id }) => id);

const STAGES: Record<string, Box> = {
  desktop: { x: 680, y: 80, width: 700, height: 720 },
  phone: { x: 24, y: 420, width: 342, height: 300 },
  'phone on its side': { x: 420, y: 64, width: 376, height: 240 },
};

const YEARS = { 'a full year': fullYear, 'two days': twoDays, 'API use alone': apiOnly };

describe('choosing scenes', () => {
  it('tells every chapter of a full year', () => {
    expect(ids(fullYear)).toHaveLength(16);
  });

  it('leaves out chapters a short year has nothing to say about', () => {
    const scenes = ids(twoDays);
    expect(scenes).toEqual(expect.arrayContaining(['opening', 'tokens', 'agents', 'finale']));
    for (const missing of [
      'money',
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
      'At the peak, 6 were running at once, on March 4 at 3 pm.',
    );
  });

  it('says how often the leading provider changed', () => {
    const { headline, body } = scene(fullYear, 'switching');
    expect(headline).toBe('Your top provider changed once');
    expect(body).toContain('Week by week, the lead changed once.');
    expect(body).toContain('Anthropic held it longest, from March 1 to April 30.');
  });
});

describe.each(Object.entries(YEARS))('drawing %s', (_, stats) => {
  it.each(Object.entries(STAGES))('places every dot on the stage: %s', (_name, box) => {
    for (const scene of buildScenes(recapOf(stats))) {
      const { dots, labels } = scene.layout(box);
      expect(dots, scene.id).toHaveLength(DOT_COUNT);
      for (const { x, y, radius } of dots) {
        expect(radius, scene.id).toBeGreaterThan(0);
        expect(x, scene.id).toBeGreaterThanOrEqual(box.x - 1);
        expect(x, scene.id).toBeLessThanOrEqual(box.x + box.width + 1);
        expect(y, scene.id).toBeGreaterThanOrEqual(box.y - 1);
        expect(y, scene.id).toBeLessThanOrEqual(box.y + box.height + 1);
      }
      for (const { x, y } of labels) {
        expect(Number.isFinite(x) && Number.isFinite(y), scene.id).toBe(true);
      }
    }
  });
});
