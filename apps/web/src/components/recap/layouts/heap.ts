import { DOT_COUNT, type Dot, type DotRole, type Layout, type Space } from './dots';

/** How far each row of coins steps in from the one below it. */
const SLOPES = [1, 2, 3, 4, 5, 6];
const ROW = Math.sqrt(3) / 2;

/** Coins in each row from the floor up, enough for all of them. */
function rowsFor(slope: number): number[] {
  for (let base = 1; ; base++) {
    const rows: number[] = [];
    for (let row = base; row > 0; row -= slope) rows.push(row);
    if (rows.reduce((sum, row) => sum + row, 0) >= DOT_COUNT) return rows;
  }
}

/** A heap of coins on the floor, the ones that stand out piled on last. */
export function heapLayout({ plot }: Space, standOut: number): Layout {
  const best = SLOPES.map((slope) => {
    const rows = rowsFor(slope);
    const size = Math.min(plot.width / rows[0], plot.height / (rows.length * ROW + 0.2));
    return { rows, size };
  }).reduce((a, b) => (b.size > a.size ? b : a));

  const middle = plot.x + plot.width / 2;
  const floor = plot.y + plot.height;
  const places = best.rows.flatMap((coins, row) =>
    Array.from({ length: coins }, (_, coin) => ({
      x: middle + (coin - (coins - 1) / 2) * best.size,
      y: floor - (row * ROW + 0.5) * best.size,
    })),
  );
  const dots = places.slice(0, DOT_COUNT).map(({ x, y }, index): Dot => {
    const role: DotRole = index >= DOT_COUNT - standOut ? 'strong' : 'soft';
    return { x, y, radius: best.size * 0.46, role };
  });
  return { dots, labels: [] };
}
