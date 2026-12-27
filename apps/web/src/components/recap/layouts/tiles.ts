import { apportion, fill, type Box, type Dot, type DotRole, type Layout } from './dots';

export interface Tile {
  label: string;
  detail: string;
  value: number;
  role: DotRole;
  /** Whether the tile is dark enough to need light words. */
  light: boolean;
}

const GAP = 6;
const PADDING = 14;
/** Room one letter of a name needs. */
const LETTER = 7.2;
const NAME_HEIGHT = 44;
const HUGE_LETTER = 28;

/** Cuts a box into one piece for each value, largest first, keeping pieces as square as it can. */
function cut(box: Box, values: readonly number[], wide = box.width >= box.height): Box[] {
  if (values.length === 0) return [];
  const total = values.reduce((sum, value) => sum + value, 0);
  const [long, short] = wide ? [box.width, box.height] : [box.height, box.width];
  const worst = (row: readonly number[]) => {
    const depth = (row.reduce((sum, value) => sum + value, 0) / total) * long;
    const sum = row.reduce((all, value) => all + value, 0);
    return Math.max(
      ...row.map((value) => {
        const side = (value / sum) * short;
        return Math.max(side / depth, depth / side);
      }),
    );
  };
  let taken = 1;
  while (
    taken < values.length &&
    worst(values.slice(0, taken + 1)) <= worst(values.slice(0, taken))
  ) {
    taken++;
  }
  const row = values.slice(0, taken);
  const sum = row.reduce((all, value) => all + value, 0);
  const depth = (sum / total) * long;
  let offset = 0;
  const pieces = row.map((value): Box => {
    const side = (value / sum) * short;
    const piece = wide
      ? { x: box.x, y: box.y + offset, width: depth, height: side }
      : { x: box.x + offset, y: box.y, width: side, height: depth };
    offset += side;
    return piece;
  });
  const rest = wide
    ? { ...box, x: box.x + depth, width: box.width - depth }
    : { ...box, y: box.y + depth, height: box.height - depth };
  return [...pieces, ...cut(rest, values.slice(taken))];
}

const fitsName = ({ width, height }: Box, name: string) =>
  width - GAP > name.length * LETTER + PADDING * 2 && height - GAP > NAME_HEIGHT;

/** Starts across or down, whichever leaves room for more names. */
function cutForNames(box: Box, tiles: readonly Tile[]): Box[] {
  const values = tiles.map(({ value }) => value);
  const named = (pieces: readonly Box[]) =>
    pieces.filter((piece, index) => fitsName(piece, tiles[index].label)).length;
  const [across, down] = [cut(box, values, true), cut(box, values, false)];
  return named(down) > named(across) ? down : across;
}

/** Solid blocks sized by how much of the whole they are, each paved with its share of the dots. */
export function tilesLayout(box: Box, tiles: readonly Tile[]): Layout {
  const shares = apportion(tiles.map(({ value }) => value));
  const labels: Layout['labels'] = [];
  const dots = cutForNames(box, tiles).flatMap((piece, index) => {
    const { label, detail, role, light } = tiles[index];
    const width = Math.max(piece.width - GAP, 2);
    const height = Math.max(piece.height - GAP, 2);
    const huge = width > label.length * HUGE_LETTER + PADDING * 3 && height > 200;
    if (huge || fitsName(piece, label)) {
      labels.push({
        x: piece.x + PADDING * (huge ? 1.8 : 1),
        y: piece.y + (huge ? 76 : Math.min(34, height / 2)),
        text: label,
        detail,
        align: 'start',
        stacked: true,
        light,
        size: huge ? 'huge' : undefined,
      });
    }
    const columns = Math.max(Math.round(Math.sqrt((shares[index] * width) / height)), 1);
    const rows = Math.ceil(shares[index] / columns);
    return Array.from({ length: shares[index] }, (_, paver): Dot => {
      const row = Math.floor(paver / columns);
      // The last row is wider when there are not enough pavers to finish it.
      const inRow = row === rows - 1 ? shares[index] - row * columns : columns;
      // Edges on whole pixels, so a paved block shows no seams.
      const left = Math.round(piece.x + ((paver % columns) * width) / inRow);
      const right = Math.round(piece.x + (((paver % columns) + 1) * width) / inRow);
      const top = Math.round(piece.y + (row * height) / rows);
      const bottom = Math.round(piece.y + ((row + 1) * height) / rows);
      return {
        x: (left + right) / 2,
        y: (top + bottom) / 2,
        radius: 1,
        width: right - left,
        height: bottom - top,
        corner: 0,
        role,
      };
    });
  });
  return { dots: fill(dots), labels };
}
