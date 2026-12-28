import { apportion, fill, type Dot, type DotRole, type Layout, type Space } from './dots';

export interface Rank {
  label: string;
  detail: string;
  value: number;
  role: DotRole;
}

const NAME_WIDTH = 230;
const NAME_HEIGHT = 26;

/** A ranking in tally strokes, one row for each name, every stroke worth the same. */
export function tallyLayout({ plot }: Space, ranks: readonly Rank[]): Layout {
  const strokes = apportion(ranks.map(({ value }) => value));
  const beside = plot.width >= 620;
  const left = plot.x + (beside ? NAME_WIDTH : 0);
  const step = (plot.x + plot.width - left) / Math.max(...strokes);
  const row = Math.min(plot.height / ranks.length, 110);
  const top = plot.y + (plot.height - row * ranks.length) / 2;
  const nameHeight = beside ? 0 : NAME_HEIGHT;
  const height = (row - nameHeight) * 0.72;

  const labels: Layout['labels'] = [];
  const dots = ranks.flatMap(({ label, detail, role }, index) => {
    const y = top + index * row + nameHeight + (row - nameHeight) / 2;
    labels.push({
      x: plot.x,
      y: beside ? y : top + index * row + nameHeight / 2,
      text: label,
      detail,
      align: 'start',
      stacked: beside,
      size: beside ? 'large' : undefined,
    });
    return Array.from({ length: strokes[index] }, (_, stroke): Dot => ({
      x: left + (stroke + 0.5) * step,
      y,
      radius: step / 2,
      width: Math.min(step * 0.56, 7),
      height,
      role,
    }));
  });
  return { dots: fill(dots), labels };
}
