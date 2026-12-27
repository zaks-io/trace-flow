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

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const HOURS = 24;
const HEADER = 26;
const GUTTER = 38;

/** Rows of hours, Monday at the top, each dot as large as that hour of the week was busy. */
export function weekLayout(box: Box, week: readonly number[]): Layout {
  const column = (box.width - GUTTER) / HOURS;
  const row = Math.min((box.height - HEADER) / 7, column * 2.6);
  const left = box.x + GUTTER;
  const top = center(box).y - (row * 7 + HEADER) / 2;
  const peak = Math.max(...week, 1);
  const largest = Math.min(column * 0.62, row * 0.48);
  // There are more dots than hours, so the extras sit under an hour and leave with it.
  const dots = Array.from({ length: DOT_COUNT }, (_, index): Dot => {
    const at = index % week.length;
    const share = week[at] / peak;
    return {
      x: left + ((at % HOURS) + 0.5) * column,
      y: top + (Math.floor(at / HOURS) + 0.5) * row,
      radius: largest * (share === 0 ? 0.14 : 0.2 + 0.8 * Math.sqrt(share)),
      role: share === 1 ? 'strong' : share === 0 ? 'faint' : 'soft',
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
  return { dots, labels };
}

export interface PageDay {
  date: number;
  weight: number;
  role: DotRole;
}

/** One month as a wall calendar, each day a cluster as large as it was busy. */
export function pageLayout(box: Box, firstWeekday: number, days: readonly PageDay[]): Layout {
  const rows = Math.ceil((firstWeekday + days.length) / 7);
  const column = box.width / 7;
  const row = Math.min((box.height - HEADER) / rows, column * 1.15);
  const top = center(box).y - (row * rows + HEADER) / 2;
  const counts = apportion(days.map(({ weight }) => weight));
  const spacing = (Math.min(column, row) * 0.47) / Math.sqrt(Math.max(...counts));
  const place = (index: number) => ({
    x: box.x + (((firstWeekday + index) % 7) + 0.5) * column,
    y: top + HEADER + (Math.floor((firstWeekday + index) / 7) + 0.5) * row,
  });
  const dots = days.flatMap(({ role }, index) => {
    const middle = place(index);
    return Array.from({ length: counts[index] }, (_, dot): Dot => {
      const point = seed(dot, spacing);
      return { x: middle.x + point.x, y: middle.y + point.y, radius: spacing * 0.72, role };
    });
  });
  const labels: Layout['labels'] = WEEKDAYS.map((text, day) => ({
    x: box.x + (day + 0.5) * column,
    y: top + HEADER / 2,
    text,
    align: 'center',
  }));
  days.forEach(({ date }, index) => {
    // A day without work has no dots to stand for it, so its number does.
    if (counts[index] === 0) {
      labels.push({ ...place(index), text: String(date), align: 'center' });
    }
  });
  return { dots, labels };
}
