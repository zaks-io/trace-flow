import {
  DOT_COUNT,
  apportion,
  center,
  seed,
  type Box,
  type Dot,
  type DotRole,
  type Layout,
  type Space,
} from './dots';

export interface Amount {
  label: string;
  detail?: string;
  value: number;
  role: DotRole;
}

const COLUMN_CHOICES = [15, 20, 24, 25, 30, 40];

/** The whole screen as one field of dots, in the order given: what a total is made of. */
export function fieldLayout({ stage, text }: Space, amounts: readonly Amount[]): Layout {
  const shape = stage.width / stage.height;
  const off = (columns: number) => Math.abs(Math.log((columns * columns) / DOT_COUNT / shape));
  const columns = COLUMN_CHOICES.reduce((best, choice) =>
    off(choice) < off(best) ? choice : best,
  );
  const rows = DOT_COUNT / columns;
  const step = { x: stage.width / columns, y: stage.height / rows };
  const size = Math.min(step.x, step.y);
  const roles = apportion(amounts.map(({ value }) => value)).flatMap((count, index) =>
    Array.from({ length: count }, () => amounts[index].role),
  );
  const dots = roles.map((role, index): Dot => {
    const x = ((index % columns) + 0.5) * step.x;
    const y = (Math.floor(index / columns) + 0.5) * step.y;
    // Bright dots behind the words would make them hard to read.
    const behind = role !== 'faint' && y > text.y - size && y < text.y + text.height;
    const share = behind ? 0.08 : role === 'strong' ? 0.42 : role === 'soft' ? 0.3 : 0.2;
    return { x, y, radius: size * share, role };
  });
  return { dots, labels: [] };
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
