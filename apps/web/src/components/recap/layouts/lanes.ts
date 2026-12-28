import {
  DOT_COUNT,
  ceiling,
  type Dot,
  type DotRole,
  type Label,
  type Layout,
  type Space,
} from './dots';
import { MONTHS } from './time';

export interface Leader {
  /** Tells apart models that share a display name. */
  model: string;
  name: string;
  role: DotRole;
}

const FLOOR_LABEL = 30;
const NAME_GAP = 24;
const NAME_WIDTH = 100;
const LETTER = 7;
const MAX_LANE = 110;
/** How much of a month the line takes to change lanes, on each side of the turn. */
const TURN = 0.24;
const SAMPLES = 4000;

const smooth = (t: number) => t * t * (3 - 2 * t);

/**
 * One line through the year that climbs to a new lane whenever another name takes the lead, and
 * drops back when an earlier one returns. Months without a leader are null.
 */
export function lanesLayout(space: Space, months: readonly (Leader | null)[]): Layout {
  const { plot } = space;
  const slot = plot.width / months.length;
  const floor = plot.y + plot.height - FLOOR_LABEL;
  const models = [...new Set(months.flatMap((month) => month?.model ?? []))];
  const held = months.flatMap((month, index) =>
    month ? [{ ...month, index, lane: models.indexOf(month.model) }] : [],
  );
  const base = floor - 22;
  const pitch = held.reduce((most, { index, lane }) => {
    const left = plot.x + index * slot;
    const room = base - ceiling(space, left - NAME_WIDTH, left + slot) - NAME_GAP;
    return lane === 0 ? most : Math.min(most, room / lane);
  }, MAX_LANE);

  const first = held[0].index;
  const last = held[held.length - 1].index + 1;
  const holder = (at: number) =>
    held.reduce((now, month) => (month.index <= at ? month : now), held[0]);
  const heightAt = (at: number) => {
    const turn = Math.round(at);
    const [before, after] = [holder(turn - 0.5).lane, holder(turn + 0.5).lane];
    const part = Math.min(Math.max((at - turn + TURN) / (TURN * 2), 0), 1);
    return base - (before + (after - before) * smooth(part)) * pitch;
  };

  // Beads go down at equal distances along the line, so the climbs are as solid as the flats.
  const path = Array.from({ length: SAMPLES }, (_, index) => {
    const at = first + (index / (SAMPLES - 1)) * (last - first) * 0.9999;
    return { at, x: plot.x + at * slot, y: heightAt(at) };
  });
  const lengths = path.map(() => 0);
  for (let index = 1; index < path.length; index++) {
    const [a, b] = [path[index - 1], path[index]];
    lengths[index] = lengths[index - 1] + Math.hypot(b.x - a.x, b.y - a.y);
  }
  let sample = 0;
  const dots = Array.from({ length: DOT_COUNT }, (_, index): Dot => {
    const distance = (index / (DOT_COUNT - 1)) * lengths[SAMPLES - 1];
    while (sample < SAMPLES - 1 && lengths[sample] < distance) sample++;
    const { at, x, y } = path[sample];
    const { role } = holder(Math.min(at, last - 0.001));
    return { x, y, radius: Math.min(slot * 0.13, pitch * 0.16, 11), role };
  });

  const labels: Label[] = MONTHS.map((text, month) => ({
    x: plot.x + (month + 0.5) * slot,
    y: floor + FLOOR_LABEL / 2,
    text: plot.width < 480 ? text.charAt(0) : text,
    align: 'center',
  }));
  for (const model of models) {
    const { index, lane, name } = held.find((month) => month.model === model)!;
    const y = base - lane * pitch;
    // Left of where the line climbs into the lane is always open, except at the edge itself.
    const beside = index * slot > name.length * LETTER + 20;
    labels.push({
      x: plot.x + index * slot - (beside ? (index === first ? 20 : 10) : 0),
      y: beside ? y : y - NAME_GAP,
      text: name,
      align: beside ? 'end' : 'start',
    });
  }
  return { dots, labels };
}
