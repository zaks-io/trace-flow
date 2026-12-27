import { DOT_COUNT, apportion, ceiling, fill, type Dot, type Layout, type Space } from './dots';
import { MONTHS } from './time';

const FLOOR_LABEL = 30;
const PEAK_LABEL = 24;

export interface DayBar {
  month: number;
  weight: number;
  label?: string;
}

/** Every day of the year as a bar on one floor, with the weekly average drawn over them. */
export function growthLayout(space: Space, days: readonly DayBar[]): Layout {
  const { plot } = space;
  const floor = plot.y + plot.height - FLOOR_LABEL;
  const step = plot.width / days.length;
  const at = (index: number) => plot.x + (index + 0.5) * step;
  const tallest = days.reduce((most, { weight }, index) => {
    if (weight === 0) return most;
    const room = floor - ceiling(space, at(index), at(index)) - PEAK_LABEL;
    return Math.min(most, room / weight);
  }, Infinity);

  const bars = days.map(({ weight }, index): Dot => {
    const height = Math.max(weight * tallest, 2);
    return {
      x: at(index),
      y: floor - height / 2,
      radius: step / 2,
      width: step * 0.72,
      height,
      corner: step * 0.3,
      role: weight === 0 ? 'faint' : 'strong',
    };
  });
  const average = (index: number) => {
    const week = days.slice(Math.max(index - 3, 0), index + 4);
    return week.reduce((sum, { weight }) => sum + weight, 0) / week.length;
  };
  const beads = DOT_COUNT - days.length;
  const last = days.reduce((latest, { weight }, index) => (weight > 0 ? index : latest), 0);
  const point = (bead: number) => {
    const day = (bead / beads) * last;
    const before = Math.floor(day);
    const part = day - before;
    const weight = average(before) * (1 - part) + average(Math.min(before + 1, last)) * part;
    return { x: at(day), y: floor - weight * tallest };
  };
  const thickness = Math.max(Math.min(plot.width / 380, 3.5), 2);
  // Short strokes laid end to end, so the average reads as one line.
  const line = Array.from({ length: beads }, (_, bead): Dot => {
    const [from, to] = [point(bead), point(bead + 1)];
    return {
      x: (from.x + to.x) / 2,
      y: (from.y + to.y) / 2,
      radius: thickness / 2,
      width: Math.hypot(to.x - from.x, to.y - from.y) + thickness,
      height: thickness,
      turn: Math.atan2(to.y - from.y, to.x - from.x),
      role: 'text',
    };
  });

  const labels: Layout['labels'] = MONTHS.map((text, month) => ({
    x: at(days.findIndex((day) => day.month === month)),
    y: floor + FLOOR_LABEL / 2,
    text: plot.width < 480 ? text.charAt(0) : text,
    align: 'start',
  }));
  days.forEach(({ weight, label }, index) => {
    if (!label) return;
    labels.push({
      x: at(index),
      y: floor - weight * tallest - PEAK_LABEL / 2,
      text: label,
      align: index > days.length * 0.8 ? 'end' : 'center',
    });
  });
  return { dots: [...bars, ...line], labels };
}

export interface Tower {
  label: string;
  value: number;
}

/** Places on the street by rank, so the tallest stands near the end and nothing looks sorted. */
const STREETS: Record<number, readonly number[]> = {
  1: [0],
  2: [1, 0],
  3: [2, 0, 1],
  4: [3, 2, 0, 1],
  5: [4, 3, 2, 0, 1],
  6: [4, 5, 3, 2, 0, 1],
};

/** Projects as towers, given largest first, with the same work behind every window. */
export function towersLayout(space: Space, towers: readonly Tower[]): Layout {
  const { plot } = space;
  const floor = plot.y + plot.height - FLOOR_LABEL;
  const windows = apportion(towers.map(({ value }) => value));
  const slot = plot.width / towers.length;
  const street = STREETS[towers.length];
  if (!street) throw new Error(`No street plan for ${towers.length} towers`);
  let across = 1;
  let step = 0;
  for (let wide = 1; wide <= 16; wide++) {
    const fit = street.reduce(
      (most, rank, place) => {
        const left = plot.x + place * slot;
        const room = floor - ceiling(space, left, left + slot);
        return Math.min(most, room / Math.ceil(windows[rank] / wide));
      },
      (slot * 0.84) / wide,
    );
    if (fit > step) [step, across] = [fit, wide];
  }

  const labels: Layout['labels'] = [];
  const dots = street.flatMap((rank, place) => {
    const middle = plot.x + (place + 0.5) * slot;
    labels.push({
      x: middle,
      y: floor + FLOOR_LABEL / 2,
      text: towers[rank].label,
      align: 'center',
      width: slot - 4,
    });
    return Array.from({ length: windows[rank] }, (_, index): Dot => ({
      x: middle + ((index % across) - (across - 1) / 2) * step,
      y: floor - (Math.floor(index / across) + 0.5) * step,
      radius: step / 2,
      width: step * 0.58,
      height: step * 0.74,
      corner: step * 0.08,
      role: rank === 0 ? 'strong' : 'soft',
    }));
  });
  return { dots: fill(dots), labels };
}
