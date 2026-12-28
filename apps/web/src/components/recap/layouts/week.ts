import { center, fill, type Box, type Dot, type DotRole, type Layout } from './dots';

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const HOURS = 24;
const HEADER = 26;
const GUTTER = 44;
const NUMBER_SIZE = 26;

/** Rows of hours, Monday at the top, each cell filled as far as that hour of the week was busy. */
export function weekLayout(box: Box, week: readonly number[]): Layout {
  const column = (box.width - GUTTER) / HOURS;
  const row = Math.min((box.height - HEADER) / 7, column * 3);
  const left = box.x + GUTTER;
  const top = center(box).y - (row * 7 + HEADER) / 2;
  const peak = Math.max(...week, 1);
  const cells = week.map((turns, at): Dot => {
    const share = turns / peak;
    return {
      x: left + ((at % HOURS) + 0.5) * column,
      y: top + (Math.floor(at / HOURS) + 0.5) * row,
      radius: column / 2,
      width: column * 0.84,
      height: Math.max(row * 0.84 * share, 2),
      corner: Math.min(column, row) * 0.1,
      role: share === 1 ? 'strong' : share === 0 ? 'faint' : 'text',
    };
  });
  const hours = [
    { text: 'midnight', hour: 0 },
    { text: '6 am', hour: 6 },
    { text: 'noon', hour: 12 },
    { text: '6 pm', hour: 18 },
  ];
  const labels: Layout['labels'] = [
    ...WEEKDAYS.map((text, day) => ({
      x: box.x,
      y: top + (day + 0.5) * row,
      text,
      align: 'start' as const,
    })),
    ...hours.map(({ text, hour }) => ({
      x: left + hour * column,
      y: top + row * 7 + HEADER / 2,
      text,
      align: 'start' as const,
    })),
  ];
  return { dots: fill(cells), labels };
}

export interface PageDay {
  date: number;
  weight: number;
  role: DotRole;
}

/** One month as a wall calendar, each day a square as large as it was busy. */
export function pageLayout(box: Box, firstWeekday: number, days: readonly PageDay[]): Layout {
  const rows = Math.ceil((firstWeekday + days.length) / 7);
  const column = box.width / 7;
  const row = Math.min((box.height - HEADER) / rows, column * 1.15);
  const top = center(box).y - (row * rows + HEADER) / 2;
  const peak = Math.max(...days.map(({ weight }) => weight));
  const largest = Math.min(column, row) * 0.8;
  const labels: Layout['labels'] = WEEKDAYS.map((text, day) => ({
    x: box.x + (day + 0.5) * column,
    y: top + HEADER / 2,
    text,
    align: 'center',
  }));
  const sizeOf = (weight: number) =>
    weight === 0 ? 0 : largest * (0.16 + 0.84 * Math.sqrt(weight / peak));
  // Numbers go in every square or, where some are too small for one, only in the largest.
  const numbered = days.every(({ weight }) => weight === 0 || sizeOf(weight) > NUMBER_SIZE);
  const squares = days.map(({ date, weight, role }, index): Dot => {
    const x = box.x + (((firstWeekday + index) % 7) + 0.5) * column;
    const y = top + HEADER + (Math.floor((firstWeekday + index) / 7) + 0.5) * row;
    const size = sizeOf(weight);
    if (numbered || size === 0 || weight === peak) {
      labels.push({ x, y, text: String(date), align: 'center', light: size > 0 });
    }
    return { x, y, radius: size / 2, width: size, height: size, corner: size * 0.12, role };
  });
  return { dots: fill(squares.filter(({ radius }) => radius > 0)), labels };
}
