import {
  DOT_COUNT,
  apportion,
  center,
  seed,
  type Box,
  type Dot,
  type DotRole,
  type Layout,
} from './dots';

export interface Amount {
  label: string;
  detail?: string;
  value: number;
  role: DotRole;
}

/** One block of dots, in the order given: what a whole is made of. */
export function blockLayout(box: Box, amounts: readonly Amount[]): Layout {
  const stepFor = (across: number) =>
    Math.min(box.width / across, box.height / (DOT_COUNT / across));
  const columns = [15, 20, 24, 25, 30, 40].reduce((best, across) =>
    stepFor(across) > stepFor(best) ? across : best,
  );
  const rows = DOT_COUNT / columns;
  const step = stepFor(columns);
  const middle = center(box);
  const left = middle.x - (columns * step) / 2;
  const top = middle.y - (rows * step) / 2;
  const roles = apportion(amounts.map(({ value }) => value)).flatMap((count, index) =>
    Array.from({ length: count }, () => amounts[index].role),
  );
  const dots = roles.map((role, index) => ({
    x: left + ((index % columns) + 0.5) * step,
    y: top + (Math.floor(index / columns) + 0.5) * step,
    radius: step * (role === 'strong' ? 0.46 : 0.32),
    role,
  }));
  return { dots, labels: [] };
}

const BAR_LABEL = 26;
/** Past this a row is only emptier, so a short list sits together in the middle instead. */
const BAR_MAX_ROW = 150;

/** Horizontal bars, longest first, each named above itself. */
export function barLayout(box: Box, amounts: readonly Amount[]): Layout {
  const counts = apportion(amounts.map(({ value }) => value));
  const row = Math.min(box.height / amounts.length, BAR_MAX_ROW);
  const start = center(box).y - (row * amounts.length) / 2;
  const longest = Math.max(...counts);
  // The thickest bar whose longest row still fits the width.
  let thickness = 1;
  let step = 0;
  for (let deep = 1; deep <= 12; deep++) {
    const fit = Math.min(box.width / Math.ceil(longest / deep), (row - BAR_LABEL - 8) / deep);
    if (fit > step) [step, thickness] = [fit, deep];
  }
  step = Math.max(step, 1);

  const dots: Dot[] = [];
  const labels: Layout['labels'] = [];
  amounts.forEach((amount, index) => {
    const top = start + index * row;
    labels.push({
      x: box.x,
      y: top + BAR_LABEL / 2,
      text: amount.label,
      detail: amount.detail,
      align: 'start',
    });
    for (let dot = 0; dot < counts[index]; dot++) {
      dots.push({
        x: box.x + (Math.floor(dot / thickness) + 0.5) * step,
        y: top + BAR_LABEL + ((dot % thickness) + 0.5) * step,
        radius: step * 0.4,
        role: amount.role,
      });
    }
  });
  return { dots, labels };
}

const COLUMN_LABEL = 28;

/** Columns standing on a shared floor, for amounts that have an order of their own. */
export function columnLayout(box: Box, amounts: readonly Amount[]): Layout {
  const counts = apportion(amounts.map(({ value }) => value));
  const slot = box.width / amounts.length;
  const floor = box.y + box.height - COLUMN_LABEL;
  const height = box.height - COLUMN_LABEL * 2;
  const tallest = Math.max(...counts);
  let across = 1;
  let step = 0;
  for (let wide = 1; wide <= 12; wide++) {
    const fit = Math.min((slot * 0.82) / wide, height / Math.ceil(tallest / wide));
    if (fit > step) [step, across] = [fit, wide];
  }

  const dots: Dot[] = [];
  const labels: Layout['labels'] = [];
  amounts.forEach((amount, index) => {
    const middle = box.x + (index + 0.5) * slot;
    labels.push({
      x: middle,
      y: floor + COLUMN_LABEL / 2,
      text: amount.label,
      align: 'center',
      width: slot,
    });
    const top = floor - Math.ceil(counts[index] / across) * step;
    if (amount.detail) {
      labels.push({ x: middle, y: top - COLUMN_LABEL / 2, text: amount.detail, align: 'center' });
    }
    for (let dot = 0; dot < counts[index]; dot++) {
      dots.push({
        x: middle + ((dot % across) - (across - 1) / 2) * step,
        y: floor - (Math.floor(dot / across) + 0.5) * step,
        radius: step * 0.4,
        role: amount.role,
      });
    }
  });
  return { dots, labels };
}

const DISC_LABEL = 52;
const DISC_GAP = 20;
/** Room beside the smaller discs for their names. */
const SIDE_LABEL = 132;
/** A disc of only a few dots still needs this much height for a two-line name. */
const SIDE_MIN_HEIGHT = 46;

/** The largest amount as one big disc, with the others beside it at the same scale. */
export function discLayout(box: Box, amounts: readonly Amount[]): Layout {
  const counts = apportion(amounts.map(({ value }) => value));
  const radii = counts.map((count) => Math.sqrt(count));
  const others = radii.slice(1);
  const widest = Math.max(...others, 0);
  // On a short stage the labels close up before the discs shrink.
  const share = box.height / Math.max(others.length, 1);
  const gap = Math.min(DISC_GAP, share * 0.1);
  const minHeight = Math.min(SIDE_MIN_HEIGHT, share - gap);
  const sideHeight = (spacing: number) =>
    others.reduce((sum, radius) => sum + Math.max(radius * spacing * 2, minHeight), 0) +
    gap * Math.max(others.length - 1, 0);

  const sideWidth = others.length > 0 ? DISC_GAP * 2 + SIDE_LABEL : 0;
  let spacing = Math.min(
    (box.width - sideWidth) / (radii[0] + widest) / 2,
    (box.height - DISC_LABEL) / radii[0] / 2,
  );
  while (spacing > 0.5 && sideHeight(spacing) > box.height) spacing *= 0.98;

  const dots: Dot[] = [];
  const labels: Layout['labels'] = [];
  const place = (index: number, x: number, y: number) => {
    for (let dot = 0; dot < counts[index]; dot++) {
      const point = seed(dot, spacing);
      dots.push({
        x: x + point.x,
        y: y + point.y,
        radius: spacing * 0.72,
        role: amounts[index].role,
      });
    }
  };

  const middle = center(box);
  const used = (radii[0] + widest) * spacing * 2 + sideWidth;
  const big = { x: middle.x - used / 2 + radii[0] * spacing, y: middle.y - DISC_LABEL / 2 };
  place(0, big.x, big.y);
  labels.push({
    x: big.x,
    y: big.y + radii[0] * spacing + DISC_LABEL / 2,
    text: amounts[0].label,
    detail: amounts[0].detail,
    align: 'center',
  });

  const sideX = big.x + (radii[0] + widest) * spacing + DISC_GAP;
  let top = middle.y - sideHeight(spacing) / 2;
  others.forEach((radius, index) => {
    const height = Math.max(radius * spacing * 2, minHeight);
    const amount = amounts[index + 1];
    place(index + 1, sideX, top + height / 2);
    labels.push({
      x: sideX + widest * spacing + DISC_GAP,
      y: top + height / 2,
      text: amount.label,
      detail: amount.detail,
      align: 'start',
      stacked: true,
    });
    top += height + gap;
  });
  return { dots, labels };
}

/** A core with a ring around it: a person's own turns, and the ones they handed on. */
export function ringLayout(box: Box, core: Amount, ring: Amount): Layout {
  const [inside] = apportion([core.value, ring.value]);
  const middle = center(box);
  const gapSeeds = 60;
  const spacing = (Math.min(box.width, box.height) * 0.46) / Math.sqrt(DOT_COUNT + gapSeeds);
  const dots = Array.from({ length: DOT_COUNT }, (_, index): Dot => {
    const outside = index >= inside;
    const point = seed(outside ? index + gapSeeds : index, spacing);
    return {
      x: middle.x + point.x,
      y: middle.y + point.y,
      radius: spacing * 0.7,
      role: outside ? ring.role : core.role,
    };
  });
  return { dots, labels: [] };
}
