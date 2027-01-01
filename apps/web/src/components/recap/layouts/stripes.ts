import { fill, type Dot, type DotRole, type Layout, type Space } from './dots';
import { MONTHS } from './time';

/** What a color on the drawing means. */
export interface Key {
  text: string;
  detail: string;
  role: DotRole;
}

const MONTH_ROW = 28;
const KEY_ROW = 26;
const KEY_WIDTH = 150; // Swatch, provider name and up to three digits of days.

/** The year as one band of color from edge to edge, a stripe for every day. */
export function stripesLayout(
  { plot, stage, text }: Space,
  days: readonly { month: number; role: DotRole }[],
  keys: readonly Key[],
): Layout {
  const columns = Math.max(
    1,
    Math.min(Math.floor(plot.width / KEY_WIDTH), Math.max(keys.length, 4)),
  );
  const keyRows = Math.ceil(keys.length / columns);
  const height = plot.y + plot.height - MONTH_ROW - keyRows * KEY_ROW;
  // From edge to edge, unless the words stand next to the stripes.
  const beside = plot.y < text.y + text.height && plot.y + plot.height > text.y;
  const band = !beside
    ? stage
    : plot.x < text.x
      ? { x: stage.x, width: plot.x + plot.width - stage.x }
      : { x: plot.x, width: stage.x + stage.width - plot.x };
  const step = band.width / days.length;
  const stripes = days.map(({ role }, index): Dot => ({
    x: band.x + (index + 0.5) * step,
    y: height / 2,
    radius: step / 2,
    // Wide enough to leave no seam between neighbors.
    width: step + 0.6,
    height,
    corner: 0,
    role,
  }));
  const swatches = keys.map(({ role }, index): Dot => ({
    x: plot.x + ((index % columns) / columns) * plot.width + 6,
    y: height + MONTH_ROW + (Math.floor(index / columns) + 0.6) * KEY_ROW,
    radius: 6,
    role,
  }));
  const labels: Layout['labels'] = [
    ...MONTHS.map((text, month) => ({
      x: band.x + days.findIndex((day) => day.month === month) * step + 5,
      y: height + MONTH_ROW / 2,
      text: band.width < 560 ? text.charAt(0) : text,
      align: 'start' as const,
    })),
    ...keys.map(({ text, detail }, index) => ({
      x: swatches[index].x + 14,
      y: swatches[index].y,
      text,
      detail,
      align: 'start' as const,
    })),
  ];
  return { dots: fill([...stripes, ...swatches]), labels };
}
