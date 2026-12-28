import { fill, type Dot, type Layout, type Space } from './dots';

const MAX_LINK = 150;
const MAX_ROWS = 14;
/** Links reach into each other by this much of their length. */
const OVERLAP = 1.36;
const LABEL_ROW = 30;
/** A link is never thicker than this much of the space between two rows. */
const THICKEST = 0.62;

/** One chain with a link for every day, folded back and forth until it fits. */
export function chainLayout(
  { plot }: Space,
  links: number,
  ends: { from: string; to: string },
): Layout {
  const room = plot.height - LABEL_ROW * 2;
  /** Straight runs joined by half circles. */
  const plan = (rows: number) => {
    const pitch = rows === 1 ? room : room / rows;
    const bend = rows === 1 ? 0 : (Math.PI * pitch) / 2;
    const straight = plot.width - (rows === 1 ? 0 : pitch * (1 + THICKEST));
    const step = Math.min((straight * rows + bend * (rows - 1)) / links, MAX_LINK);
    return { rows, pitch, bend, straight, step, size: Math.min(step * 0.72, pitch * THICKEST) };
  };
  const { rows, pitch, bend, straight, step, size } = Array.from({ length: MAX_ROWS }, (_, row) =>
    plan(row + 1),
  ).reduce((a, b) => (b.size > a.size ? b : a));

  const left =
    plot.x + (rows === 1 ? (plot.width - step * links) / 2 : (pitch * (1 + THICKEST)) / 2);
  const top = plot.y + LABEL_ROW + pitch / 2;
  const place = (distance: number) => {
    const row = Math.min(Math.floor(distance / (straight + bend)), rows - 1);
    const along = distance - row * (straight + bend);
    const forward = row % 2 === 0;
    const y = top + row * pitch;
    if (along <= straight || row === rows - 1) {
      return { x: left + (forward ? along : straight - along), y, turn: 0 };
    }
    const angle = ((along - straight) / bend) * Math.PI;
    const side = forward ? 1 : -1;
    return {
      x: left + (forward ? straight : 0) + (side * Math.sin(angle) * pitch) / 2,
      y: y + ((1 - Math.cos(angle)) * pitch) / 2,
      turn: side * angle,
    };
  };

  // Every other link is seen edge on, the way a real chain hangs.
  const chain = Array.from({ length: links }, (_, link): Dot => {
    const end = link === 0 || link === links - 1;
    const flat = link % 2 === 0 || end;
    const thick = Math.max(size * 0.17, 1.5);
    return {
      ...place((link + 0.5) * step),
      radius: size / 2,
      width: step * OVERLAP,
      height: flat ? size : thick * 1.5,
      line: flat ? thick : undefined,
      role: end ? 'strong' : 'soft',
    };
  });
  const [start, finish] = [chain[0], chain[links - 1]];
  const label = ({ x, y }: Dot, text: string, below: boolean) => ({
    x,
    y: y + (below ? 1 : -1) * (size / 2 + LABEL_ROW / 2),
    text,
    align:
      x < plot.x + plot.width * 0.15
        ? ('start' as const)
        : x > plot.x + plot.width * 0.85
          ? ('end' as const)
          : ('center' as const),
  });
  return {
    dots: fill(chain),
    labels: [label(start, ends.from, false), label(finish, ends.to, true)],
  };
}
