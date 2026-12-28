import { DOT_COUNT, center, type Box, type Dot, type Layout } from './dots';

// Five by seven, like the station boards the opening borrows from.
const DIGITS: Record<string, readonly string[]> = {
  '0': ['.###.', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  '1': ['..#..', '.##..', '..#..', '..#..', '..#..', '..#..', '.###.'],
  '2': ['.###.', '#...#', '....#', '...#.', '..#..', '.#...', '#####'],
  '3': ['.###.', '#...#', '....#', '..##.', '....#', '#...#', '.###.'],
  '4': ['...#.', '..##.', '.#.#.', '#..#.', '#####', '...#.', '...#.'],
  '5': ['#####', '#....', '####.', '....#', '....#', '#...#', '.###.'],
  '6': ['.###.', '#....', '#....', '####.', '#...#', '#...#', '.###.'],
  '7': ['#####', '....#', '...#.', '..#..', '..#..', '.#...', '.#...'],
  '8': ['.###.', '#...#', '#...#', '.###.', '#...#', '#...#', '.###.'],
  '9': ['.###.', '#...#', '#...#', '.####', '....#', '....#', '.###.'],
};
const DIGIT_COLUMNS = 5;
const DIGIT_ROWS = 7;
const PER_SIDE = 3;
/** Empty rows kept above and below the digits for the loose dots. */
const DRIFT_ROWS = 1.2;

function litPixels(year: number) {
  return [...String(year)].flatMap((digit, position) =>
    DIGITS[digit].flatMap((row, y) =>
      [...row].flatMap((pixel, x) =>
        pixel === '#' ? [{ x: position * (DIGIT_COLUMNS + 1) + x, y }] : [],
      ),
    ),
  );
}

/** The year in lights, each lit pixel three dots square, with the leftover dots drifting around it. */
export function yearLayout(box: Box, year: number): Layout {
  const columns = String(year).length * (DIGIT_COLUMNS + 1) - 1;
  const pixel = Math.min(box.width / columns, box.height / (DIGIT_ROWS + DRIFT_ROWS * 2));
  const middle = center(box);
  const left = middle.x - (pixel * columns) / 2;
  const top = middle.y - (pixel * DIGIT_ROWS) / 2;
  const step = pixel / PER_SIDE;

  const dots: Dot[] = litPixels(year).flatMap(({ x, y }) =>
    Array.from({ length: PER_SIDE * PER_SIDE }, (_, index) => ({
      x: left + x * pixel + ((index % PER_SIDE) + 0.5) * step,
      y: top + y * pixel + (Math.floor(index / PER_SIDE) + 0.5) * step,
      radius: step * 0.4,
      role: 'strong' as const,
    })),
  );
  const spare = DOT_COUNT - dots.length;
  const gap = pixel * 0.5;
  // What is left of a band once the drift has its space at both ends.
  const room = (box.height - pixel * DIGIT_ROWS) / 2 - gap - step * 1.5;
  for (let index = 0; index < spare; index++) {
    // Two loose bands above and below, so the drift frames the digits without crossing the words.
    const above = index % 2 === 0;
    const wander = Math.sin(index * 78.233) * 0.5 + 0.5;
    dots.push({
      x: box.x + ((index * 0.618) % 1) * box.width,
      y: above ? top - gap - wander * room : top + pixel * DIGIT_ROWS + gap + wander * room,
      radius: step * (0.18 + (index % 4) * 0.08),
      role: 'soft',
    });
  }
  const lit = DOT_COUNT - spare;
  return {
    dots,
    labels: [],
    motion: (index, seconds) =>
      index < lit
        ? { x: 0, y: 0 }
        : {
            x: Math.sin(seconds * 0.5 + index) * step,
            y: Math.cos(seconds * 0.37 + index * 1.7) * step * 1.4,
          },
  };
}
